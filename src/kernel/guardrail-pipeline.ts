/**
 * Emerald Agent Fabric — Kernel Guardrail Pipeline
 *
 * The pipeline is the single execution engine for every guardrail rule. It is
 * pure, deterministic, and fail-closed:
 *
 * 1. Rules run in the canonical order supplied by the domain (never object key order).
 * 2. A rule that throws is an ERROR, not a pass. Errors are blocking.
 * 3. A missing rule is an ERROR and fails closed. A pipeline that cannot run a
 *    required guardrail must never produce a passing report.
 * 4. Duplicate rule definitions are a configuration error; the pipeline refuses
 *    to evaluate and reports an error rather than producing an ambiguous result.
 * 5. All violations are collected, not stopped at the first failure, so the
 *    operator sees the full impact of one run.
 * 6. The report is hash-sealed with canonical JSON, so diffing and CI gating
 *    can compare reports without ambiguity.
 *
 * This module has no I/O, no SQLite, no model calls, and no application imports.
 * It is the harness/eval boundary: a scorecard or CI gate can depend on this
 * contract without knowing whether the trace came from a live run or a fixture.
 */

import { canonicalJsonStringify, sha256Hex } from "../domain/canonical-hash.js";
import type { GuardrailViolation, TraceGuardrailRuleName } from "../domain/trace-replay.js";

export type GuardrailStatus = "pass" | "fail" | "error";

export interface GuardrailRuleEvaluation {
  readonly rule: TraceGuardrailRuleName;
  readonly status: GuardrailStatus;
  readonly violationCount: number;
  readonly observations: readonly string[];
  readonly error?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface GuardrailReport {
  readonly traceId: string;
  readonly runId: string;
  readonly missionId: string;
  readonly formatVersion: string;
  readonly traceStatus: string;
  readonly status: GuardrailStatus;
  readonly passed: boolean;
  readonly checks: readonly GuardrailRuleEvaluation[];
  readonly violations: readonly GuardrailViolation[];
  readonly errors: readonly string[];
  readonly missingRules: readonly TraceGuardrailRuleName[];
  readonly checksPassed: number;
  readonly checksFailed: number;
  readonly reportHash: string;
}

export interface GuardrailRunMeta {
  readonly traceId: string;
  readonly runId: string;
  readonly missionId: string;
  readonly formatVersion: string;
  readonly traceStatus: string;
}

export interface GuardrailRuleInput {
  readonly rawInput: unknown;
  readonly allowedCapabilities?: readonly string[];
}

export interface GuardrailRuleResult {
  readonly violations: readonly GuardrailViolation[];
  readonly observations?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface GuardrailRule<TInput> {
  readonly rule: TraceGuardrailRuleName;
  readonly description: string;
  readonly critical: boolean;
  readonly evaluate: (input: TInput) => GuardrailRuleResult;
}

export function computeGuardrailReportHash(
  body: Omit<GuardrailReport, "reportHash">
): string {
  return sha256Hex(canonicalJsonStringify(body));
}

function buildReport(
  meta: GuardrailRunMeta,
  status: GuardrailStatus,
  checks: readonly GuardrailRuleEvaluation[],
  violations: readonly GuardrailViolation[],
  errors: readonly string[],
  missingRules: readonly TraceGuardrailRuleName[]
): GuardrailReport {
  const checksPassed = checks.filter((check) => check.status === "pass").length;
  const checksFailed = checks.length - checksPassed;
  const body: Omit<GuardrailReport, "reportHash"> = {
    ...meta,
    status,
    passed: status === "pass",
    checks,
    violations,
    errors,
    missingRules,
    checksPassed,
    checksFailed,
  };
  return { ...body, reportHash: computeGuardrailReportHash(body) };
}

function configErrorReport(
  meta: GuardrailRunMeta,
  canonicalRules: readonly TraceGuardrailRuleName[],
  violations: readonly GuardrailViolation[],
  errors: readonly string[],
  missingRules: readonly TraceGuardrailRuleName[] = []
): GuardrailReport {
  const checks: GuardrailRuleEvaluation[] = canonicalRules.map((rule) => ({
    rule,
    status: "error",
    violationCount: 0,
    observations: [],
    error: "invalid_pipeline",
  }));
  return buildReport(meta, "error", checks, violations, errors, missingRules);
}

/**
 * Runs every canonical guardrail rule exactly once, in canonical order, and
 * returns a hash-sealed fail-closed report.
 */
export function runGuardrailPipeline<TInput>(options: {
  readonly rules: readonly GuardrailRule<TInput>[];
  readonly input: TInput;
  readonly meta: GuardrailRunMeta;
  readonly canonicalRules: readonly TraceGuardrailRuleName[];
}): GuardrailReport {
  const { rules, input, meta, canonicalRules } = options;

  const byRule = new Map<TraceGuardrailRuleName, GuardrailRule<TInput>>();
  const duplicates: TraceGuardrailRuleName[] = [];
  for (const rule of rules) {
    if (byRule.has(rule.rule)) {
      duplicates.push(rule.rule);
    } else {
      byRule.set(rule.rule, rule);
    }
  }

  if (duplicates.length > 0) {
    const uniqueDuplicates = Array.from(new Set(duplicates));
    const violations: GuardrailViolation[] = uniqueDuplicates.map((ruleName) => ({
      spanId: "guardrail",
      rule: ruleName,
      message: `Duplicate guardrail rule definition '${ruleName}'; failing closed.`,
    }));
    return configErrorReport(
      meta,
      canonicalRules,
      violations,
      uniqueDuplicates.map(
        (ruleName) => `Duplicate guardrail rule definition '${ruleName}'; pipeline refused to evaluate.`
      )
    );
  }

  const checks: GuardrailRuleEvaluation[] = [];
  const violations: GuardrailViolation[] = [];
  const errors: string[] = [];
  const missingRules: TraceGuardrailRuleName[] = [];

  for (const ruleName of canonicalRules) {
    const rule = byRule.get(ruleName);
    if (rule === undefined) {
      missingRules.push(ruleName);
      const message = `Guardrail rule '${ruleName}' is not registered; failing closed.`;
      errors.push(message);
      violations.push({ spanId: "guardrail", rule: ruleName, message });
      checks.push({
        rule: ruleName,
        status: "error",
        violationCount: 1,
        observations: [],
        error: "missing_rule",
      });
      continue;
    }

    try {
      const result = rule.evaluate(input);
      const ruleViolations = result.violations ?? [];
      const observations = result.observations ?? [];

      if (ruleViolations.length > 0) {
        violations.push(...ruleViolations);
        checks.push({
          rule: ruleName,
          status: "fail",
          violationCount: ruleViolations.length,
          observations,
          metadata: result.metadata,
        });
      } else {
        checks.push({
          rule: ruleName,
          status: "pass",
          violationCount: 0,
          observations,
          metadata: result.metadata,
        });
      }
    } catch (err) {
      const message =
        `Guardrail '${ruleName}' failed to execute: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(message);
      violations.push({ spanId: "guardrail", rule: ruleName, message });
      checks.push({
        rule: ruleName,
        status: "error",
        violationCount: 1,
        observations: [],
        error: "execution_error",
      });
    }
  }

  const status: GuardrailStatus = checks.some((check) => check.status === "fail")
    ? "fail"
    : checks.some((check) => check.status === "error")
      ? "error"
      : "pass";

  return buildReport(meta, status, checks, violations, errors, missingRules);
}