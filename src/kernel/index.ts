/**
 * Emerald Agent Fabric — Kernel public exports.
 *
 * The kernel is the stable internal contract for the core. Applications and
 * adapters depend on these types/functions, not on each other's internals.
 */

export {
  runGuardrailPipeline,
  computeGuardrailReportHash,
} from "./guardrail-pipeline.js";

export type {
  GuardrailStatus,
  GuardrailRule,
  GuardrailRuleEvaluation,
  GuardrailRuleInput,
  GuardrailRuleResult,
  GuardrailRunMeta,
  GuardrailReport,
} from "./guardrail-pipeline.js";