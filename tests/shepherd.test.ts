import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ShepherdAgent } from "../src/shepherd.js";
import { GitWorktreeManager } from "../src/worktree.js";
import type { OpenPullRequest } from "../src/github.js";
import { NoModelAvailableError } from "../src/models.js";
import { parseNightLog } from "../src/report/parse.js";
import { renderHtml, renderMarkdown } from "../src/report/render.js";
import { provenChange, quietGuard } from "./proven-change.js";

let stateDir: string;
let logs: string[];
let github: any;
let sonar: any;
let wt: any;
let open: OpenPullRequest[];
let online: boolean;
let guard: ReturnType<typeof quietGuard>;
const env = { MERGE_MODE: process.env.MERGE_MODE, SHEPHERD_BATCH: process.env.SHEPHERD_BATCH, MAX_AUTO_MERGE_LINES: process.env.MAX_AUTO_MERGE_LINES };

const logger = {
  infoLegacy: (m: string) => logs.push(m),
  warnLegacy: (m: string) => logs.push(m),
  errorLegacy: (m: string) => logs.push(m),
  debugLegacy: () => {},
} as any;

const pr = (number: number, over: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
  number,
  url: `http://pr/${number}`,
  title: "fix(sonarqube): typescript:S1 in p:src/a.ts",
  body: "- **Rule:** `typescript:S1`\n- **Line:** 1",
  headRef: `fix/sonar-${number}`,
  headSha: `sha${number}`,
  headRepo: "o/r",
  baseRef: "main",
  ...over,
});

const sweep = () =>
  new ShepherdAgent({
    config: { stateDir, repoFullName: "o/r", baseBranch: "main", sonarHostUrl: "http://sonar.test" } as any,
    logger,
    github,
    sonar,
    worktrees: wt,
    network: { isOnline: async () => online },
    guard,
  }).run();

const state = () => {
  const file = path.join(stateDir, "shepherd.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
};
const verdicts = () => logs.filter((l) => l.startsWith("shepherd_verdict:"));
const comment = () => github.commentOnPullRequest.mock.calls[0][1] as string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-"));
  logs = [];
  open = [pr(1)];
  online = true;
  guard = quietGuard();
  delete process.env.MERGE_MODE;
  delete process.env.SHEPHERD_BATCH;
  delete process.env.MAX_AUTO_MERGE_LINES;
  github = {
    listOpenPullRequests: vi.fn(async () => open),
    listPullRequestFiles: vi.fn(async () => ["src/a.ts"]),
    commentOnPullRequest: vi.fn().mockResolvedValue(true),
    addLabel: vi.fn(),
    mergePullRequest: vi.fn().mockResolvedValue(true),
    isPullRequestMerged: vi.fn().mockResolvedValue(false),
    closePullRequest: vi.fn(),
  };
  sonar = { getPullRequestGate: vi.fn().mockResolvedValue("OK") };
  const worktreePath = path.join(stateDir, "wt");
  wt = {
    fetchBaseSha: vi.fn().mockResolvedValue("base1"),
    createPrWorktree: vi.fn(async () => {
      fs.mkdirSync(worktreePath, { recursive: true });
      return { path: worktreePath, conflicts: [] };
    }),
    runTestsDetailed: vi.fn().mockResolvedValue({ ok: true }),
    removeWorktree: vi.fn(),
    ...provenChange(),
  };
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("ShepherdAgent", () => {
  it("merges when proven, at the head commit it judged", async () => {
    await sweep();

    expect(logs).toContain("shepherd_start: 1 open, 1 to judge");
    expect(verdicts()).toEqual(["shepherd_verdict: PR #1 merged proven"]);
    expect(wt.createPrWorktree).toHaveBeenCalledWith(1, "fix/sonar-1", "sha1");
    expect(sonar.getPullRequestGate).toHaveBeenCalledWith("1", "sha1");
    expect(comment()).toContain("proven, merging automatically");
    expect(github.mergePullRequest.mock.calls[0].slice(0, 3)).toEqual([1, open[0].title, "sha1"]);
    expect(github.addLabel).not.toHaveBeenCalled();
    expect(wt.removeWorktree).toHaveBeenCalled();
    expect(state()).toEqual({ 1: { sha: "sha1", decision: "merged" } });
    expect(fs.readdirSync(path.join(stateDir, "omega"))).toEqual([]);
  });

  it("keeps with reasons, in one comment and with the label", async () => {
    sonar.getPullRequestGate.mockResolvedValue("ERROR");
    wt.runTirionReview.mockResolvedValue("VERDICT: WRONG\nFLAW: changes the error path");
    await sweep();

    expect(github.commentOnPullRequest).toHaveBeenCalledTimes(1);
    expect(comment()).toContain("- the SonarQube quality gate is ERROR, not OK");
    expect(comment()).toContain("- the reviewer found a problem: changes the error path");
    expect(github.addLabel).toHaveBeenCalledWith(1, "needs-approval");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(github.closePullRequest).not.toHaveBeenCalled();
    expect(verdicts()).toEqual(["shepherd_verdict: PR #1 kept the SonarQube quality gate is ERROR, not OK"]);
    expect(state()[1].decision).toBe("kept");
  });

  it("applies the fixer's denylist to the rule of the pull request", async () => {
    open = [pr(1, { body: "- **Rule:** `typescript:S6544`" })];
    await sweep();
    expect(comment()).toContain("rule typescript:S6544 is on the denylist");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("keeps without a model call when the tests fail", async () => {
    wt.runTestsDetailed.mockResolvedValue({ ok: false, detail: "exit code 1" });
    await sweep();
    expect(wt.runTirionReview).not.toHaveBeenCalled();
    expect(comment()).toContain("the tests fail with main merged in: exit code 1");
    expect(state()[1].decision).toBe("kept");
  });

  it("records not_product_code without calling the reviewer or the tests", async () => {
    wt.getPrChange.mockResolvedValue({ files: ["tests/a.test.ts"], linesChanged: 2, unifiedDiff: "" });
    await sweep();

    expect(wt.runTirionReview).not.toHaveBeenCalled();
    expect(wt.runTestsDetailed).not.toHaveBeenCalled();
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(github.addLabel).toHaveBeenCalledWith(1, "needs-approval");
    expect(state()).toEqual({ 1: { sha: "sha1", decision: "not_product_code" } });
  });

  it("records a merge conflict without tests or reviewer", async () => {
    wt.createPrWorktree.mockResolvedValue({ path: stateDir, conflicts: ["src/a.ts"] });
    await sweep();
    expect(wt.runTestsDetailed).not.toHaveBeenCalled();
    expect(wt.runTirionReview).not.toHaveBeenCalled();
    expect(verdicts()).toEqual(["shepherd_verdict: PR #1 conflict merge conflict with main in src/a.ts"]);
  });

  it("does not judge the same SHA twice, and judges a new one", async () => {
    await sweep();
    logs = [];
    await sweep();
    expect(logs).toContain("shepherd_start: 1 open, 0 to judge");
    expect(wt.runTirionReview).toHaveBeenCalledTimes(1);

    open = [pr(1, { headSha: "newer" })];
    await sweep();
    expect(wt.runTirionReview).toHaveBeenCalledTimes(2);
    expect(state()[1].sha).toBe("newer");
  });

  it("takes only the crew's own branches, product code first, oldest first, up to the batch", async () => {
    process.env.SHEPHERD_BATCH = "2";
    open = [
      pr(1),
      pr(2),
      pr(3),
      pr(4, { headRef: "feature/x" }),
      pr(5, { headRepo: "someone/fork" }),
    ];
    github.listPullRequestFiles.mockImplementation(async (n: number) => (n === 1 ? ["docs/a.md"] : ["src/a.ts"]));
    await sweep();

    expect(logs).toContain("shepherd_start: 3 open, 2 to judge");
    expect(wt.createPrWorktree.mock.calls.map((c: any[]) => c[0])).toEqual([2, 3]);
  });

  it("judges and comments but never merges with MERGE_MODE=off", async () => {
    process.env.MERGE_MODE = "off";
    await sweep();
    expect(wt.runTirionReview).toHaveBeenCalled();
    expect(comment()).toContain("MERGE_MODE is off");
    expect(github.mergePullRequest).not.toHaveBeenCalled();
    expect(state()[1].decision).toBe("kept");
  });

  it("ends quietly on a model quota error and resumes without repeating finished steps", async () => {
    open = [pr(1), pr(2)];
    wt.runTirionReview.mockRejectedValueOnce(new NoModelAvailableError(null));
    await expect(sweep()).resolves.toBeUndefined();

    expect(logs.some((l) => l.startsWith("shepherd_paused:"))).toBe(true);
    expect(wt.createPrWorktree).toHaveBeenCalledTimes(1);
    expect(github.commentOnPullRequest).not.toHaveBeenCalled();
    expect(state()).toEqual({});

    logs = [];
    open = [pr(1)];
    await sweep();
    expect(logs).toContain(
      "omega_workflow_resume: PR #1 completed=[input, prepare_worktree, quality_gate, run_tests] next=[prove]"
    );
    expect(wt.createPrWorktree).toHaveBeenCalledTimes(1);
    expect(wt.runTestsDetailed).toHaveBeenCalledTimes(1);
    expect(state()[1].decision).toBe("merged");
  });

  it("starts an interrupted judgement over when the base has moved", async () => {
    wt.runTirionReview.mockRejectedValueOnce(new NoModelAvailableError(null));
    await sweep();
    wt.fetchBaseSha.mockResolvedValue("base2");
    await sweep();
    expect(wt.createPrWorktree).toHaveBeenCalledTimes(2);
    expect(wt.runTestsDetailed).toHaveBeenCalledTimes(2);
  });

  it("ends quietly on a network error, without a verdict", async () => {
    sonar.getPullRequestGate.mockRejectedValue(new Error("fetch failed"));
    await expect(sweep()).resolves.toBeUndefined();
    expect(logs).toContain("shepherd_paused: fetch failed; retrying next sweep");
    expect(state()).toEqual({});
  });

  it("checks the base branch right after its merge", async () => {
    await sweep();
    expect(guard.beforeMerge).toHaveBeenCalledWith({ pr: 1, issueKey: undefined, rule: "typescript:S1" });
    expect(guard.afterMerge).toHaveBeenCalledWith(1);
    expect(guard.beforeMerge.mock.invocationCallOrder[0]).toBeLessThan(github.mergePullRequest.mock.invocationCallOrder[0]);
    expect(github.mergePullRequest.mock.invocationCallOrder[0]).toBeLessThan(guard.afterMerge.mock.invocationCallOrder[0]);
  });

  it("judges and merges nothing more once auto-merge is stopped", async () => {
    open = [pr(1), pr(2)];
    guard.afterMerge.mockImplementation(async () => {
      guard.stopReason.mockReturnValue("auto-merge is stopped");
      return "broken";
    });
    await sweep();
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(wt.createPrWorktree).toHaveBeenCalledTimes(1);
    expect(Object.keys(state())).toEqual(["1"]);
  });

  it("says so when GitHub refuses the merge", async () => {
    github.mergePullRequest.mockResolvedValue(false);
    await sweep();
    expect(github.commentOnPullRequest).toHaveBeenCalledTimes(2);
    expect(github.commentOnPullRequest.mock.calls[1][1]).toContain("GitHub refused the merge");
    expect(github.addLabel).toHaveBeenCalledWith(1, "needs-approval");
    expect(state()[1].decision).toBe("kept");
  });

  it("records a merge that happened just before the process died", async () => {
    github.mergePullRequest.mockRejectedValueOnce(new Error("socket hang up"));
    await sweep();
    expect(state()).toEqual({});

    open = [];
    github.isPullRequestMerged.mockResolvedValue(true);
    await sweep();
    expect(state()[1].decision).toBe("merged");
    expect(github.commentOnPullRequest).toHaveBeenCalledTimes(1);
  });

  it("goes on after a failure of one pull request, and tries it last next time", async () => {
    process.env.SHEPHERD_BATCH = "1";
    open = [pr(1), pr(2)];
    wt.runTirionReview.mockResolvedValueOnce(null);
    await sweep();
    expect(state()).toEqual({});
    await sweep();
    expect(Object.keys(state())).toEqual(["2"]);
  });
});

describe("createPrWorktree", () => {
  const manager = (mergeExit: number, unmerged: string, calls: string[][]) =>
    new GitWorktreeManager(
      { targetRepoPath: stateDir, stateDir, baseBranch: "main" } as any,
      logger,
      async (_cmd, args) => {
        calls.push(args);
        if (args.includes("merge")) return { stdout: "", stderr: "merge said no", exitCode: mergeExit };
        return { stdout: args.includes("--diff-filter=U") ? unmerged : "", stderr: "", exitCode: 0 };
      },
      path.join(stateDir, "worktrees")
    );

  it("checks out the head commit and merges the freshly fetched base into it", async () => {
    const calls: string[][] = [];
    const result = await manager(0, "", calls).createPrWorktree(4, "fix/sonar-4", "sha4");

    expect(result.conflicts).toEqual([]);
    expect(calls).toContainEqual(["fetch", "origin", "main", "fix/sonar-4"]);
    expect(calls).toContainEqual(["worktree", "add", "--detach", result.path, "sha4"]);
    expect(calls.at(-1)!.slice(-3)).toEqual(["merge", "--no-edit", "origin/main"]);
  });

  it("names the conflicting files", async () => {
    expect((await manager(1, "src/a.ts\n", []).createPrWorktree(4, "fix/sonar-4", "sha4")).conflicts).toEqual(["src/a.ts"]);
  });

  it("throws when the merge fails without a conflict", async () => {
    await expect(manager(1, "", []).createPrWorktree(4, "fix/sonar-4", "sha4")).rejects.toThrow("git merge failed: merge said no");
  });
});

describe("morning report of the Shepherd", () => {
  const line = (result: string) => JSON.stringify({ ts: "2026-12-21T01:00:00.000+07:00", result });
  const log = [
    "sweep_start: hono",
    "GitHub repository: favizz/hono",
    "issue_done: K1 outcome=needs_approval reason=x",
    "shepherd_start: 2 open, 2 to judge",
    "Tests failed with exit code 1: boom",
    "shepherd_verdict: PR #7 merged proven",
    "shepherd_verdict: PR #8 kept a | reason",
  ]
    .map(line)
    .join("\n");
  const ctx = { logFile: "x.log", integrity: { ok: true, lines: 7 }, gates: {} };

  it("lists the verdicts and counts the merges", () => {
    const summary = parseNightLog(log);
    expect(summary.shepherd?.map((v) => [v.pr.number, v.decision, v.reason])).toEqual([
      [7, "merged", "proven"],
      [8, "kept", "a | reason"],
    ]);
    expect(summary.rejections).toEqual([]);

    const md = renderMarkdown(summary, ctx);
    expect(md).toContain("## Reviewed backlog");
    expect(md).toContain("| hono | [#8](https://github.com/favizz/hono/pull/8) | kept | a \\| reason |");
    expect(md).toContain("1 merged, 1 waiting for you");
    const html = renderHtml(summary, ctx);
    expect(html).toContain("<h2>Reviewed backlog</h2>");
    expect(html).toContain('<b>1</b><span>merged</span>');
  });
});
