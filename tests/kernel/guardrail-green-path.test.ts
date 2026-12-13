import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { evaluateTraceGuardrails } from "../../src/evidence/trace-replay-runner.js";
import {
  formatGuardrailEvaluationReportError,
  parseGuardrailEvaluationReport,
} from "../../src/evidence/guardrail-report-schema.js";

const validTrace = JSON.parse(readFileSync("tests/fixtures/trace-valid.json", "utf8"));

describe("guardrail green path", () => {
  it("accepts the valid trace with 7/7 and a stable hash", () => {
    const first = evaluateTraceGuardrails(validTrace);
    const second = evaluateTraceGuardrails(validTrace);

    expect(first.passed).toBe(true);
    expect(first.checksPassed).toBe(7);
    expect(first.checksFailed).toBe(0);
    expect(first.violations).toHaveLength(0);
    expect(first.guardrailStatus).toBe("pass");
    expect(first.guardrailReportHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.guardrailReportHash).toBe(second.guardrailReportHash);
  });

  it("validates the evaluated report at the harness boundary", () => {
    const evaluated = evaluateTraceGuardrails(validTrace);
    const report = parseGuardrailEvaluationReport(evaluated);

    expect(report.passed).toBe(true);
    expect(report.checksPassed).toBe(7);
    expect(report.checks).toHaveLength(7);
    expect(report.guardrailReportHash).toBe(evaluated.guardrailReportHash);
  });

  it("rejects tampered reports at the harness boundary", () => {
    const evaluated = evaluateTraceGuardrails(validTrace);

    expect(() => parseGuardrailEvaluationReport({ ...evaluated, checksPassed: 999 })).toThrow();
    expect(() =>
      parseGuardrailEvaluationReport({ ...evaluated, checks: evaluated.checks.slice(0, 6) })
    ).toThrow();
  });

  it("formats harness schema errors without throwing", () => {
    const evaluated = evaluateTraceGuardrails(validTrace);
    const error = (() => {
      try {
        parseGuardrailEvaluationReport({ ...evaluated, passed: "yes" });
      } catch (err) {
        return err;
      }
      return new Error("expected parse to reject a non-boolean passed field");
    })();
    const message = formatGuardrailEvaluationReportError(error);

    expect(message).toContain("passed");
    expect(message).toContain("Expected boolean");
  });
});