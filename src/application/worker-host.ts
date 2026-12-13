/**
 * Worker host: the process-level shell around WorkerRuntime (`emerald worker`).
 *
 * It owns ONLY process concerns - opening the explicitly named database, the claim loop, structured logging and
 * shutdown. Claiming, lease fencing/renewal, execution, timeouts, terminal transitions and workspace handling all stay in
 * WorkerRuntime / RunCoordinator; recovery stays with `emerald recovery` (a worker never recovers other workers' runs).
 *
 * Shutdown: the first abort stops claiming NEW runs and lets the in-flight run finish (WorkerRuntime has no way to abort
 * a provider). A host that must stop immediately simply dies; the run's lease then expires and recovery takes over.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteStateStore } from "../adapters/persistence/sqlite-state-store.js";
import { InProcessExecutionProvider } from "../adapters/execution/in-process-execution-provider.js";
import { ExecutionProvider } from "../ports/execution-provider.port.js";
import { DockerExecutionProvider } from "../adapters/execution/docker-execution-provider.js";
import { GovernedAgentExecutionProvider } from "../adapters/execution/governed-agent-execution-provider.js";
import { OllamaModelProvider } from "../adapters/models/ollama-model-provider.js";
import { OpenAICompatibleModelProvider } from "../adapters/models/openai-compatible-model-provider.js";
import { parseSpendCapUsd } from "../adapters/models/gateway-policy.js";
import { NodeFsWorkspaceAdapter } from "../adapters/workspace/node-fs-workspace-adapter.js";
import { NodeFsRepositoryImporter } from "../adapters/workspace/node-fs-repository-importer.js";
import { GitArtifactExporter, assertGitAvailable } from "../adapters/workspace/git-artifact-exporter.js";
import { SlowOperation, DeterministicOperation, EchoOperation, SumOperation } from "../domain/operation.js";
import { ModelRequestCancelledError, ModelRequestTimeoutError } from "../domain/errors.js";
import { EXTENDED_TOOL_DEFINITIONS, RUN_COMMAND_TOOL, StaticToolRegistry } from "../domain/tool.js";
import { GovernedModelRouterService } from "./governed-model-router.js";
import { ModelAssignmentEnforcingBrain } from "./model-assignment-guard.js";
import { fetchOllamaModelInventory } from "./model-router-factory.js";
import {
  ModelProviderPort,
  ModelProviderRequest,
  ModelProviderResponse,
} from "../ports/model-provider.port.js";
import { AgentBrainPort } from "../ports/agent-brain.port.js";
import { SystemClock } from "../ports/clock.port.js";
import { AgentStepController } from "./agent-step-controller.js";
import { LiveAgentBrain } from "./live-agent-brain.js";
import { RunCoordinator } from "./run-coordinator.js";
import { WorkerRuntime } from "./worker-runtime.js";
import { BoundedRepairLoopController, RepairLimits } from "./bounded-repair-loop.js";
import type { ProductionRepairOrchestrator } from "../production/repair/repair-orchestrator.js";
import type { EmeraldLifecycleTelemetry } from "./observability-instrumentation.js";
import type { GovernedToolConnectorService } from "./governed-tool-connector.js";

export class WorkerHostConfigError extends Error {}

export interface WorkerLogRecord {
  readonly ts: string;
  readonly event: string;
  readonly [key: string]: unknown;
}

export interface WorkerHostOptions {
  /** Existing SQLite file. A worker never creates or defaults a database. */
  readonly dbPath: string;
  readonly workerId?: string;
  /** Existing directory for per-run workspaces; without it runs execute with no workspace. */
  readonly workspaceRoot?: string;
  /**
   * Existing directory that receives each run's artifact (patch + manifest) before its workspace is
   * disposed. It must not overlap the workspace root. Requires git. Without it nothing is preserved.
   */
  readonly artifactRoot?: string;
  readonly leaseTtlMs?: number;
  readonly pollIntervalMs?: number;
  /** Exit when no run is queued instead of polling. */
  readonly once?: boolean;
  /** Exit after this many claimed runs. */
  readonly maxRuns?: number;
  readonly signal: AbortSignal;
  readonly log?: (record: WorkerLogRecord) => void;
  /**
   * Model provider selection for governed agent execution:
   * - "in-process": deterministic built-in operations (echo, sum, slow) via InProcessExecutionProvider (default).
   * - "fixture": 100% offline, deterministic fixture model via GovernedAgentExecutionProvider.
   * - "ollama": live local open-weight model execution via OllamaModelProvider.
   * - "openai-compatible": opt-in external/self-hosted OpenAI-compatible endpoint via OpenAICompatibleModelProvider.
   */
  readonly modelProvider?: "in-process" | "fixture" | "ollama" | "openai-compatible";
  /** Local or remote model identifier (e.g. "qwen2.5-coder:1.5b" for ollama, or custom model name). */
  readonly model?: string;
  /** Custom Ollama base URL (defaults to http://127.0.0.1:11434). */
  readonly ollamaBaseUrl?: string;
  /** Custom OpenAI-compatible base URL (defaults to EMERALD_MODEL_BASE_URL / OPENAI_BASE_URL). */
  readonly modelBaseUrl?: string;
  /** Optional API key for openai-compatible provider (defaults to EMERALD_API_KEY / OPENAI_API_KEY). */
  readonly modelApiKey?: string;
  /** Optional logical provider label for openai-compatible telemetry (defaults to EMERALD_MODEL_PROVIDER). */
  readonly modelProviderName?: string;
  /** Explicit spend cap in USD for openai-compatible provider (defaults to EMERALD_SPEND_CAP_USD; 0 fails closed). */
  readonly spendCapUsd?: number;
  /** Optional explicit model allowlist for openai-compatible provider. */
  readonly allowedModels?: readonly string[];
  /** Inference timeout limit in ms for the model provider (defaults to 120000 ms for live providers). */
  readonly modelTimeoutMs?: number;
  /** Optional Ollama keep_alive duration (defaults to "10m"). */
  readonly ollamaKeepAlive?: string | number;
  /** Optional Ollama num_ctx context window size in tokens (defaults to undefined, using model default). */
  readonly ollamaNumCtx?: number;
  /** Optional custom AgentBrainPort for testing or direct dependency injection. */
  readonly agentBrain?: AgentBrainPort;
  /**
   * Explicit operator opt-in: authorize autonomous completion for Mission Contracts that declare no verification
   * specifications. Default false (fail closed: such runs end as COMPLETION_UNVERIFIABLE -> FAILED, never COMPLETED).
   * Each use is recorded durably as "verification.unverified_completion_authorized".
   */
  readonly allowUnverifiedCompletion?: boolean;
  /**
   * Optional physical execution provider for tools when modelProvider is "fixture" or "ollama".
   * If omitted, physical command execution (run_command) is not registered, preventing recursive re-entry.
   */
  readonly physicalExecutionProvider?: ExecutionProvider;
  /**
   * Selection for physical execution provider when modelProvider is "fixture" or "ollama":
   * - "docker": isolated OCI container execution via DockerExecutionProvider.
   * - "none": no physical execution provider (run_command will fail closed).
   * Defaults to "docker" when modelProvider is "ollama", and "none" when modelProvider is "fixture".
   */
  readonly physicalProvider?: "docker" | "none";
  /**
   * Operator override for the default `run_command` timeout (ms) applied by the ToolExecutionGateway when a
   * proposal does not request one. Only used when modelProvider is "fixture" or "ollama". Must be a positive
   * integer no greater than the tool's declared maxTimeoutMs; the Mission Contract timeout still caps it.
   * The model-facing tool catalog and schema are unchanged. Defaults to the tool definition's own default.
   */
  readonly runCommandTimeoutMs?: number;
  /**
   * Source of the local provider's installed-model inventory (name + digest), used by the governed model
   * gate when modelProvider is "ollama" and no agentBrain is injected. Defaults to the Ollama model list
   * endpoint (metadata only; no inference). Injectable for deterministic tests.
   */
  readonly modelInventoryProvider?: () => Promise<readonly { readonly name: string; readonly digest: string }[]>;
  /** Optional lifecycle telemetry facade for metrics/traces/logs (observability only, zero execution authority). */
  readonly telemetry?: EmeraldLifecycleTelemetry;
  /** Optional pre-configured governed connector service passed into WorkerRuntime. */
  readonly connectorService?: GovernedToolConnectorService;
  /** Optional custom BoundedRepairLoopController. Defaults to a standard BoundedRepairLoopController. */
  readonly repairController?: BoundedRepairLoopController;
  /** Optional custom ProductionRepairOrchestrator for mission-driven repair orchestration. */
  readonly repairOrchestrator?: ProductionRepairOrchestrator;
  /** Optional repair limits for the default BoundedRepairLoopController. */
  readonly repairLimits?: Partial<RepairLimits>;
}


export interface WorkerHostResult {
  readonly workerId: string;
  readonly runsProcessed: number;
  readonly errors: number;
}

/** The deterministic operations a stock worker can execute. */
export const BUILT_IN_OPERATIONS: readonly DeterministicOperation[] = [new EchoOperation(), new SumOperation(), new SlowOperation()];

const defaultLog = (record: WorkerLogRecord): void => {
  process.stdout.write(JSON.stringify(record) + "\n");
};

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * 100% offline deterministic fixture model provider.
 * Requires zero network access, zero daemon processes, and zero model downloads.
 */
export class DeterministicFixtureModelProvider implements ModelProviderPort {
  readonly providerName = "fixture";
  readonly model: string;
  private callCount = 0;

  constructor(model: string = "fixture-agent") {
    this.model = model;
  }

  async generate(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    if (request.abortSignal?.aborted) {
      throw new ModelRequestCancelledError("Fixture model request was cancelled by signal");
    }
    if (request.timeoutMs <= 0) {
      throw new ModelRequestTimeoutError("Fixture model request exceeded timeout limit");
    }

    this.callCount++;

    const promptText = (request.input ?? []).map((m) => m.content).join("\n");
    const userMsg = request.input?.find((m) => m.role === "user");
    const userContent = userMsg?.content ?? "";

    // Negative testing hook: deliberate fail-closed invalid tool proposal
    if (
      promptText.includes("fail-closed") ||
      promptText.includes("invalid tool") ||
      promptText.includes("invalid_tool")
    ) {
      return {
        requestId: request.requestId,
        model: this.model,
        outputText: JSON.stringify({
          isGoalReached: false,
          toolName: "non_existent_unregistered_tool",
          inputPayload: { invalid: true },
          rationale: "Deliberately proposing an invalid tool for testing",
        }),
        finishReason: "STOP",
        durationMs: 5,
        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
      };
    }

    // Identify target file from task objective if specified
    const objectiveMatch = userContent.match(/### Task Objective & Criteria\s*\n([^\n]+)/);
    const taskObjective = objectiveMatch?.[1] ?? userContent;

    // Check if read_file observation is already present in context observations
    const hasReadObservation =
      userContent.includes("read_file") &&
      (userContent.includes("FILE_CONTENT") ||
        userContent.includes("TOOL_OUTPUT") ||
        userContent.includes("File Content:") ||
        userContent.includes("Observation (TOOL_OUTPUT)") ||
        userContent.includes("SUCCEEDED") ||
        userContent.includes("ACTION_HISTORY") ||
        userContent.includes("TOOL_RESULT") ||
        userContent.includes("REPEATED_IDENTICAL_READ"));

    const fileMatch =
      taskObjective.match(/(?:read|inspect|file)\s+([a-zA-Z0-9_\-./\\]+)/i) ??
      taskObjective.match(/\b([a-zA-Z0-9_\-./\\]+\.[a-zA-Z0-9]+)\b/);
    const targetFile = fileMatch ? fileMatch[1] : undefined;

    if (targetFile && !hasReadObservation) {
      return {
        requestId: request.requestId,
        model: this.model,
        outputText: JSON.stringify({
          isGoalReached: false,
          toolName: "read_file",
          inputPayload: { path: targetFile },
          rationale: `Reading ${targetFile} to complete task inspection`,
        }),
        finishReason: "STOP",
        durationMs: 10,
        usage: { inputTokens: 50, outputTokens: 30, totalTokens: 80 },
      };
    }

    // Support read-only code search workflow
    const hasSearchObservation =
      userContent.includes("search_code") &&
      (userContent.includes("matches") ||
        userContent.includes("TOOL_OUTPUT") ||
        userContent.includes("Observation (TOOL_OUTPUT)"));

    const isSearchTask = taskObjective.toLowerCase().includes("search");
    if (isSearchTask && !hasSearchObservation) {
      const patternMatch = taskObjective.match(/pattern\s+([a-zA-Z0-9_\-]+)/i);
      const query = patternMatch ? patternMatch[1] : "emerald";
      return {
        requestId: request.requestId,
        model: this.model,
        outputText: JSON.stringify({
          isGoalReached: false,
          toolName: "search_code",
          inputPayload: { query },
          rationale: `Searching workspace for query '${query}'`,
        }),
        finishReason: "STOP",
        durationMs: 10,
        usage: { inputTokens: 50, outputTokens: 30, totalTokens: 80 },
      };
    }

    return {
      requestId: request.requestId,
      model: this.model,
      outputText: JSON.stringify({
        isGoalReached: true,
        rationale: "Task objective satisfied and verified",
      }),
      finishReason: "STOP",
      durationMs: 10,
      usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
    };
  }
}

export async function runWorkerHost(options: WorkerHostOptions): Promise<WorkerHostResult> {
  if (!options.dbPath || options.dbPath === ":memory:") {
    throw new WorkerHostConfigError("dbPath must be the path of an existing database file");
  }
  if (!fs.existsSync(options.dbPath) || !fs.statSync(options.dbPath).isFile()) {
    throw new WorkerHostConfigError(`Database not found (a worker never creates one; use 'emerald submit' first): ${options.dbPath}`);
  }
  if (options.workspaceRoot !== undefined && (!fs.existsSync(options.workspaceRoot) || !fs.statSync(options.workspaceRoot).isDirectory())) {
    throw new WorkerHostConfigError(`workspaceRoot must be an existing directory (it is never created): ${options.workspaceRoot}`);
  }
  if (options.artifactRoot !== undefined) {
    if (!fs.existsSync(options.artifactRoot) || !fs.statSync(options.artifactRoot).isDirectory()) {
      throw new WorkerHostConfigError(`artifactRoot must be an existing directory (it is never created): ${options.artifactRoot}`);
    }
    if (options.workspaceRoot === undefined) {
      throw new WorkerHostConfigError("artifactRoot requires workspaceRoot: artifacts are exported from run workspaces");
    }
    const artifactReal = fs.realpathSync(options.artifactRoot);
    const workspaceReal = fs.realpathSync(options.workspaceRoot);
    const within = (parent: string, child: string): boolean => {
      const rel = path.relative(parent, child);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    if (within(workspaceReal, artifactReal) || within(artifactReal, workspaceReal)) {
      throw new WorkerHostConfigError("artifactRoot and workspaceRoot must not contain one another");
    }
    try {
      assertGitAvailable();
    } catch (err: unknown) {
      throw new WorkerHostConfigError(err instanceof Error ? err.message : String(err));
    }
  }
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 3_600_000) {
    throw new WorkerHostConfigError("pollIntervalMs must be an integer between 10 and 3600000");
  }
  if (options.maxRuns !== undefined && (!Number.isInteger(options.maxRuns) || options.maxRuns < 1)) {
    throw new WorkerHostConfigError("maxRuns must be a positive integer");
  }
  if (
    options.modelProvider !== undefined &&
    !["in-process", "fixture", "ollama", "openai-compatible"].includes(options.modelProvider)
  ) {
    throw new WorkerHostConfigError(
      `Unsupported model provider: '${options.modelProvider}'. Supported: in-process, fixture, ollama, openai-compatible`
    );
  }
  if (
    options.physicalProvider !== undefined &&
    !["docker", "none"].includes(options.physicalProvider)
  ) {
    throw new WorkerHostConfigError(
      `Unsupported physical provider: '${options.physicalProvider}'. Supported: docker, none`
    );
  }

  const runCommandMaxTimeoutMs = RUN_COMMAND_TOOL.resourceDescriptor.maxTimeoutMs ?? 60000;
  if (
    options.runCommandTimeoutMs !== undefined &&
    (!Number.isInteger(options.runCommandTimeoutMs) ||
      options.runCommandTimeoutMs < 1 ||
      options.runCommandTimeoutMs > runCommandMaxTimeoutMs)
  ) {
    throw new WorkerHostConfigError(
      `runCommandTimeoutMs must be an integer between 1 and ${runCommandMaxTimeoutMs}`
    );
  }
  // Gateway-only registry: identical tool set, with only run_command's default timeout overridden.
  const gatewayToolRegistry =
    options.runCommandTimeoutMs === undefined
      ? undefined
      : new StaticToolRegistry(
          EXTENDED_TOOL_DEFINITIONS.map((tool) =>
            tool.name === "run_command"
              ? Object.freeze({
                  ...tool,
                  resourceDescriptor: Object.freeze({
                    ...tool.resourceDescriptor,
                    defaultTimeoutMs: options.runCommandTimeoutMs,
                  }),
                })
              : tool
          )
        );

  const log = options.log ?? defaultLog;
  const stamp = (event: string, extra: Record<string, unknown> = {}): WorkerLogRecord => ({ ts: new Date().toISOString(), event, ...extra });
  const workerId = options.workerId ?? `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

  const clock = new SystemClock();
  // Governed model gate (fail closed): a live local model is used only if it is registered in the approved
  // open-weight registry, installed in the local provider, and its installed digest matches the registry.
  // Skipped when an agentBrain is injected, because no model is selected by this host in that case.
  let approvedModelDigest: string | null = null;
  if (options.modelProvider === "ollama" && !options.agentBrain) {
    if (!options.model || options.model.trim().length === 0) {
      throw new WorkerHostConfigError(
        "WorkerHost requires an explicit approved options.model for ollama provider; refusing unregistered default fallback"
      );
    }
    const requestedModel = options.model;
            const router = new GovernedModelRouterService();
            const profile = router.getModelProfile(requestedModel);
            if (!profile) {
              throw new WorkerHostConfigError(
                `Model '${requestedModel}' is not in the approved open-weight model registry; refusing to start`,
              );
            }
            let inventory: readonly { readonly name: string; readonly digest: string }[];
            try {
              inventory = await (options.modelInventoryProvider
                ? options.modelInventoryProvider()
                : fetchOllamaModelInventory(options.ollamaBaseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434"));
            } catch (err: unknown) {
              // An unreachable inventory must fail closed: we cannot prove the model is approved/installed.
              throw new WorkerHostConfigError(
                `Cannot confirm that model '${requestedModel}' is installed: model inventory is unavailable (${err instanceof Error ? err.message : String(err)})`,
              );
            }
            const readiness = router.applyInstalledInventory(inventory).find((r) => r.modelId === requestedModel);
            const installed = inventory.some((m) => m.name === requestedModel);
            if (!installed) {
              throw new WorkerHostConfigError(
                `Model '${requestedModel}' is registered but not installed; refusing to start`,
              );
            }
            if (!readiness?.installed || !readiness.digestMatches) {
              throw new WorkerHostConfigError(
                `Installed digest of model '${requestedModel}' does not match the approved registry digest; refusing to start`,
              );
            }
            approvedModelDigest = router.getModelProfile(requestedModel)!.modelDigest;
            log(stamp("worker.model.approved", { model: requestedModel, modelDigest: approvedModelDigest }));
  } else if (options.modelProvider === "ollama" && options.agentBrain) {
    // Auditable: an injected brain has no verifiable model identity. Role-bearing and model-assigned
    // tasks are refused by the assignment guard below.
    log(stamp("worker.model.gate_skipped", { reason: "agentBrain injected; no model identity verified" }));
  }

  let resolvedOpenAiCompatModel: string | undefined;
  let resolvedOpenAiCompatBaseUrl: string | undefined;
  let resolvedOpenAiCompatApiKey: string | undefined;
  let resolvedOpenAiCompatSpendCap: number | undefined;
  if (options.modelProvider === "openai-compatible" && !options.agentBrain) {
    resolvedOpenAiCompatModel = (options.model ?? process.env.EMERALD_MODEL_NAME)?.trim();
    if (!resolvedOpenAiCompatModel) {
      throw new WorkerHostConfigError(
        "WorkerHost requires an explicit model for openai-compatible provider (options.model or EMERALD_MODEL_NAME)"
      );
    }
    resolvedOpenAiCompatBaseUrl = (
      options.modelBaseUrl ??
      process.env.EMERALD_MODEL_BASE_URL ??
      process.env.OPENAI_BASE_URL ??
      ""
    )
      .trim()
      .replace(/\/+$/, "");
    if (!resolvedOpenAiCompatBaseUrl) {
      throw new WorkerHostConfigError(
        "WorkerHost requires an explicit base URL for openai-compatible provider (--model-base-url, EMERALD_MODEL_BASE_URL, or OPENAI_BASE_URL)"
      );
    }
    resolvedOpenAiCompatApiKey =
      options.modelApiKey ?? process.env.EMERALD_API_KEY ?? process.env.OPENAI_API_KEY;
    if (!resolvedOpenAiCompatApiKey || resolvedOpenAiCompatApiKey.trim().length === 0) {
      throw new WorkerHostConfigError(
        "WorkerHost requires an API key for openai-compatible provider (EMERALD_API_KEY or OPENAI_API_KEY)"
      );
    }
    try {
      resolvedOpenAiCompatSpendCap = parseSpendCapUsd(
        options.spendCapUsd,
        process.env.EMERALD_SPEND_CAP_USD,
        0,
        "openai-compatible"
      );
    } catch (err: unknown) {
      throw new WorkerHostConfigError(err instanceof Error ? err.message : String(err));
    }
    if (resolvedOpenAiCompatSpendCap <= 0) {
      throw new WorkerHostConfigError(
        "WorkerHost requires a positive spend cap (> 0) for openai-compatible provider (--spend-cap-usd or EMERALD_SPEND_CAP_USD)"
      );
    }
    log(
      stamp("worker.model.configured", {
        modelProvider: "openai-compatible",
        model: resolvedOpenAiCompatModel,
        baseUrl: resolvedOpenAiCompatBaseUrl,
        spendCapUsd: resolvedOpenAiCompatSpendCap,
      })
    );
  } else if (options.modelProvider === "openai-compatible" && options.agentBrain) {
    log(stamp("worker.model.gate_skipped", { reason: "agentBrain injected; openai-compatible provider bypassed" }));
  }

  const store = new SqliteStateStore({ location: options.dbPath });
  try {
    let workspace: NodeFsWorkspaceAdapter | undefined;
    if (options.workspaceRoot) {
      try {
        workspace = new NodeFsWorkspaceAdapter({ workspaceRoot: options.workspaceRoot });
      } catch (err: unknown) {
        throw new WorkerHostConfigError(`Invalid workspaceRoot: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const coordinator = new RunCoordinator(store, clock, undefined, workspace);
    const repairController = options.repairController ?? new BoundedRepairLoopController(options.repairLimits);
    const repairOrchestrator = options.repairOrchestrator;
    let runtime: WorkerRuntime;

    try {
      if (
        options.modelProvider === "fixture" ||
        options.modelProvider === "ollama" ||
        options.modelProvider === "openai-compatible"
      ) {
        let brain: AgentBrainPort;
        if (options.agentBrain) {
          brain = options.agentBrain;
        } else if (options.modelProvider === "ollama") {
          const ollama = new OllamaModelProvider({
            baseURL: options.ollamaBaseUrl,
            defaultModel: options.model,
            allowedModels: options.model ? [options.model] : undefined,
            keepAlive: options.ollamaKeepAlive,
            numCtx: options.ollamaNumCtx,
            ...(options.telemetry ? { telemetry: options.telemetry } : {}),
          });
          brain = new LiveAgentBrain({
            modelProvider: ollama,
            model: options.model ?? "deterministic",
            timeoutMs: options.modelTimeoutMs ?? 120000,
            enableDynamicToolFiltering: true,
            clock,
          });
        } else if (options.modelProvider === "openai-compatible") {
          const openaiCompat = new OpenAICompatibleModelProvider({
            ...(options.modelProviderName ? { providerName: options.modelProviderName } : {}),
            baseURL: resolvedOpenAiCompatBaseUrl,
            apiKey: resolvedOpenAiCompatApiKey,
            defaultModel: resolvedOpenAiCompatModel,
            allowedModels:
              options.allowedModels ??
              (resolvedOpenAiCompatModel ? [resolvedOpenAiCompatModel] : undefined),
            timeoutMs: options.modelTimeoutMs ?? 120000,
            spendCapUsd: resolvedOpenAiCompatSpendCap,
            ...(options.telemetry ? { telemetry: options.telemetry } : {}),
          });
          brain = new LiveAgentBrain({
            modelProvider: openaiCompat,
            model: resolvedOpenAiCompatModel!,
            timeoutMs: options.modelTimeoutMs ?? 120000,
            enableDynamicToolFiltering: true,
            clock,
          });
        } else {
          const fixtureModel = new DeterministicFixtureModelProvider(options.model ?? "fixture-agent");
          brain = new LiveAgentBrain({
            modelProvider: fixtureModel,
            model: options.model ?? "fixture-agent",
            clock,
          });
        }

        if (options.modelProvider === "ollama") {
          // Live-model mode: a role-bearing task may reach the brain only with a matching governed assignment.
          brain = new ModelAssignmentEnforcingBrain({
            inner: brain,
            stateStore: store,
            verifiedModel:
              approvedModelDigest !== null && !options.agentBrain
                ? { modelId: options.model!, modelDigest: approvedModelDigest }
                : null,
            onDecision: (record) =>
              log(stamp(record.allowed ? "worker.model.assignment_accepted" : "worker.model.assignment_refused", { ...record })),
          });
        }

        const governedProvider = new GovernedAgentExecutionProvider({
          clock,
        });

        const isLiveProvider =
          options.modelProvider === "ollama" || options.modelProvider === "openai-compatible";

        const physicalExecutionProvider =
          options.physicalExecutionProvider ??
          (options.physicalProvider === "none"
            ? undefined
            : options.physicalProvider === "docker" || isLiveProvider
              ? new DockerExecutionProvider()
              : undefined);

        runtime = new WorkerRuntime({
          workerId,
          hostname: os.hostname(),
          pid: process.pid,
          coordinator,
          clock,
          leaseTtlMs: options.leaseTtlMs,
          workspacePort: workspace,
          executionProvider: governedProvider,
          physicalExecutionProvider,
          ...(gatewayToolRegistry ? { toolRegistry: gatewayToolRegistry } : {}),
          repositoryImporter: new NodeFsRepositoryImporter(),
          allowUnverifiedCompletion: options.allowUnverifiedCompletion === true,
          repairController,
          ...(repairOrchestrator ? { repairOrchestrator } : {}),
          ...(options.artifactRoot ? { artifactExporter: new GitArtifactExporter({ artifactRoot: options.artifactRoot }) } : {}),
          ...(options.telemetry ? { telemetry: options.telemetry } : {}),
          ...(options.connectorService ? { connectorService: options.connectorService } : {}),
        });

        const stepController = new AgentStepController({
          coordinator,
          stateStore: store,
          workerRuntime: runtime,
          agentBrain: brain,
          clock,
          enableGovernedVerificationStage: true,
          enableDynamicToolFiltering: isLiveProvider,
          allowUnverifiedCompletion: options.allowUnverifiedCompletion === true,
          boundedRepairLoop: repairController,
          ...(runtime.memoryService ? { scopedMemory: runtime.memoryService } : {}),
          ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        });

        governedProvider.setStepController(stepController);
      } else {
        const executionProvider = new InProcessExecutionProvider(BUILT_IN_OPERATIONS);
        runtime = new WorkerRuntime({
          workerId,
          hostname: os.hostname(),
          pid: process.pid,
          coordinator,
          clock,
          leaseTtlMs: options.leaseTtlMs,
          workspacePort: workspace,
          executionProvider,
          repositoryImporter: new NodeFsRepositoryImporter(),
          allowUnverifiedCompletion: options.allowUnverifiedCompletion === true,
          repairController,
          ...(repairOrchestrator ? { repairOrchestrator } : {}),
          ...(options.artifactRoot ? { artifactExporter: new GitArtifactExporter({ artifactRoot: options.artifactRoot }) } : {}),
          ...(options.telemetry ? { telemetry: options.telemetry } : {}),
          ...(options.connectorService ? { connectorService: options.connectorService } : {}),
        });
      }
    } catch (err: unknown) {
      throw new WorkerHostConfigError(`Invalid worker configuration: ${err instanceof Error ? err.message : String(err)}`);
    }

    log(
      stamp("worker.started", {
        workerId,
        dbPath: options.dbPath,
        once: options.once ?? false,
        workspaceRoot: options.workspaceRoot ?? null,
        modelProvider: options.modelProvider ?? "in-process",
        allowUnverifiedCompletion: options.allowUnverifiedCompletion === true,
        model: options.model ?? resolvedOpenAiCompatModel ?? null,
        executionMode:
          options.modelProvider === "ollama" || options.modelProvider === "openai-compatible"
            ? "live"
            : "fixture",
      })
    );
    let runsProcessed = 0;
    let errors = 0;
    // A ref'd timer keeps the process alive while idle-polling is awaiting only an abort signal.
    const keepAlive = setInterval(() => {}, 2_147_483_647);
    try {
      while (!options.signal.aborted) {
        let result;
        try {
          result = await runtime.runOnce();
        } catch (err: unknown) {
          errors++;
          log(stamp("worker.error", { workerId, error: err instanceof Error ? err.message : String(err) }));
          if (options.once) break;
          await abortableSleep(pollIntervalMs, options.signal);
          continue;
        }
        if (result.status === "IDLE") {
          if (options.once) break;
          await abortableSleep(pollIntervalMs, options.signal);
          continue;
        }
        runsProcessed++;
        log(stamp("worker.run.finished", {
          workerId,
          runId: result.runId,
          status: result.status,
          executionMode:
            options.modelProvider === "ollama" || options.modelProvider === "openai-compatible"
              ? "live"
              : "fixture",
        }));
        if (options.maxRuns !== undefined && runsProcessed >= options.maxRuns) break;
      }
    } finally {
      clearInterval(keepAlive);
      log(stamp("worker.stopped", { workerId, runsProcessed, errors }));
    }
    return { workerId, runsProcessed, errors };
  } finally {
    store.close();
  }
}
