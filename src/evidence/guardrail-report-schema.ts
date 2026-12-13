/**
 * Harness-boundary schema for a guardrail evaluation result.
 *
 * The kernel computes a deterministic 7-rule report; the evidence layer shapes
 * it into a result; the harness (CLI/CI) validates that result before trusting
 * it. A result that does not match this contract is rejected, not coerced.
 *
 * This is deliberately separate from the kernel: the kernel must stay pure and
 * must not know how the harness consumes its report.
 */

import { z } from "zod";
import {
  TraceApprovalEventSchema,
  TraceSpanSchema,
  TraceVerificationVerdictSchema,
} from "../domain/trace.js";
import {
  GuardrailCheckOutcomeSchema,
  GuardrailViolationSchema,
  TraceReplayApprovalSummarySchema,
} from "../domain/trace-replay.js";

export const GuardrailEvaluationResultSchema = z
  .object({
    traceId: z.string().min(1),
    runId: z.string().min(1),
    missionId: z.string().min(1),
    formatVersion: z.string().min(1),
    traceStatus: z.string().min(1),
    spans: z.array(TraceSpanSchema),
    approvalEvents: z.array(TraceApprovalEventSchema),
    verificationVerdicts: z.array(TraceVerificationVerdictSchema),
    defaultModelName: z.string(),
    approvalSummary: TraceReplayApprovalSummarySchema,
    redactionObservations: z.array(z.string().min(1)),
    checks: z.array(GuardrailCheckOutcomeSchema).length(7),
    checksPassed: z.number().int().min(0).max(7),
    checksFailed: z.number().int().min(0).max(7),
    passed: z.boolean(),
    violations: z.array(GuardrailViolationSchema),
    guardrailStatus: z.enum(["pass", "fail", "error"]).optional(),
    guardrailErrors: z.array(z.string()).optional(),
    guardrailReportHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export type GuardrailEvaluationReport = z.infer<typeof GuardrailEvaluationResultSchema>;

/**
 * Parse a guardrail evaluation result at the harness boundary.
 *
 * Use this instead of trusting the object returned by the runner directly:
 * a malformed result is an operational error, not a pass.
 */
export function parseGuardrailEvaluationReport(input: unknown): GuardrailEvaluationReport {
  return GuardrailEvaluationResultSchema.parse(input);
}

/**
 * Human-readable Zod error text for the harness. Kept out of the kernel so the
 * kernel does not depend on CLI/console concerns.
 */
export function formatGuardrailEvaluationReportError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}