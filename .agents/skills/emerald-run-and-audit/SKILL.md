---
name: emerald-run-and-audit
description: Repeatable workflow for running preflight checks, executing governed Emerald Agent Fabric workers across fixture, local Ollama, or spend-capped OpenAI-compatible providers, and auditing durable runs, telemetry, and guardrail traces.
---

# Emerald Run & Audit Skill

Use this workflow whenever verifying, executing, or auditing **Emerald Agent Fabric** runs from this repository.

> **Never fabricate results or bypass fail-closed gates.** Confirm `npm run build` is current before invoking `node bin/emerald.js ...`.

---

## 1. Preflight Verification Gates

Run these read-only / offline checks before starting a live worker or after any code change:

```bash
npm run build
npm run typecheck
npm run typecheck:tests
npm run guardrail:check
npm run test:smoke
```

If `tests/frontend/browser-validation.test.ts` times out under parallel `test:smoke` load on Windows, verify it isolated:

```bash
npx vitest run tests/frontend/browser-validation.test.ts --no-file-parallelism
```

Inspect model readiness and capability certification status:

```bash
node bin/emerald.js benchmark doctor
node bin/emerald.js eval inspect-evidence
node bin/emerald.js eval report
```

---

## 2. Choose an Execution Provider Mode

### Mode A — Offline Deterministic Fixture (`fixture`, ₹0, zero network)

Run clean-room dual-gate fixtures:

```bash
node bin/emerald.js eval run-fixtures
```

Or run a full durable `router` + `worker` cycle offline:

```bash
node bin/emerald.js router submit --db <dbPath> --key <idempotencyKey> --task "<task>" --repo <repoDir> --verification-spec '<jsonSpec>'
node bin/emerald.js router host --db <dbPath> --once
node bin/emerald.js worker --db <dbPath> --once --model-provider fixture --workspace-root <workspaceRoot> --artifact-root <artifactRoot>
```

*(For unverified exploratory runs without `--verification-spec`, pass `--allow-unverified-completion` to `worker`; otherwise completion fails closed with `COMPLETION_UNVERIFIABLE`.)*

### Mode B — Local Open-Weight Ollama (`ollama`, ₹0)

Requires a running local Ollama server (`http://127.0.0.1:11434`) and a model whose name and SHA-256 digest are verified in `APPROVED_OPEN_WEIGHT_MODELS` (`src/domain/model-routing.ts`, e.g., `qwen2.5-coder:1.5b`). `WorkerHost` fails closed if the model is unregistered, absent from `/api/tags`, or has a digest mismatch.

```bash
node bin/emerald.js worker --db <dbPath> --once --model-provider ollama --model qwen2.5-coder:1.5b --ollama-base-url http://127.0.0.1:11434 --model-timeout-ms 180000 --lease-ttl-ms 600000 --physical-provider none --workspace-root <workspaceRoot> --artifact-root <artifactRoot>
```

For the live acceptance Vitest suite:

```bash
EMERALD_LIVE_OLLAMA=true npx vitest run tests/e2e/live-local-model-acceptance.test.ts --no-file-parallelism
```

### Mode C — Opt-In OpenAI-Compatible Endpoint (`openai-compatible`, Groq / OpenRouter / vLLM)

`WorkerHost` fails closed unless **all** of the following are explicitly supplied:
- Model ID: `--model <id>` or `EMERALD_MODEL_NAME`
- Endpoint base URL: `--model-base-url <url>` or `EMERALD_MODEL_BASE_URL` / `OPENAI_BASE_URL`
- API key: `EMERALD_API_KEY` or `OPENAI_API_KEY` (never pass secrets in logs or CLI args)
- Positive spend cap: `--spend-cap-usd <n>` or `EMERALD_SPEND_CAP_USD` (`> 0`)
- Optional allowlist / provider label: `EMERALD_ALLOWED_MODELS`, `EMERALD_MODEL_PROVIDER`

```bash
node bin/emerald.js worker --db <dbPath> --once --model-provider openai-compatible --model <modelId> --model-base-url <baseUrl> --spend-cap-usd <capUsd> --physical-provider none --workspace-root <workspaceRoot> --artifact-root <artifactRoot>
```

---

## 3. Post-Run Durable Audit

After every run, inspect persisted SQLite state, events, inference telemetry, and exported artifacts:

```bash
node bin/emerald.js run inspect --db <dbPath> --run-id <runId> --artifact-root <artifactRoot> --json
node bin/emerald.js run events --db <dbPath> --run-id <runId> --json
node bin/emerald.js run inference-telemetry --db <dbPath> --run-id <runId> --json
node bin/emerald.js task tree --db <dbPath> --task-id <taskId> --json
node bin/emerald.js artifact show --artifact-root <artifactRoot> --run-id <runId> --patch
```

For trace guardrail and reliability evaluation:

```bash
node bin/emerald.js eval guardrails <trace.json> --json
node bin/emerald.js benchmark reliability-report --db <dbPath> --json
```
