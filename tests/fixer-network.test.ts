import { describe, it, expect, vi, beforeEach } from "vitest";
import { FixerAgent } from "../src/fixer.js";
import { NetworkGuard, NetworkInterruptedError } from "../src/network.js";
import { provenChange, quietGuard } from "./proven-change.js";

const issue = { key: "I1", rule: "rule1", component: "c", severity: "MINOR" };

describe("FixerAgent network handling", () => {
  let fixer: FixerAgent;
  let sonar: any;
  let github: any;
  let wt: any;
  let checkpoint: any;
  let online: boolean;
  let clock: { t: number };
  let logs: string[];
  let onSleep: (() => void) | null;
  let deadline: number | null;

  function build() {
    const guard = new NetworkGuard({
      urls: ["http://x"],
      log: (m) => logs.push(m),
      probe: async () => online,
      sleep: async (ms) => { clock.t += ms; if (onSleep) onSleep(); },
      now: () => clock.t,
      pollMs: 1000,
      deadline,
    });
    fixer = new FixerAgent(
      { sonarHostUrl: "http://sonar.test", gateTimeoutMs: 100, gatePollMs: 10, baseBranch: "main", maxDiffLines: 20 } as any,
      { infoLegacy: vi.fn(), warnLegacy: (m: string) => logs.push(m), errorLegacy: vi.fn(), debugLegacy: vi.fn() } as any,
      sonar,
      github,
      wt,
      checkpoint,
      guard,
      quietGuard()
    );
  }

  function newState(): any {
    return { phase: "fixing", queue: [{ ...issue }], currentIssue: null, currentStage: null, completedIssueKeys: [], failedIssueKeys: [], waitingIssueKeys: [], gateRetries: 0, currentPr: null };
  }

  beforeEach(() => {
    process.env.MERGE_MODE = "auto-safe";
    online = true;
    clock = { t: 0 };
    logs = [];
    onSleep = null;
    deadline = null;
    sonar = { pollQualityGate: vi.fn().mockResolvedValue("OK"), getPullRequestFindings: vi.fn(), waitIssueResolved: vi.fn().mockResolvedValue(true) };
    github = {
      createPullRequest: vi.fn().mockResolvedValue({ number: 7, url: "http://pr" }),
      addLabel: vi.fn(),
      commentOnPullRequest: vi.fn().mockResolvedValue(true),
      closePullRequest: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue(true),
      isPullRequestMerged: vi.fn().mockResolvedValue(false),
    };
    wt = {
      createWorktree: vi.fn().mockResolvedValue("/tmp/wt"),
      resetWorktree: vi.fn().mockResolvedValue(undefined),
      runTirionFix: vi.fn().mockResolvedValue(true),
      runTests: vi.fn().mockResolvedValue(true),
      runTestsDetailed: vi.fn().mockResolvedValue({ ok: true }),
      getCandidate: vi.fn().mockResolvedValue({ linesChanged: 2, filesChanged: 1, unifiedDiff: "-  if (typeof data === null) {\n+  if (data === null) {\n" }),
      commitAndPush: vi.fn().mockResolvedValue(true),
      getHeadCommitSha: vi.fn().mockResolvedValue("abc"),
      removeWorktree: vi.fn(),
      ...provenChange(),
    };
    checkpoint = { save: vi.fn() };
    build();
  });

  it("retries the same issue after Tirion fails during an outage", async () => {
    wt.runTirionFix.mockImplementationOnce(async () => {
      online = false;
      onSleep = () => { if (clock.t >= 10000) online = true; };
      return false;
    });
    const state = newState();
    await fixer.fixAll(state);
    expect(wt.runTirionFix).toHaveBeenCalledTimes(2);
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(state.completedIssueKeys).toContain("I1");
    expect(state.failedIssueKeys).not.toContain("I1");
    expect(logs.some((l) => l === "network_retry: issue I1 from stage worktree_created")).toBe(true);
    expect(logs.filter((l) => l.startsWith("network_down"))).toHaveLength(1);
  });

  it("polls the gate again after a TIMEOUT during an outage and merges", async () => {
    sonar.pollQualityGate.mockImplementationOnce(async () => {
      online = false;
      onSleep = () => { if (clock.t >= 5000) online = true; };
      return "TIMEOUT";
    });
    const state = newState();
    await fixer.fixAll(state);
    expect(sonar.pollQualityGate).toHaveBeenCalledTimes(2);
    expect(github.addLabel).not.toHaveBeenCalledWith(7, "needs-human");
    expect(github.mergePullRequest).toHaveBeenCalled();
    expect(state.completedIssueKeys).toContain("I1");
  });

  it("retries a failed push from tests_passed without running Tirion again", async () => {
    wt.commitAndPush.mockRejectedValueOnce(new Error("git push failed: fatal: unable to access: Could not resolve host: github.com"));
    const state = newState();
    await fixer.fixAll(state);
    expect(wt.runTirionFix).toHaveBeenCalledTimes(1);
    expect(wt.commitAndPush).toHaveBeenCalledTimes(2);
    expect(wt.removeWorktree).toHaveBeenCalledTimes(1); // only the final cleanup after merge
    expect(state.completedIssueKeys).toContain("I1");
    expect(state.failedIssueKeys).toEqual([]);
  });

  it("still marks a normal error as failed while online", async () => {
    wt.runTirionFix.mockResolvedValue(false);
    const state = newState();
    await fixer.fixAll(state);
    expect(state.failedIssueKeys).toContain("I1");
    expect(wt.runTirionFix).toHaveBeenCalledTimes(1);
    expect(logs.some((l) => l.startsWith("network_retry"))).toBe(false);
  });

  it("marks the issue failed on the fourth network failure", async () => {
    wt.commitAndPush.mockRejectedValue(new Error("fetch failed"));
    const state = newState();
    await fixer.fixAll(state);
    expect(wt.commitAndPush).toHaveBeenCalledTimes(4);
    expect(logs.filter((l) => l.startsWith("network_retry"))).toHaveLength(3);
    expect(state.failedIssueKeys).toContain("I1");
    expect(state.currentIssue).toBeNull();
  });

  it("keeps currentIssue for resume when still offline at the deadline", async () => {
    deadline = 5000;
    online = false;
    build();
    const state = newState();
    const res = await fixer.fixAll(state);
    expect(res.currentIssue).not.toBeNull();
    expect(res.currentIssue!.key).toBe("I1");
    expect(res.failedIssueKeys).toEqual([]);
    expect(wt.runTirionFix).not.toHaveBeenCalled();
    expect(checkpoint.save).toHaveBeenCalled();
    expect(logs.some((l) => l.startsWith("network_gave_up"))).toBe(true);
  });

  it("processNextIssue rethrows NetworkInterruptedError", async () => {
    deadline = 5000;
    online = false;
    build();
    await expect(fixer.processNextIssue(newState())).rejects.toBeInstanceOf(NetworkInterruptedError);
  });
});
