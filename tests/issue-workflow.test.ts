import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { IssueStages, runIssueWorkflow } from "../src/issue-workflow.js";
import { FixerAgent } from "../src/fixer.js";
import { NoModelAvailableError } from "../src/models.js";
import { NetworkGuard } from "../src/network.js";
import { provenChange, quietGuard } from "./proven-change.js";

const issue = { key: "I1", rule: "rule1", component: "c", severity: "MINOR" };

let stateDir: string;
let logs: string[];
const logger = {
  infoLegacy: (m: string) => logs.push(m),
  warnLegacy: (m: string) => logs.push(m),
  errorLegacy: (m: string) => logs.push(m),
  debugLegacy: () => {},
} as any;
const omegaFiles = () => {
  const dir = path.join(stateDir, "omega");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
const checkpointPath = () => path.join(stateDir, "omega", "I1.checkpoint.json");

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-workflow-"));
  logs = [];
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("issue workflow with fake stages", () => {
  const names = ["prepareWorktree", "tirionFix", "acceptanceGate", "openPullRequest", "qualityGate", "mergeDecision"] as const;
  const fakeStages = () =>
    Object.fromEntries(names.map((name) => [name, vi.fn(async () => {})])) as unknown as Record<(typeof names)[number], ReturnType<typeof vi.fn>> & IssueStages;
  const run = (stages: IssueStages) => runIssueWorkflow({ stages, state: {} as any, issueKey: "I1", stateDir, logger });

  it("resumes after a crash without executing the finished steps again", async () => {
    const first = fakeStages();
    const crash = new Error("killed");
    first.openPullRequest.mockRejectedValue(crash);
    await expect(run(first)).rejects.toBe(crash);
    expect(fs.existsSync(checkpointPath())).toBe(true);
    expect(logs).toContain("omega_workflow_start: issue I1");

    const second = fakeStages();
    logs = [];
    await run(second);

    expect(second.prepareWorktree).not.toHaveBeenCalled();
    expect(second.tirionFix).not.toHaveBeenCalled();
    expect(second.acceptanceGate).not.toHaveBeenCalled();
    expect(second.openPullRequest).toHaveBeenCalledTimes(1);
    expect(second.qualityGate).toHaveBeenCalledTimes(1);
    expect(second.mergeDecision).toHaveBeenCalledTimes(1);
    expect(logs[0]).toBe(
      "omega_workflow_resume: issue I1 completed=[input, prepare_worktree, tirion_fix, acceptance_gate] next=[open_pull_request]"
    );
    expect(logs).toContain("omega_step: open_pull_request issue I1");
    expect(omegaFiles()).toEqual([]);
  });

  it("replays a journaled step when the process died before its checkpoint was saved", async () => {
    const first = fakeStages();
    let older = "";
    // The checkpoint on disk while tirion_fix runs does not count it as done yet.
    first.tirionFix.mockImplementation(async () => {
      older = fs.readFileSync(checkpointPath(), "utf8");
    });
    first.acceptanceGate.mockRejectedValue(new Error("killed"));
    await expect(run(first)).rejects.toThrow("killed");
    fs.writeFileSync(checkpointPath(), older);

    const second = fakeStages();
    await run(second);

    expect(second.tirionFix).not.toHaveBeenCalled();
    expect(second.acceptanceGate).toHaveBeenCalledTimes(1);
    expect(second.mergeDecision).toHaveBeenCalledTimes(1);
  });
});

describe("FixerAgent running the issue workflow", () => {
  let sonar: any;
  let github: any;
  let wt: any;
  const mergeMode = process.env.MERGE_MODE;

  const fixer = () =>
    new FixerAgent(
      { stateDir, sonarHostUrl: "http://sonar.test", gateTimeoutMs: 100, gatePollMs: 10, baseBranch: "main", maxDiffLines: 20 } as any,
      logger,
      sonar,
      github,
      wt,
      { save: vi.fn() } as any,
      new NetworkGuard({ urls: ["http://x"], log: () => {}, probe: async () => true }),
      quietGuard()
    );
  const newState = (...keys: string[]): any => ({
    phase: "fixing",
    queue: keys.map((key) => ({ ...issue, key })),
    currentIssue: null,
    currentStage: null,
    completedIssueKeys: [],
    failedIssueKeys: [],
    waitingIssueKeys: [],
    gateRetries: 0,
    currentPr: null,
  });

  beforeEach(() => {
    process.env.MERGE_MODE = "auto-safe";
    sonar = {
      pollQualityGate: vi.fn().mockResolvedValue("OK"),
      getPullRequestFindings: vi.fn(),
      waitIssueResolved: vi.fn().mockResolvedValue(true),
    };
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
      resetWorktree: vi.fn(),
      runTirionFix: vi.fn().mockResolvedValue(true),
      runTests: vi.fn().mockResolvedValue(true),
      runTestsDetailed: vi.fn().mockResolvedValue({ ok: true }),
      getCandidate: vi.fn().mockResolvedValue({ linesChanged: 2, filesChanged: 1, unifiedDiff: "-  if (typeof data === null) {\n+  if (data === null) {\n" }),
      commitAndPush: vi.fn(),
      getHeadCommitSha: vi.fn().mockResolvedValue("abc"),
      removeWorktree: vi.fn(),
      ...provenChange(),
    };
  });

  afterEach(() => {
    if (mergeMode === undefined) delete process.env.MERGE_MODE;
    else process.env.MERGE_MODE = mergeMode;
  });

  it("keeps the checkpoint on NoModelAvailableError and resets the worktree when resuming Tirion", async () => {
    wt.runTirionFix.mockRejectedValueOnce(new NoModelAvailableError(null));
    const state = newState("I1");
    await expect(fixer().processNextIssue(state)).rejects.toBeInstanceOf(NoModelAvailableError);
    expect(fs.existsSync(checkpointPath())).toBe(true);

    logs = [];
    await expect(fixer().processNextIssue(state)).resolves.toBe(true);

    expect(logs).toContain("omega_workflow_resume: issue I1 completed=[input, prepare_worktree] next=[tirion_fix]");
    expect(logs).not.toContain("omega_step: prepare_worktree issue I1");
    expect(wt.createWorktree).toHaveBeenCalledTimes(1);
    expect(wt.resetWorktree).toHaveBeenCalledTimes(1);
    expect(state.completedIssueKeys).toEqual(["I1"]);
    expect(omegaFiles()).toEqual([]);
  });

  it("runs Tirion again when a network error hits the acceptance gate", async () => {
    wt.getCandidate.mockRejectedValueOnce(new Error("fetch failed"));
    const state = newState("I1");
    await fixer().fixAll(state);
    expect(wt.runTirionFix).toHaveBeenCalledTimes(2);
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(state.completedIssueKeys).toEqual(["I1"]);
  });

  it("does nothing after an early end, and gives the next issue its own gate retry", async () => {
    sonar.pollQualityGate
      .mockResolvedValueOnce("ERROR")
      .mockResolvedValueOnce("ERROR")
      .mockResolvedValueOnce("ERROR")
      .mockResolvedValueOnce("OK");
    const state = newState("I1", "I2");
    await fixer().fixAll(state);
    expect(state.failedIssueKeys).toEqual(["I1"]);
    expect(state.completedIssueKeys).toEqual(["I2"]);
    expect(github.closePullRequest).toHaveBeenCalledTimes(1);
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(state.gateRetries).toBe(0);
    expect(omegaFiles()).toEqual([]);
  });

  it("resets gateRetries and removes the files when an issue fails", async () => {
    sonar.pollQualityGate.mockResolvedValueOnce("ERROR");
    wt.runTests.mockResolvedValue(false);
    const state = newState("I1");
    await fixer().fixAll(state);
    expect(state.failedIssueKeys).toEqual(["I1"]);
    expect(state.gateRetries).toBe(0);
    expect(omegaFiles()).toEqual([]);
  });
});
