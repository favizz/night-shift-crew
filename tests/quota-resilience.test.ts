import { describe, it, expect } from "vitest";
import { isQuotaError, parseResetDelayMs, quotaResetFor, FailureBreaker } from "../src/models.js";

const MIN = 60 * 1000;
const MARGIN = 60 * 1000;

describe("quota resilience", () => {
  it("isQuotaError matches the live claude_code line and old phrases", () => {
    expect(isQuotaError("error: quota exhausted; resets in 1h 39m (2026-12-19 23:50)")).toBe(true);
    expect(isQuotaError("QUOTA_EXHAUSTED")).toBe(true);
    expect(isQuotaError("RESOURCE_EXHAUSTED: limit reached")).toBe(true);
    expect(isQuotaError("You've hit your limit · resets 2am")).toBe(true);
    expect(isQuotaError("insufficient_quota")).toBe(true);
    expect(isQuotaError("tests failed")).toBe(false);
  });

  it("parseResetDelayMs parses hours and minutes plus a 60s margin", () => {
    expect(parseResetDelayMs("quota exhausted; resets in 1h 39m (2026-12-19 23:50)")).toBe(99 * MIN + MARGIN);
    expect(parseResetDelayMs("resets in 45m")).toBe(45 * MIN + MARGIN);
    expect(parseResetDelayMs("resets in 2h")).toBe(120 * MIN + MARGIN);
    expect(parseResetDelayMs("tests failed")).toBeNull();
    expect(parseResetDelayMs("resets 2am")).toBeNull();
    expect(parseResetDelayMs("resets in 2am")).toBeNull();
  });

  it("quotaResetFor uses the parsed delay for any provider, else the old behaviour", () => {
    const now = new Date("2026-12-17T10:00:00Z");
    const text = "error: quota exhausted; resets in 1h 39m (2026-12-19 23:50)";
    const expected = now.getTime() + 99 * MIN + MARGIN;
    expect(quotaResetFor("claude_code", now, text).getTime()).toBe(expected);
    expect(quotaResetFor("google", now, text).getTime()).toBe(expected);
    expect(quotaResetFor("claude_code", now, "no delay here").getTime()).toBe(now.getTime() + 60 * MIN);
    expect(quotaResetFor("google", now, "no delay here").toISOString()).toBe("2026-12-18T08:00:00.000Z");
    expect(quotaResetFor("claude_code", now).getTime()).toBe(now.getTime() + 60 * MIN);
    expect(quotaResetFor("google", now).toISOString()).toBe("2026-12-18T08:00:00.000Z");
  });

  it("FailureBreaker trips on the 3rd consecutive failure and resets", () => {
    const b = new FailureBreaker();
    expect(b.record("a", false)).toBe(false);
    expect(b.record("a", false)).toBe(false);
    expect(b.record("a", false)).toBe(true);
    // counter reset after tripping
    expect(b.record("a", false)).toBe(false);
    expect(b.record("a", false)).toBe(false);
    expect(b.record("a", false)).toBe(true);
  });

  it("FailureBreaker: a success resets the counter", () => {
    const b = new FailureBreaker();
    b.record("a", false);
    b.record("a", false);
    expect(b.record("a", true)).toBe(false);
    expect(b.record("a", false)).toBe(false);
    expect(b.record("a", false)).toBe(false);
    expect(b.record("a", false)).toBe(true);
  });

  it("FailureBreaker counts models separately and honours a custom threshold", () => {
    const b = new FailureBreaker();
    b.record("a", false);
    b.record("b", false);
    b.record("a", false);
    expect(b.record("b", false)).toBe(false);
    expect(b.record("a", false)).toBe(true);
    expect(b.record("b", false)).toBe(true);

    const b2 = new FailureBreaker(2);
    expect(b2.record("x", false)).toBe(false);
    expect(b2.record("x", false)).toBe(true);
  });
});
