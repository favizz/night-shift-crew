import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PostMergeGuard, loadLearned } from "../src/guard.js";
import { FixerAgent } from "../src/fixer.js";
import { PlannerAgent } from "../src/planner.js";
import { proveMerge } from "../src/merge-proof.js";
import { NetworkGuard } from "../src/network.js";
import { GitWorktreeManager } from "../src/worktree.js";
import { parseNightLog } from "../src/report/parse.js";
import { renderHtml, renderMarkdown } from "../src/report/render.js";
import { provenChange, quietGuard } from "./proven-change.js";

let stateDir: string;
let logs: string[];
let github: any;
let sonar: any;
let wt: any;
let online: boolean;
let clock: number;
const nightEndsAt = process.env.NIGHT_ENDS_AT;

const logger = {
  infoLegacy: (m: string) => logs.push(m),
  warnLegacy: (m: string) => logs.push(m),
  errorLegacy: (m: string) => logs.push(m),
  debugLegacy: () => {},
  log: () => {},
} as any;

const config = () => ({ stateDir, baseBranch: "main", sonarHostUrl: "http://sonar.test", gatePollMs: 30000 }) as any;

const guard = () =>
  new PostMergeGuard({
    config: config(),
    logger,
    github,
    sonar,
    worktrees: wt,
    network: { isOnline: async () => online },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });

/** Merge PR #5 the way the fixer and the Shepherd do, and check it. */
const merge = async () => {
  const g = guard();
  await g.beforeMerge({ pr: 5, issueKey: "K1", rule: "typescript:S1" });
  return g.afterMerge(5);
};

const failTests = () => wt.runTestsDetailed.mockResolvedValue({ ok: false, detail: "exit code 1: 2 failed" });
const pending = () => Object.keys(JSON.parse(fs.readFileSync(path.join(stateDir, "guard.json"), "utf8")).pending);
const marks = () => logs.filter((l) => /^(post_merge_(ok|broken)|auto_revert):/.test(l));

const expectNoRevert = () => {
  expect(wt.pushRevertBranch).not.toHaveBeenCalled();
  expect(github.createPullRequest).not.toHaveBeenCalled();
  expect(loadLearned(stateDir)).toEqual([]);
};

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
  logs = [];
  online = true;
  clock = 0;
  delete process.env.NIGHT_ENDS_AT;
  github = {
    getPullRequest: vi.fn().mockResolvedValue({ title: "fix it", merged: true, mergeCommitSha: "squash5" }),
    createPullRequest: vi.fn().mockResolvedValue({ number: 6, url: "http://pr/6" }),
    mergePullRequest: vi.fn().mockResolvedValue(true),
    isPullRequestMerged: vi.fn().mockResolvedValue(false),
    addLabel: vi.fn(),
  };
  sonar = { getBranchGate: vi.fn().mockResolvedValue("OK"), getCommitGate: vi.fn().mockResolvedValue("OK") };
  wt = {
    createBaseWorktree: vi.fn().mockResolvedValue("/tmp/base"),
    runTestsDetailed: vi.fn().mockResolvedValue({ ok: true }),
    removeWorktree: vi.fn(),
    pushRevertBranch: vi.fn().mockResolvedValue("revertHead"),
  };
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  if (nightEndsAt === undefined) delete process.env.NIGHT_ENDS_AT;
  else process.env.NIGHT_ENDS_AT = nightEndsAt;
});

describe("PostMergeGuard", () => {
  it("leaves a healthy merge alone", async () => {
    expect(await merge()).toBe("ok");

    expect(sonar.getCommitGate).toHaveBeenCalledWith("main", "squash5");
    expect(wt.removeWorktree).toHaveBeenCalledWith("/tmp/base");
    expect(marks()).toEqual(["post_merge_ok: PR #5"]);
    expect(pending()).toEqual([]);
    expectNoRevert();
  });

  it("keeps a merge whose tests pass on the retry", async () => {
    wt.runTestsDetailed.mockResolvedValueOnce({ ok: false, detail: "flaky" });
    expect(await merge()).toBe("ok");
    expect(wt.runTestsDetailed).toHaveBeenCalledTimes(2);
    expectNoRevert();
  });

  it("reverts and learns when the tests fail twice", async () => {
    failTests();
    expect(await merge()).toBe("broken");

    expect(wt.runTestsDetailed).toHaveBeenCalledTimes(2);
    expect(wt.pushRevertBranch).toHaveBeenCalledWith("revert/pr-5", "squash5");
    const request = github.createPullRequest.mock.calls[0][0];
    expect(request).toMatchObject({ title: "Revert: fix it", head: "revert/pr-5", base: "main" });
    expect(request.body).toContain("2 failed");
    expect(github.mergePullRequest).toHaveBeenCalledWith(6, "Revert: fix it", "revertHead", { throwOnRateLimit: true });
    expect(marks()).toEqual(["post_merge_broken: PR #5 the tests fail twice on main", "auto_revert: PR #5 reverted by PR #6"]);
    expect(loadLearned(stateDir)).toMatchObject([
      { pr: 5, issueKey: "K1", rule: "typescript:S1", reason: "the tests fail twice on main" },
    ]);
    expect(pending()).toEqual([]);
    expect(guard().stopReason()).toBeNull();
  });

  it("reverts when the gate goes from OK to ERROR", async () => {
    sonar.getCommitGate.mockResolvedValueOnce(null).mockResolvedValue("ERROR");
    expect(await merge()).toBe("broken");

    expect(sonar.getCommitGate).toHaveBeenCalledTimes(2);
    expect(wt.pushRevertBranch).toHaveBeenCalledWith("revert/pr-5", "squash5");
    expect(marks()[0]).toContain("was OK before the merge and is ERROR");
    expect(marks()[1]).toBe("auto_revert: PR #5 reverted by PR #6");
  });

  it("does not revert when the gate was ERROR before the merge", async () => {
    sonar.getBranchGate.mockResolvedValue("ERROR");
    sonar.getCommitGate.mockResolvedValue("ERROR");
    expect(await merge()).toBe("ok");
    expectNoRevert();
  });

  it("treats a gate whose analysis never appears as unknown", async () => {
    sonar.getCommitGate.mockResolvedValue(null);
    expect(await merge()).toBe("ok");
    expect(clock).toBe(5 * 60 * 1000);
    expect(logs.some((l) => l.startsWith("post_merge_gate_unknown: PR #5"))).toBe(true);
    expectNoRevert();
  });

  const failures: [string, () => void][] = [
    ["the revert does not apply", () => wt.pushRevertBranch.mockRejectedValue(new Error("git revert of squash5 failed: conflict"))],
    ["GitHub refuses to merge the revert", () => github.mergePullRequest.mockResolvedValue(false)],
  ];

  it.each(failures)("asks for a person and stops auto-merging when %s", async (_name, breakRevert) => {
    process.env.NIGHT_ENDS_AT = "2026-12-22T00:00:00Z";
    failTests();
    breakRevert();
    expect(await merge()).toBe("broken");

    expect(github.addLabel).toHaveBeenCalledWith(5, "needs-human");
    expect(guard().stopReason()).toContain("auto-merge is stopped");
    expect(logs.some((l) => l.startsWith("auto_revert_failed: PR #5"))).toBe(true);
    expect(logs.some((l) => l.startsWith("auto_revert:"))).toBe(false);
    expect(loadLearned(stateDir)).toHaveLength(1);

    // Another night is another run.
    process.env.NIGHT_ENDS_AT = "2026-12-23T00:00:00Z";
    expect(guard().stopReason()).toBeNull();
  });

  it.each<[string, () => void]>([
    ["git cannot fetch", () => wt.createBaseWorktree.mockRejectedValueOnce(new Error("git fetch failed: Could not resolve host"))],
    ["SonarQube is out of quota", () => sonar.getCommitGate.mockRejectedValueOnce(new Error("rate limit exceeded"))],
    ["the tests fail while offline", () => {
      online = false;
      wt.runTestsDetailed.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: false });
    }],
  ])("keeps the check for the next sweep when %s", async (_name, interrupt) => {
    interrupt();
    expect(await merge()).toBe("pending");
    expect(pending()).toEqual(["5"]);
    expectNoRevert();

    online = true;
    await guard().runPending();
    expect(logs).toContain("post_merge_ok: PR #5");
    expect(pending()).toEqual([]);
  });

  it("finishes an interrupted revert without testing or opening it again", async () => {
    failTests();
    github.mergePullRequest.mockRejectedValueOnce(new Error("fetch failed"));
    expect(await merge()).toBe("broken");
    expect(pending()).toEqual(["5"]);
    expect(github.addLabel).not.toHaveBeenCalled();
    expect(guard().stopReason()).toContain("not reverted yet");

    await guard().runPending();
    expect(guard().stopReason()).toBeNull();
    expect(wt.runTestsDetailed).toHaveBeenCalledTimes(2);
    expect(github.createPullRequest).toHaveBeenCalledTimes(1);
    expect(logs).toContain("auto_revert: PR #5 reverted by PR #6");
    expect(pending()).toEqual([]);
  });

  it("drops the check of a merge that never happened", async () => {
    await guard().beforeMerge({ pr: 5 });
    github.getPullRequest.mockResolvedValue({ title: "fix it", merged: false, mergeCommitSha: "test-merge" });
    await guard().runPending();
    expect(wt.createBaseWorktree).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
  });
});

describe("what a revert teaches", () => {
  beforeEach(async () => {
    failTests();
    await merge();
  });

  it("makes the planner skip the issue", async () => {
    const planner = new PlannerAgent(
      config(),
      logger,
      { fetchOpenCodeSmells: vi.fn() } as any,
      { save: vi.fn() } as any
    );
    const issue = (key: string) => ({ key, component: "p:src/a.ts", severity: "MAJOR" }) as any;
    const state = await planner.plan({ completedIssueKeys: [], failedIssueKeys: [] } as any, [issue("K1"), issue("K2")]);
    expect(state.queue.map((i) => i.key)).toEqual(["K2"]);
    expect(logs).toContain("skipped_issue: K1 reason=its merged fix was reverted: the tests fail twice on main");
  });

  it("makes the merge proof refuse the rule", async () => {
    const worktreeManager = provenChange();
    const prove = (rule: string) =>
      proveMerge({
        worktreeManager,
        worktreePath: "/tmp/wt",
        prNumber: 8,
        change: { files: ["src/a.ts"], linesChanged: 2, unifiedDiff: "@@ -1 +1 @@\n-a\n+b\n" },
        rule,
        fallbackPath: "src/a.ts",
        task: () => "fix",
        gate: "OK",
        denylist: [],
        stateDir,
        ask: async () => "VERDICT: CORRECT",
        logger,
      });
    expect((await prove("typescript:S1")).reasons).toEqual(["rule typescript:S1 is on the denylist"]);
    expect((await prove("typescript:S2")).reasons).toEqual([]);

    fs.writeFileSync(path.join(stateDir, "learned.json"), "{");
    expect((await prove("typescript:S2")).reasons).toEqual(["learned.json could not be read"]);
  });
});

describe("FixerAgent and the guard", () => {
  const mergeMode = process.env.MERGE_MODE;
  let github: any;
  let sonar: any;

  beforeEach(() => {
    delete process.env.MERGE_MODE;
    github = {
      commentOnPullRequest: vi.fn().mockResolvedValue(true),
      addLabel: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue(true),
      isPullRequestMerged: vi.fn().mockResolvedValue(false),
    };
    sonar = { waitIssueResolved: vi.fn().mockResolvedValue(true) };
  });

  afterEach(() => {
    if (mergeMode === undefined) delete process.env.MERGE_MODE;
    else process.env.MERGE_MODE = mergeMode;
  });

  const run = async (post: ReturnType<typeof quietGuard>) => {
    const fixer = new FixerAgent(
      config(),
      logger,
      sonar,
      github,
      { getHeadCommitSha: vi.fn().mockResolvedValue("abc"), removeWorktree: vi.fn(), ...provenChange() } as any,
      { save: vi.fn() } as any,
      new NetworkGuard({ urls: ["http://x"], log: () => {}, probe: async () => true }),
      post
    );
    const state = {
      currentStage: "quality_gate_passed",
      currentPr: { number: 5 },
      currentIssue: { key: "K1", rule: "typescript:S1", component: "p:src/a.ts", severity: "MINOR" },
      currentWorktreePath: "/tmp/wt",
      currentBranch: "fix/sonar-k1",
      completedIssueKeys: [],
      failedIssueKeys: [],
      waitingIssueKeys: [] as string[],
      queue: [],
      gateRetries: 0,
    } as any;
    await fixer.processNextIssue(state);
    return state;
  };

  it("checks the base branch right after the merge", async () => {
    const post = quietGuard();
    await run(post);
    expect(post.beforeMerge).toHaveBeenCalledWith({ pr: 5, issueKey: "K1", rule: "typescript:S1" });
    expect(post.beforeMerge.mock.invocationCallOrder[0]).toBeLessThan(github.mergePullRequest.mock.invocationCallOrder[0]);
    expect(post.afterMerge).toHaveBeenCalledWith(5);
    expect(sonar.waitIssueResolved).toHaveBeenCalled();
  });

  it("does not wait for the issue to be resolved after a broken merge", async () => {
    const post = quietGuard();
    post.afterMerge.mockResolvedValue("broken");
    await run(post);
    expect(sonar.waitIssueResolved).not.toHaveBeenCalled();
  });

  it("merges nothing while auto-merge is stopped", async () => {
    const post = quietGuard();
    post.stopReason.mockReturnValue("auto-merge is stopped");
    const state = await run(post);
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(github.addLabel).toHaveBeenCalledWith(5, "needs-approval");
    expect(state.waitingIssueKeys).toEqual(["K1"]);
  });
});

describe("pushRevertBranch", () => {
  const run = async (failing?: string) => {
    const calls: string[][] = [];
    const manager = new GitWorktreeManager(
      { targetRepoPath: stateDir, stateDir, baseBranch: "main" } as any,
      logger,
      async (_cmd, args) => {
        calls.push(args);
        return { stdout: args[0] === "rev-parse" ? "head1\n" : "", stderr: "said no", exitCode: args[0] === failing ? 1 : 0 };
      },
      path.join(stateDir, "worktrees")
    );
    return { calls, result: manager.pushRevertBranch("revert/pr-5", "squash5") };
  };

  it("reverts exactly that commit on top of the fetched base and pushes the branch", async () => {
    const { calls, result } = await run();
    expect(await result).toBe("head1");
    const worktree = path.join(stateDir, "worktrees", "revert_pr-5");
    expect(calls).toContainEqual(["fetch", "origin", "main"]);
    expect(calls).toContainEqual(["worktree", "add", "--detach", worktree, "origin/main"]);
    expect(calls).toContainEqual(["revert", "--no-edit", "squash5"]);
    expect(calls).toContainEqual(["push", "--force", "origin", "HEAD:refs/heads/revert/pr-5"]);
  });

  it("pushes nothing when the revert does not apply", async () => {
    const { calls, result } = await run("revert");
    await expect(result).rejects.toThrow("git revert of squash5 failed: said no");
    expect(calls.some((args) => args[0] === "push")).toBe(false);
  });
});

describe("morning report of reverts", () => {
  const line = (result: string) => JSON.stringify({ ts: "2026-12-21T01:00:00.000+07:00", result });
  const log = [
    "sweep_start: hono",
    "GitHub repository: favizz/hono",
    "issue_done: K1 outcome=merged reason=successfully merged",
    "post_merge_start: PR #5",
    "Tests failed with exit code 1: boom",
    "post_merge_broken: PR #5 the tests fail twice on main",
    "Pull request created successfully: #6 (http://pr/6)",
    "auto_revert: PR #5 reverted by PR #6",
    "post_merge_start: PR #7",
    "post_merge_broken: PR #7 the tests fail twice on main",
    "auto_revert_failed: PR #7 conflict",
  ]
    .map(line)
    .join("\n");
  const ctx = { logFile: "x.log", integrity: { ok: true, lines: 11 }, gates: {} };

  it("counts them in a Reverted section", () => {
    const summary = parseNightLog(log);
    expect(summary.reverts?.map((r) => [r.pr.number, r.revertPr?.number])).toEqual([[5, 6], [7, undefined]]);
    expect(summary.rejections).toEqual([]);

    const md = renderMarkdown(summary, ctx);
    expect(md).toContain("## Reverted");
    expect(md).toContain("**1 reverted** after breaking the base branch; **1 broken and not reverted, look now**");
    expect(md).toContain("| hono | [#5](https://github.com/favizz/hono/pull/5) | [#6](https://github.com/favizz/hono/pull/6) |");
    const html = renderHtml(summary, ctx);
    expect(html).toContain("<h2>Reverted</h2>");
    expect(html).toContain("<b>1</b><span>reverted</span>");
  });

  it("says when nothing was reverted", () => {
    expect(renderMarkdown(parseNightLog(line("sweep_start: hono")), ctx)).toContain("Nothing was reverted.");
  });
});
