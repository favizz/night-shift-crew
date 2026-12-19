import { describe, it, expect } from "vitest";
import { acceptFix, type FixCandidate, type AcceptanceDeps } from "../src/acceptance.js";

describe("acceptFix", () => {
  it("1. accepts a small, real diff when tests pass", async () => {
    const candidate: FixCandidate = {
      linesChanged: 2,
      filesChanged: 1,
      unifiedDiff: "-  if (typeof data === null) {\n+  if (data === null) {\n",
    };
    const deps: AcceptanceDeps = {
      maxDiffLines: 20,
      runTests: async () => ({ ok: true }),
    };

    const verdict = await acceptFix(candidate, deps);
    expect(verdict.accepted).toBe(true);
    expect(verdict.violations).toEqual([]);
    expect(verdict.feedback).toBe("");
  });

  it("2. rejects when changes exceed size limits", async () => {
    const candidate: FixCandidate = {
      linesChanged: 754,
      filesChanged: 3,
      unifiedDiff: "+  // bulk changes\n",
    };
    const deps: AcceptanceDeps = {
      maxDiffLines: 20,
      runTests: async () => ({ ok: true }),
    };

    const verdict = await acceptFix(candidate, deps);
    expect(verdict.accepted).toBe(false);
    expect(verdict.violations.some((v: string) => v.includes("small change"))).toBe(true);
    expect(verdict.feedback).toBeTruthy();
  });

  it("3. rejects when diff is a no-op (only comments, braces, etc.)", async () => {
    const candidate: FixCandidate = {
      linesChanged: 1,
      filesChanged: 1,
      unifiedDiff: "+  // TODO\n",
    };
    const deps: AcceptanceDeps = {
      maxDiffLines: 20,
      runTests: async () => ({ ok: true }),
    };

    const verdict = await acceptFix(candidate, deps);
    expect(verdict.accepted).toBe(false);
    expect(verdict.violations.some((v: string) => v.includes("real change"))).toBe(true);
  });

  it("4. rejects when tests fail and includes details in violations and feedback", async () => {
    const candidate: FixCandidate = {
      linesChanged: 2,
      filesChanged: 1,
      unifiedDiff: "-  old code\n+  new code\n",
    };
    const deps: AcceptanceDeps = {
      maxDiffLines: 20,
      runTests: async () => ({ ok: false, detail: "2 failed" }),
    };

    const verdict = await acceptFix(candidate, deps);
    expect(verdict.accepted).toBe(false);
    expect(
      verdict.violations.some((v: string) => v.includes("tests pass") && v.includes("2 failed"))
    ).toBe(true);
    expect(verdict.feedback).toContain("2 failed");
  });
});
