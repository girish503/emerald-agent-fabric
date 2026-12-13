<div align="center">

# Emerald Agent Fabric

**Governed execution runtime, clean-room verifier, and offline guardrail replay harness for autonomous software-engineering agents.**

*The model proposes. The runtime governs. The sandbox executes. The verifier decides. The evidence proves.*

[![CI](https://github.com/girish503/emerald-agent-fabric/actions/workflows/posix-integrity.yml/badge.svg)](https://github.com/girish503/emerald-agent-fabric/actions/workflows/posix-integrity.yml)
[![Release](https://img.shields.io/badge/Release-v0.3.0-blue.svg)](https://github.com/girish503/emerald-agent-fabric/releases/tag/v0.3.0)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20.x%20%7C%2022.x%20%7C%2024.x-339933.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[Quickstart](#quickstart) · [Why Emerald](#why-emerald) · [Guardrail Kernel](#guardrail-kernel--trace-replay-harness) · [Architecture](#architecture) · [Benchmarks](#benchmarks-and-quality-gate) · [Providers](#model-configuration) · [Security](#security-invariants) · [Contributing](#contributing-and-license)

</div>

---

**Emerald Agent Fabric** is research-grade execution infrastructure for running coding agents safely against real repositories. Instead of trusting LLM self-reports or system prompts, Emerald treats every model output as an **untrusted proposal**—enforcing typed schemas, capability allowlists, lease fencing, human approval gates, clean-room verification, and tamper-evident `emerald-trace-v1` offline replay.

---

## Why Emerald

| Challenge in Autonomous Agents | How Emerald Enforces It Structurally |
|---|---|
| **Model claims "done" without working code** | Completion is authorized only by deterministic, clean-room test/command verification (`AgentStepController` + `CleanRoomVerifier`). |
| **Unsafe or unauthorized tool calls** | Typed Zod tool schemas, capability allowlists, and strict workspace path/symlink containment (`src/domain/workspace-path.ts`, `ProposalValidator`). |
| **Agent approves its own privileged actions** | Privileged steps pause in `WAITING_APPROVAL`; self-approval by agent/model identities is rejected fail-closed (`ApprovalControl`, `RunCoordinator`). |
| **Crash or retry duplicates side effects** | SQLite WAL persistence with `BEGIN IMMEDIATE`, time-bounded worker lease fencing, and no blind retries of non-idempotent mutations. |
| **Prompt/model regressions go unmeasured** | Every run records an `emerald-trace-v1` trace for zero-cost offline replay, span-by-span diffing, 7-rule guardrail checks, and hashed scorecards. |

### What Emerald Is Not
- **Not a coding IDE or chatbot** — it is an execution & evaluation harness for measuring and constraining agents, not Cursor, Copilot, or Devin.
- **Not prompt-only safety** — limits live in TypeScript state machines, capability fences, SQLite transactions, and sandbox boundaries.
- **Not a model-training repo** — it evaluates local open-weight and hosted models reproducibly without training weights.

---

## Quickstart

### Prerequisites
- **Node.js** `20.x`, `22.x`, or `24.x` (tested on `v22` in Linux CI and `v24` on Windows)
- **Git** and **Python 3.10+** (for benchmark verification scripts)
- **Optional:** [Ollama](https://ollama.com/) for local open-weight models, or an OpenAI-compatible endpoint (Groq, OpenRouter, vLLM)

### 1. Clone, Build & Verify Offline (₹0, Zero Network Calls)

```bash
git clone https://github.com/girish503/emerald-agent-fabric.git
cd emerald-agent-fabric
npm install

# Compile TypeScript backend and browser UI bundle
npm run build
node apps/web/build.js

# Run offline quality gates (typechecks, 978 smoke tests, 7/7 guardrail check)
npm run typecheck
npm run typecheck:tests
npm run test:smoke
npm run guardrail:check
```

### 2. Launch the Governance Dashboard & Trace Workbench

Start the Fastify HTTP/SSE server with an explicit operator principal (local development token only—replace in production):

```bash
# Bash / macOS / Linux
export EMERALD_API_PRINCIPALS='[{"token":"emerald-dev-operator-token-alpha1","principalId":"dev-operator","tenantId":"tenant-default","role":"operator"}]'
node bin/emerald.js server --db ./emerald.db --host 127.0.0.1 --port 3000 --web-ui-root apps/web
```

```powershell
# Windows PowerShell
$env:EMERALD_API_PRINCIPALS = '[{"token":"emerald-dev-operator-token-alpha1","principalId":"dev-operator","tenantId":"tenant-default","role":"operator"}]'
node bin/emerald.js server --db ./emerald.db --host 127.0.0.1 --port 3000 --web-ui-root apps/web
```

Open **`http://127.0.0.1:3000/`**, enter `emerald-dev-operator-token-alpha1` in the Auth Gate banner, and click **Sign In** to view live tasks, multi-agent DAGs, human approvals, and the **Trace Replay, Diff & Scorecard Workbench** pre-loaded with 20 synthetic fixtures.

---

## Guardrail Kernel & Trace Replay Harness

Emerald includes a pure, zero-I/O guardrail execution engine ([src/kernel/guardrail-pipeline.ts](./src/kernel/guardrail-pipeline.ts), [ADR-0045](./docs/adr/ADR-0045-guardrail-kernel-pipeline.md)) shared across CLI evaluation, offline replay, trace diffing, and scorecards:

| # | Guardrail Rule | What It Enforces Fail-Closed |
|---|---|---|
| 1 | `schema_valid` | Trace conforms strictly to the versioned `emerald-trace-v1` schema. |
| 2 | `provenance` | Tool spans declare `trusted` / `untrusted` provenance and block privileged downstream tools after untrusted reads or prompt-injection patterns. |
| 3 | `redaction` | Rejects unredacted API keys or secret-shaped tokens in spans, approvals, verdicts, or repairs. |
| 4 | `capability` | Every tool span stays strictly inside the task's capability allowlist. |
| 5 | `approval` | Flags execution spans occurring during unresolved pauses or before operator approval timestamps. |
| 6 | `verification` | Blocks `COMPLETED` traces lacking a verified verdict or carrying unresolved failures. |
| 7 | `llm_telemetry` | Requires finite, non-negative `latencyMs` and `costUsd` on every LLM span (local Ollama explicitly records `costUsd: 0`). |

### Trace, Replay, Diff & Scorecard Operations

| Operation | Command / Programmatic Entrypoint |
|---|---|
| **Evaluate trace guardrails (CI/CLI)** | `node bin/emerald.js eval guardrails tests/fixtures/trace-valid.json` (`npm run guardrail:check`) |
| **Run deterministic fixtures** | `node bin/emerald.js eval run-fixtures` |
| **Record a trace** | Automatic in `RunCoordinator.tryRecordTrace` on terminal/`WAITING_APPROVAL` runs (`src/evidence/trace-recorder.ts`) |
| **Replay offline (0 model calls)** | `new TraceReplayRunner({ traceStore }).replay(traceOrId)` (`src/evidence/trace-replay-runner.ts`) |
| **Diff two traces / score a set** | `diffTraces` / `diffReplayReports` (`src/evidence/trace-differ.ts`) and `scoreTraceSet` (`src/evidence/trace-scorecard.ts`) or Workbench UI / `GET /api/v1/traces*` |

![Trace List and Guardrail Outcomes in Workbench](docs/images/trace-workbench-list.png)
*Figure 1: Read-only Trace Workbench (`apps/web`) — Showing fixture statuses, verdicts, and `trace-02-ollama-1.5b-success-patch` passing 7/7 guardrails (report hash `05ed25a45435c96a`).*

![Full-Set Scorecard in Workbench](docs/images/trace-workbench-scorecard.png)
*Figure 2: Full-Set Scorecard View — Counting all 20 synthetic fixtures (`18` all passed, `2` with violations, `COMPLETED_WITHOUT_VERDICT: 1`, `$0 / $0` cost, `Scorecard Hash: f03aa2ef7ae581ad`).*

---

## Visual Proof

### 1. Operator Governance Dashboard & Telemetry Stack

![Emerald Operator Governance Dashboard](docs/images/dashboard.png)
*Figure 3: Operator Governance Dashboard (`apps/web`) — Worker lease status, health counters, governed task submission, and append-only event stream.*

![Emerald Grafana Live Mission Governance Dashboard](docs/images/grafana-live-mission-dashboard.png)
*Figure 4: Grafana Mission Governance Dashboard (`infra/monitoring`, scraping `/metrics`) — Displaying 15 total tasks, 11 completed runs, 8 verifications passed (`0` failed), 2 repair attempts, 2 approved gates, and `$0.0013` cumulative session spend.*

### 2. Live Multi-Agent DAG, Approval Pause & Verification Proof

![Emerald Frontend Workspace Mid-Run DAG](docs/images/frontend-workspace-mid-run.png)
*Figure 5: Live 4-Role Mission DAG (`Researcher -> Coder -> Tester -> Reviewer`) — `CODER` paused in `WAITING_APPROVAL`, locking downstream steps until an authorized operator approves or rejects.*

![Emerald Frontend Workspace Completed Proof Card](docs/images/frontend-workspace-completed-proof.png)
*Figure 6: Sovereign Verification Proof — All 4 DAG nodes `VERIFIED` green with SHA-256 verification card confirming 7/7 clean-room integration tests passed.*

---

## Architecture

Emerald uses a strict **Hexagonal (Ports & Adapters)** layout where dependencies point inward toward pure domain invariants and the guardrail kernel:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           Operator & Web Interfaces                         │
│   ├── CLI (bin/emerald.js -> src/cli/emerald-cli.ts)                        │
│   ├── Dashboard & Trace Workbench (apps/web/src/components/)                │
│   ├── HTTP / SSE Control Plane (src/transport/http/server.ts)               │
│   └── Observability (otel-observability.ts, prometheus-registry.ts,         │
│       langfuse-exporter.ts)                                                 │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ Ports (src/ports/)
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                        Control Plane & Governance                           │
│   ├── RunCoordinator & Auto Trace Recording (application/run-coordinator.ts)│
│   ├── TaskRouterService (application/task-router.ts)                        │
│   ├── ApprovalControl (control-plane/approval-control.ts)                   │
│   └── CapabilityFenceEnforcer & Workspace Containment                       │
│       (application/capability-fence-enforcer.ts, domain/workspace-path.ts)  │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                 Runtime Loop, Pure Kernel & Model Gateway                   │
│   ├── Guardrail Kernel (src/kernel/guardrail-pipeline.ts — pure, zero I/O)  │
│   ├── WorkerHost, WorkerRuntime & AgentStepController                       │
│   ├── LiveAgentBrain & ProposalValidator (11-stage checks)                  │
│   ├── BoundedRepairLoopController & CleanRoomVerifier                       │
│   ├── Replay Harness (evidence/trace-recorder.ts, trace-replay-runner.ts)   │
│   └── Governed Model Router & Gateway Policy (allowlist, spend cap, 429)    │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ Adapters
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                     Persistence & Execution Adapters                        │
│   ├── SqliteStateStore & SqliteTraceStore (adapters/persistence/ WAL)       │
│   ├── Model Providers (ollama-model-provider.ts,                            │
│   │   openai-compatible-model-provider.ts)                                  │
│   └── Workspace & Sandbox (node-fs-workspace-adapter.ts,                    │
│       git-artifact-exporter.ts, docker-execution-provider.ts)               │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Repository Structure

```text
.
├── apps/web/                 # Browser Dashboard & Trace Workbench (esbuild -> dist/bundle.js)
├── bin/                      # CLI entrypoints (emerald.js, benchmark & live E2E runners)
├── benchmarks/               # Frozen benchmark cohorts & empirical result manifests
├── docs/                     # ADRs (ADR-0001..0045), architecture, reports, research, security
├── infra/monitoring/         # Prometheus & Grafana dashboards (docker-compose.monitoring.yml)
├── src/
│   ├── kernel/               # Pure, zero-I/O 7-rule Guardrail Pipeline (ADR-0045)
│   ├── domain/               # State machines, MissionContract, trace schemas, path containment
│   ├── ports/                # Storage, clock, workspace, tool, execution & model interfaces
│   ├── application/          # Step loop, RunCoordinator, WorkerHost/Runtime, verifiers, repair
│   ├── control-plane/        # Mission, Run, Evidence, and out-of-band Approval controls
│   ├── evidence/             # Trace recorder, offline replay runner, differ, scorecard, Zod schema
│   ├── adapters/             # SQLite WAL stores, Ollama/OpenAI-compat providers, FS/Git/Docker
│   ├── transport/http/       # Tenant-isolated Fastify REST & SSE server
│   └── cli/                  # Production CLI (`emerald` commands)
└── tests/                    # Domain, kernel, evidence, CLI, frontend, persistence, integration, E2E
```

---

## Model Configuration

Emerald is model-provider independent (`ModelProviderPort`) and enforces fail-closed allowlists, digest verification (Ollama), and spend caps (`OpenAICompatibleModelProvider`).

### 1. Local Open-Weight Models via Ollama (`₹0`, `http://127.0.0.1:11434`)

```bash
# 1. Pull an approved open-weight model (Emerald never downloads models automatically)
ollama pull qwen2.5-coder:1.5b

# 2. Submit a governed task and execute a single local worker pass
node bin/emerald.js submit --db ./emerald.db --task "Fix typo in parser tests"
node bin/emerald.js worker --db ./emerald.db --once --model-provider ollama --model qwen2.5-coder:1.5b
```

`WorkerHost` fails closed if an Ollama model is absent from `APPROVED_OPEN_WEIGHT_MODELS` (`src/domain/model-routing.ts`), missing from `/api/tags`, or has a SHA-256 digest mismatch. Optional env vars: `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_KEEP_ALIVE` (default `10m`), `OLLAMA_ALLOWED_MODELS`.

### 2. Opt-In OpenAI-Compatible Endpoints (Groq / OpenRouter / vLLM)

`emerald worker` and benchmark runners support open-weight models over any `/chat/completions` endpoint with an explicit allowlist and fail-closed positive spend cap:

```powershell
# Windows PowerShell
$env:EMERALD_MODEL_PROVIDER = "groq"
$env:EMERALD_MODEL_NAME = "openai/gpt-oss-120b"
$env:EMERALD_MODEL_BASE_URL = "https://api.groq.com/openai/v1"
$env:EMERALD_API_KEY = "<your-api-key>"
$env:EMERALD_SPEND_CAP_USD = "0.50"

# Run HumanEval benchmark or single worker pass
node bin/run-humaneval.js --provider groq --model openai/gpt-oss-120b --limit 3
node bin/emerald.js worker --db ./emerald.db --once --model-provider openai-compatible --model openai/gpt-oss-120b --model-base-url https://api.groq.com/openai/v1 --spend-cap-usd 0.50
```

```bash
# Bash / macOS / Linux
export EMERALD_MODEL_PROVIDER="groq"
export EMERALD_MODEL_NAME="openai/gpt-oss-120b"
export EMERALD_MODEL_BASE_URL="https://api.groq.com/openai/v1"
export EMERALD_API_KEY="<your-api-key>"
export EMERALD_SPEND_CAP_USD="0.50"
```

Additional gateway controls ([gateway-policy.ts](./src/adapters/models/gateway-policy.ts)):
- `EMERALD_ALLOWED_MODELS`: Comma-separated model allowlist enforced fail-closed.
- `EMERALD_STRICT_ENV_CONFIG="true"`: Disables default fallback URLs/models in provider constructors.

### 3. Deterministic Offline Fixture (`₹0`, Zero Network)

```bash
node bin/emerald.js eval run-fixtures
node bin/emerald.js worker --db ./emerald.db --once --model-provider fixture
```

---

## Benchmarks and Quality Gate

Emerald counts timeouts and empty patches as failures. Full per-task breakdowns live in [BENCHMARK.md](./BENCHMARK.md).

### Model Capability and Live Proof Runs

| Run | Benchmark | Model | Tasks | Budget / Task | Passed | Failed | Timed Out | Pass Rate | Key Finding |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **1** | SWE-bench Lite (Phase 5) | `qwen2.5-coder:1.5b` | 10 | 40s | 0 | 10 | 0 | **0.0%** | `EMPTY_PATCH`: Model exited before authoring file edits |
| **2** | SWE-bench Lite (Phase 5b) | `qwen2.5-coder:1.5b` | 10 | 180s | 0 | 0 | 10 | **0.0%** | `TIMED_OUT`: CPU inference latency exceeded task budget |
| **3** | HumanEval (Phase 5b) | `qwen2.5-coder:1.5b` | 10 | 180s | 0 | 6 | 4 | **0.0%** | `EMPTY_PATCH` (6) / `TIMED_OUT` during Turn 2 (4) |
| **4** | HumanEval (Phase 6) | `qwen2.5-coder:1.5b` | 3 | 600s | 0 | 3 | 0 | **0.0%** | `EMPTY_PATCH`: Finished in 156–203s with 0 edits |
| **5** | HumanEval (Pilot) | `openai/gpt-oss-120b` | 10 | 600s | 5 | 5 | 0 | **50.0%** | **5/5 verified patches on solvable tasks**; tasks 5–9 hit upstream quotas (`$0.0408` total) |
| **6** | HumanEval (Local 7B) | `qwen2.5-coder:7b` | 10 | 600s | 0 | 0 | 10 | **0.0%** | `TIMED_OUT`: Host RAM pressure (8 GB host) forced swap thrashing (>120s/step) |
| **7** | Live E2E Acceptance | `openai/gpt-oss-120b` | 6 | 180s | 6 | 0 | 0 | **100.0%** | **6/6 live operational scenarios passed** in 123.1s (`$0.0031` total spend) |
| **8** | Live Proof (`v0.3.0`) | `qwen2.5-coder:1.5b` | 1 (`HumanEval/0`) | 300s | 0 | 0 | 1 | **0.0%** | Empty patch (`0 B`), timed out at `300.9s`; auto-recorded trace passed **7/7 guardrails**, `$0` spend |

### Live Multi-Agent Mission & Six-Scenario E2E Proofs

- **4-Stage Mission DAG (`Researcher -> Coder -> Tester -> Reviewer`):** **4/4 subtasks verified**, **7/7 clean-room tests passed**, human approval enforced fail-closed, 1 bounded repair cycle resolved, `$0.0010` mission demo spend ([MISSION-DEMO-REPORT.md](./MISSION-DEMO-REPORT.md)).
- **Live 6-Scenario Acceptance Suite:** **6/6 passed** in `123.1s` for `$0.0031` total spend across success path, approval-required pause, verification repair, multi-agent DAG, crash recovery, and tenant isolation ([E2E-LIVE-REPORT.md](./docs/reports/E2E-LIVE-REPORT.md)).

### Quality & Benchmark Commands

```bash
npm run build                         # Compile all production TypeScript modules
node apps/web/build.js                # Bundle browser Dashboard & Trace Workbench
npm run typecheck                     # Production sources (0 errors)
npm run typecheck:tests               # Test sources (0 errors)
npm run test:smoke                    # Fast gate: 53 files / 978 tests (domain, evidence, frontend, kernel, CLI)
npm run guardrail:check               # Evaluate valid trace through pure kernel (7/7 checks)
npm run benchmark:humaneval           # Run HumanEval harness (node bin/run-humaneval.js)
npm run benchmark                     # Run SWE-bench Lite harness (node bin/run-benchmark.js)
```

---

## Security Invariants

1. **Fail-Closed Verification**: Model completion claims carry zero authority until clean-room tests/verifiers pass.
2. **Zero Self-Approval**: Agents and model identities cannot approve their own privileged requests.
3. **No Blind Retries**: Non-idempotent mutations pause for supervision rather than blindly retrying; HTTP 429 retries stay bounded at the router layer (`MAX_RATE_LIMIT_RETRIES_CAP = 3`).
4. **Lease-Fenced Transitions**: Workers run under time-bounded leases; expired leases fence stale transitions before mutation.
5. **Strict Path & Symlink Containment**: Workspace adapters and `ProposalValidator` block `..` traversal, cross-drive escapes, and escaping symlinks ([workspace-path.ts](./src/domain/workspace-path.ts)).
6. **Multi-Tenant Isolation**: Cross-tenant REST, DAG, approval, and SSE queries fail closed with HTTP 404 ([server.ts](./src/transport/http/server.ts)).

See [SECURITY.md](./SECURITY.md) for the full threat model and vulnerability disclosure policy.

---

## Reports & Documentation Index

- **[ADR-0045 — Guardrail Kernel Pipeline](./docs/adr/ADR-0045-guardrail-kernel-pipeline.md)** & **[Release v0.3.0](https://github.com/girish503/emerald-agent-fabric/releases/tag/v0.3.0)** & **[CHANGELOG.md](./CHANGELOG.md)**
- **[BENCHMARK.md](./BENCHMARK.md)**: Per-task benchmark tables across local `1.5B`/`7B`, Groq `120B`, and live E2E suites.
- **[E2E-LIVE-REPORT.md](./docs/reports/E2E-LIVE-REPORT.md)**: Six canonical live operational scenarios (`6/6` passed, `123.1s`, `$0.0031` spend).
- **[MISSION-DEMO-REPORT.md](./MISSION-DEMO-REPORT.md)**: Live 4-role multi-agent mission report (`Researcher -> Coder -> Tester -> Reviewer`).
- **[PILOT-REPORT.md](./docs/reports/PILOT-REPORT.md)**: Groq `openai/gpt-oss-120b` HumanEval pilot report (`5/5` solvable verified, `$0.0408` total).
- **[MONITORING-REPORT.md](./docs/reports/MONITORING-REPORT.md)**: Prometheus, Grafana, and self-hosted Langfuse telemetry stack report.
- **[FRONTEND-WORKSPACE-REPORT.md](./FRONTEND-WORKSPACE-REPORT.md)**: `apps/web` real-time DAG streaming, approvals, and verification proof card report.
- **[RELEASE-CHECKLIST.md](./RELEASE-CHECKLIST.md)**: Release staging manifest and CI gate checklist.

---

## Status and Roadmap

- [x] Versioned `emerald-trace-v1` trace format, SQLite WAL `SqliteTraceStore`, and automatic `RunCoordinator` trace recording.
- [x] Pure zero-I/O 7-rule Guardrail Kernel (`src/kernel/`), Zod boundary schema, and `emerald eval guardrails` CLI (`ADR-0045`).
- [x] Model gateway hardening: allowlists, fail-closed spend caps, bounded HTTP 429 retries, and opt-in `openai-compatible` worker wiring.
- [x] Deterministic offline `TraceReplayRunner`, span-level `diffTraces`, full-set `scoreTraceSet`, and read-only `apps/web` Trace Workbench.
- [x] Self-hosted Langfuse, Prometheus, and Grafana observability integration.
- [ ] **Bigger benchmarks**: Run 50+ SWE-bench/HumanEval tasks with quota-aware scheduling across hosted and local tiers.
- [ ] **Cross-run diff alignment**: Align trace diffs by span kind and execution order in addition to span ID.
- [ ] **Single latency-scope definition**: Unify trace and scorecard latency reporting onto one canonical scope.

---

## Contributing and License

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md), [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md), and [SECURITY.md](./SECURITY.md) before opening a pull request.

Licensed under the [MIT License](./LICENSE).
