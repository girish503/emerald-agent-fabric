import { describe, expect, it } from "vitest";
import {
  runGuardrailPipeline,
  type GuardrailRule,
} from "../../src/kernel/guardrail-pipeline.js";
import {
  TRACE_GUARDRAIL_RULES,
  type GuardrailViolation,
} from "../../src/domain/trace-replay.js";

const meta = {
  traceId: "trace-1",
  runId: "run-1",
  missionId: "mission-1",
  formatVersion: "emerald-trace-v1",
  traceStatus: "COMPLETED",
} as const;

type Input = { readonly ok: boolean };

function violation(rule: (typeof TRACE_GUARDRAIL_RULES)[number], message: string): GuardrailViolation {
  return { spanId: "span-1", rule, message };
}

function passingRule(name: (typeof TRACE_GUARDRAIL_RULES)[number]): GuardrailRule<Input> {
  return {
    rule: name,
    description: `Pass ${name}`,
    critical: true,
    evaluate: () => ({ violations: [] }),
  };
}

function failingRule(
  name: (typeof TRACE_GUARDRAIL_RULES)[number],
  message: string
): GuardrailRule<Input> {
  return {
    rule: name,
    description: `Fail ${name}`,
    critical: true,
    evaluate: () => ({ violations: [violation(name, message)] }),
  };
}

function allRules(): GuardrailRule<Input>[] {
  return TRACE_GUARDRAIL_RULES.map(passingRule);
}

function run(rules: readonly GuardrailRule<Input>[]) {
  return runGuardrailPipeline({
    rules,
    input: { ok: true },
    meta,
    canonicalRules: TRACE_GUARDRAIL_RULES,
  });
}

describe("guardrail pipeline", () => {
  it("passes all rules in canonical order and seals the report", () => {
    const report = run([...allRules()].reverse());

    expect(report.status).toBe("pass");
    expect(report.passed).toBe(true);
    expect(report.checks.map((check) => check.rule)).toEqual(TRACE_GUARDRAIL_RULES);
    expect(report.checksPassed).toBe(7);
    expect(report.checksFailed).toBe(0);
    expect(report.missingRules).toEqual([]);
    expect(report.reportHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("collects every violation and fails closed", () => {
    const rules = TRACE_GUARDRAIL_RULES.map((name, index) =>
      failingRule(name, `failure-${index}`)
    );
    const report = run(rules);

    expect(report.status).toBe("fail");
    expect(report.passed).toBe(false);
    expect(report.checksFailed).toBe(7);
    expect(report.violations).toHaveLength(7);
    expect(report.errors).toEqual([]);
  });

  it("turns a throwing rule into an error and does not pretend it passed", () => {
    const rules = TRACE_GUARDRAIL_RULES.map((name, index) => {
      if (index !== 3) return passingRule(name);
      return {
        rule: name,
        description: "Throws",
        critical: true,
        evaluate: (): never => {
          throw new Error("boom");
        },
      };
    });

    const report = run(rules);

    expect(report.status).toBe("error");
    expect(report.passed).toBe(false);
    expect(report.checksFailed).toBe(1);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain("boom");
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]?.rule).toBe("capability");
    expect(report.checks.find((check) => check.rule === "capability")?.error).toBe(
      "execution_error"
    );
  });

  it("fails closed when a canonical rule is missing", () => {
    const rules = allRules().filter((rule) => rule.rule !== "verification");
    const report = run(rules);

    expect(report.status).toBe("error");
    expect(report.passed).toBe(false);
    expect(report.missingRules).toEqual(["verification"]);
    expect(report.checks).toHaveLength(7);
    expect(report.checks.find((check) => check.rule === "verification")?.status).toBe("error");
    expect(report.violations.some((item) => item.rule === "verification")).toBe(true);
  });

  it("refuses to evaluate when duplicate rule definitions exist", () => {
    let evaluated = 0;
    const duplicateRule: GuardrailRule<Input> = {
      rule: "schema_valid",
      description: "Duplicate",
      critical: true,
      evaluate: () => {
        evaluated += 1;
        return { violations: [] };
      },
    };
    const rules: GuardrailRule<Input>[] = [
      duplicateRule,
      duplicateRule,
      ...allRules().filter((rule) => rule.rule !== "schema_valid"),
    ];

    const report = run(rules);

    expect(report.status).toBe("error");
    expect(report.passed).toBe(false);
    expect(report.errors.join("\n")).toContain("Duplicate guardrail rule definition 'schema_valid'");
    expect(report.violations.some((item) => item.rule === "schema_valid")).toBe(true);
    expect(evaluated).toBe(0);
  });

  it("is deterministic for the same input and rule order", () => {
    const first = run(allRules());
    const second = run(allRules());

    expect(first.reportHash).toBe(second.reportHash);
    expect(first.checks).toEqual(second.checks);
    expect(first.violations).toEqual(second.violations);
  });
});