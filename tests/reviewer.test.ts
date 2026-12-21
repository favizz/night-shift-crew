import { describe, it, expect, vi } from "vitest";
import { REVIEW_INSTRUCTION, buildReviewPrompt, reviewChange } from "../src/reviewer.js";

const request = { task: "Fix the smell", claimedSolution: "Done", diff: "@@ -1 +1 @@\n-a\n+b" };

describe("reviewer", () => {
  const review = async (ask: (prompt: string) => Promise<string | null>) => {
    const logger = { infoLegacy: vi.fn(), warnLegacy: vi.fn() } as any;
    const result = await reviewChange({ prNumber: 7, request, ask, logger });
    return { result, logger };
  };

  it("builds Omega's adversarial prompt with the diff and the behaviour instruction", () => {
    const prompt = buildReviewPrompt(request);
    expect(prompt).toContain("ADVERSARIAL VERIFIER");
    expect(prompt).toContain("Fix the smell");
    expect(prompt).toContain("WORKSPACE DIFF:\n@@ -1 +1 @@\n-a\n+b");
    expect(prompt.endsWith(REVIEW_INSTRUCTION)).toBe(true);
  });

  it("reports a correct verdict", async () => {
    const { result, logger } = await review(async () => "VERDICT: CORRECT");
    expect(result).toEqual({ verdict: "likely_correct" });
    expect(logger.infoLegacy).toHaveBeenCalledWith("review_verdict: PR #7 likely_correct -");
  });

  it("reports the flaw of a wrong verdict", async () => {
    const { result, logger } = await review(async () => "VERDICT: WRONG\nFLAW: the timing changes");
    expect(result).toEqual({ verdict: "likely_wrong", refutation: "the timing changes" });
    expect(logger.infoLegacy).toHaveBeenCalledWith("review_verdict: PR #7 likely_wrong the timing changes");
  });

  it.each<[string, (prompt: string) => Promise<string | null>]>([
    ["no session", async () => null],
    ["a thrown error", async () => { throw new Error("All models are out of quota"); }],
  ])("says the reviewer could not run on %s", async (_name, ask) => {
    const { result } = await review(ask);
    expect(result).toEqual({ verdict: "uncertain", couldNotRun: true });
  });

  it.each<[string, (prompt: string) => Promise<string | null>]>([
    ["an empty reply", async () => "  "],
    ["an unclear reply", async () => "Looks fine to me."],
    ["a replayed prompt", async (prompt) => prompt],
  ])("is uncertain on %s", async (_name, ask) => {
    const { result } = await review(ask);
    expect(result.verdict).toBe("uncertain");
    expect(result.couldNotRun).toBeUndefined();
  });
});
