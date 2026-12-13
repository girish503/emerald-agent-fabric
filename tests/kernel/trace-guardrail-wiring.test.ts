import { describe, expect, it } from "vitest";
import { evaluateTraceGuardrails } from "../../src/evidence/trace-replay-runner.js";
import { TRACE_GUARDRAIL_RULES } from "../../src/domain/trace-replay.js";

describe("trace guardrail wiring", () => {
  it("runs every canonical rule through the kernel pipeline", () => {
    const result = evaluateTraceGuardrails({});

    expect(result.checks).toHaveLength(TRACE_GUARDRAIL_RULES.length);
    expect(result.checks.map((check) => check.rule)).toEqual(TRACE_GUARDRAIL_RULES);
    expect(result.checksPassed + result.checksFailed).toBe(TRACE_GUARDRAIL_RULES.length);
    expect(result.passed).toBe(false);
    expect(result.guardrailStatus).toBe("fail");
    expect(result.guardrailErrors).toEqual([]);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it.each([null, undefined, 42, "not-a-trace", [], { spans: "not-an-array" }])(
    "does not throw on invalid input %p",
    (input) => {
      const result = evaluateTraceGuardrails(input);

      expect(result.checks).toHaveLength(TRACE_GUARDRAIL_RULES.length);
      expect(result.passed).toBe(false);
      expect(result.guardrailStatus).toBe("fail");
    }
  );
});