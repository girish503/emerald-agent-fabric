# ADR-0045 — Guardrail Kernel Pipeline

**Status:** Accepted
**Date:** 2026-12-08
**Deciders:** Emerald core team
**Related:** `src/kernel/guardrail-pipeline.ts`, `src/evidence/trace-replay-runner.ts`, `tests/kernel/`

## Context

Trace replay, trace diffing, and the scorecard each evaluate the same seven governance
guardrails. Before this change, the evidence runner assembled the seven rule results with a
hard-coded `Map` and then rebuilt the check list from the canonical rule array. That worked,
but it made the engine harder to reason about:

- A rule that threw would propagate an exception instead of producing a blocking report.
- A missing rule would silently produce fewer than seven checks (or be filled with an empty
  list), depending on the caller.
- Duplicate rule definitions were not detected.
- The pass/fail contract was a boolean; there was no distinction between “failed” and
  “could not execute”.
- Diff, scorecard, and replay each had to trust that the caller had wired the rules correctly.

For a governed runtime, those are not stylistic issues. A guardrail that cannot execute is
not a guardrail that passed. The harness and eval side needs one deterministic engine, and
the design side needs a per-rule status that can be shown honestly.

## Decision

Introduce a pure kernel guardrail pipeline and use it as the only execution path for the
seven replay guardrails.

1. **Canonical order is authoritative.** The pipeline always iterates
   `TRACE_GUARDRAIL_RULES`; the rule array order is irrelevant.
2. **Fail closed on errors.** A rule that throws becomes `status: "error"`, adds a
   violation, and makes the report non-passing. An error is never treated as a pass.
3. **Fail closed on missing rules.** A canonical rule with no implementation is an error,
   is listed in `missingRules`, and blocks the report.
4. **Refuse ambiguous configuration.** Duplicate rule definitions are a pipeline
   configuration error. The pipeline does not evaluate and returns an error report.
5. **Collect all violations.** The pipeline does not stop at the first failure, so the
   operator and the diff/scorecard see the full impact of the run.
6. **Keep the kernel pure.** No I/O, no SQLite, no model calls, no application imports.
   The pipeline takes a rule set, an input, metadata, and the canonical rule list; it
   returns a hash-sealed report.
7. **Hash-seal the report.** The report hash uses canonical JSON over the complete body
   (status, checks, violations, errors, missing rules, counts). Diffs and CI gates can
   compare reports without ambiguity.
8. **Make the status visible.** Each check carries `pass | fail | error`, a violation
   count, observations, and optional metadata. The UI must show `error` separately from
   `fail` and must never render a skipped rule as a pass.

The seven rules remain the domain implementations; the kernel provides the execution
contract:

| Rule | Question it answers | Failure mode |
|---|---|---|
| `schema_valid` | Is this a valid `emerald-trace-v1` trace? | Unknown format or schema violation |
| `provenance` | Is tool provenance explicit, and does privileged work follow untrusted content? | Missing provenance or poisoned downstream action |
| `redaction` | Does any span or metadata field contain unredacted secret-shaped material? | Secret leakage into a trace |
| `capability` | Is every tool span inside the task allowlist? | Unauthorized tool use |
| `approval` | Did any execution span occur while approval was pending, rejected, expired, or undecided? | Unapproved privileged action |
| `verification` | Did a completed trace end with a verified verdict and no unresolved failing check? | False completion |
| `llm_telemetry` | Does every LLM span carry non-negative latency and cost? | Incomplete spend/latency evidence |

## Consequences

**Positive**

- One engine for replay, diff, and scorecard. The three consumers now share the same
  status semantics and the same fail-closed behavior.
- A broken rule is a hard failure with an error entry, not a silent pass or a crash.
- Missing and duplicate rule configurations are caught before they can produce a false
  green report.
- The kernel is unit-tested independently: pass, multi-violation, throw, missing rule,
  duplicate rule, determinism, and canonical order.
- The existing evidence tests continue to pass, and the new wiring test proves the seven
  rules are actually executed through the pipeline.

**Negative / costs**

- One more indirection between the evaluator and the report.
- The kernel must be kept free of application imports; that is a lint/review constraint.
- The report hash now includes rule metadata; any future metadata change is a report
  format change and should be versioned.

**Follow-up**

- Add a Zod schema at the harness boundary so an outside process can validate a
  `GuardrailReport` before trusting it.
- Expose a CI-friendly command (`emerald eval guardrails <trace.json>`) that exits
  non-zero on any `fail` or `error` and prints the per-rule table.
- Add property tests for the rule contract: every rule must be total, deterministic, and
  must return at least one violation for every failing input.
- Add the kernel tests to the fast smoke suite (already done via `test:smoke`).

## Verification

- New: 13 kernel/wiring tests covering pass, multi-violation, throw, missing rule,
  duplicate rule, determinism, canonical order, and invalid input.
- Existing: trace replay (10) and diff/scorecard (7) tests pass unchanged.
- Full slice run: 30/30 tests pass.
- `npm run build` compiles the new kernel entry.
- `npm run typecheck` still has the repository’s known baseline errors; the new files
  add none. The baseline gate remains a known issue and is tracked separately.