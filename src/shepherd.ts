/**
 * The third agent: works through the crew's own open pull requests. Each one is judged once per head
 * commit, on the branch with the current base merged in, by the same merge rule as the fixer.
 */
import fs from "fs";
import path from "path";
import type { Config } from "./config.js";
import { githubApiUrl, type GitHubClient, type OpenPullRequest } from "./github.js";
import { isTransient, type MergeGuard } from "./guard.js";
import { discardIssueWorkflow, runDurableWorkflow } from "./issue-workflow.js";
import type { Logger } from "./logger.js";
import { loadDenylist, proveMerge } from "./merge-proof.js";
import { NetworkGuard, NetworkInterruptedError, ServiceUnavailableError } from "./network.js";
import { isProductCode, oneLine } from "./proof.js";
import type { SonarQubeClient } from "./sonarqube.js";
import type { GitWorktreeManager } from "./worktree.js";

export const BRANCH_PREFIX = "fix/sonar-";

export type ShepherdDecision = "merged" | "kept" | "conflict" | "not_product_code";

/** state/<target>/shepherd.json, keyed by pull request number. */
export type ShepherdState = Record<string, { sha: string; decision: ShepherdDecision }>;

interface Verdict {
  decision: ShepherdDecision;
  /** Empty only for a change that is proven. */
  reasons: string[];
  /** The comment lines of a proven change. */
  evidence?: string[];
}

/** A judgement in progress, saved after every step so that it can be resumed. */
interface Judgement {
  sha: string;
  /** Attempts that ended in an error; those pull requests are tried after the others. */
  failures?: number;
  baseSha?: string;
  worktreePath?: string;
  gate?: string;
  verdict?: Verdict;
  commented?: boolean;
}

export interface ShepherdDeps {
  config: Config;
  logger: Logger;
  github: Pick<
    GitHubClient,
    "listOpenPullRequests" | "listPullRequestFiles" | "commentOnPullRequest" | "addLabel" | "mergePullRequest" | "isPullRequestMerged"
  >;
  sonar: Pick<SonarQubeClient, "getPullRequestGate">;
  worktrees: Pick<
    GitWorktreeManager,
    "fetchBaseSha" | "createPrWorktree" | "getPrChange" | "runTestsDetailed" | "coverageForFile" | "runTirionReview" | "removeWorktree"
  >;
  network?: Pick<NetworkGuard, "isOnline">;
  /** Checks the base branch after each merge. */
  guard: MergeGuard;
}

/** What the fixer wrote into the pull request it opened. */
function describePullRequest(pr: OpenPullRequest): { rule?: string; line?: string } {
  const field = (name: string) => new RegExp(`\\*\\*${name}:\\*\\* \`?([^\`\\n]+)`).exec(pr.body)?.[1].trim();
  return { rule: field("Rule") ?? /^fix\(sonarqube\): (\S+) in /.exec(pr.title)?.[1], line: field("Line") };
}

export class ShepherdAgent {
  private readonly stateFile: string;
  private readonly workDir: string;
  private readonly denylist = loadDenylist();
  private readonly network: Pick<NetworkGuard, "isOnline">;

  constructor(private readonly deps: ShepherdDeps) {
    this.stateFile = path.join(deps.config.stateDir, "shepherd.json");
    this.workDir = path.join(deps.config.stateDir, "omega");
    this.network =
      deps.network ??
      new NetworkGuard({ urls: [githubApiUrl(), deps.config.sonarHostUrl], log: (m) => deps.logger.warnLegacy(m) });
  }

  /** One sweep. Never throws for a remote failure; `skip` names pull requests the fixer still works on. */
  public async run(skip: readonly number[] = []): Promise<void> {
    const { logger } = this.deps;
    try {
      await this.sweep(skip);
    } catch (err: unknown) {
      logger.infoLegacy(`shepherd_paused: ${oneLine(err instanceof Error ? err.message : String(err))}; retrying next sweep`);
    }
  }

  private async sweep(skip: readonly number[]): Promise<void> {
    const { config, github, logger } = this.deps;
    // The same repository only: a fork's branch is somebody else's code, which must not be run here.
    const open = (await github.listOpenPullRequests()).filter(
      (pr) => pr.headRef.startsWith(BRANCH_PREFIX) && pr.headRepo === config.repoFullName && pr.baseRef === config.baseBranch
    );
    await this.settleLeftovers(open);

    const judged = this.loadState();
    const unjudged = open.filter((pr) => judged[pr.number]?.sha !== pr.headSha && !skip.includes(pr.number));
    const batch = Number.parseInt(process.env.SHEPHERD_BATCH || "3", 10);
    const limit = batch >= 0 ? batch : 3;

    const ranked: { pr: OpenPullRequest; failures: number; product: boolean }[] = [];
    for (const pr of unjudged) {
      const files = await github.listPullRequestFiles(pr.number);
      const earlier = this.loadJudgement(pr.number);
      const failures = earlier?.sha === pr.headSha ? (earlier.failures ?? 0) : 0;
      ranked.push({ pr, failures, product: files.some(isProductCode) });
    }
    // A stable sort, so each group stays oldest first.
    ranked.sort((a, b) => a.failures - b.failures || Number(b.product) - Number(a.product));
    const selected = ranked.slice(0, limit);
    logger.infoLegacy(`shepherd_start: ${open.length} open, ${selected.length} to judge`);

    for (const { pr } of selected) {
      // Not judged at all while stopped: a verdict is given only once, and these can merge another night.
      const stopped = this.deps.guard.stopReason();
      if (stopped) {
        logger.infoLegacy(`shepherd_paused: ${stopped}`);
        break;
      }
      try {
        await this.judge(pr);
      } catch (err: unknown) {
        if (isTransient(err) || !(await this.network.isOnline())) throw err;
        logger.warnLegacy(`shepherd_error: PR #${pr.number} ${oneLine(err instanceof Error ? err.message : String(err))}`);
        await this.abandon(pr);
      }
    }
  }

  /** Judge one pull request as an Omega workflow, resuming an interrupted one when it is still valid. */
  private async judge(pr: OpenPullRequest): Promise<void> {
    const { worktrees, logger, config } = this.deps;
    const key = `shepherd-pr-${pr.number}`;
    let judgement = this.loadJudgement(pr.number);

    // A comment saying "not merged" stands whatever the base does; anything else must be about today's base.
    const settled = judgement?.sha === pr.headSha && judgement.commented && judgement.verdict?.decision !== "merged";
    if (!settled) {
      const baseSha = await worktrees.fetchBaseSha();
      const resumable =
        judgement?.sha === pr.headSha &&
        judgement.baseSha === baseSha &&
        (!judgement.worktreePath || fs.existsSync(judgement.worktreePath));
      if (!resumable) {
        if (judgement?.worktreePath) await worktrees.removeWorktree(judgement.worktreePath);
        discardIssueWorkflow(config.stateDir, key);
        judgement = { sha: pr.headSha, baseSha, failures: judgement?.sha === pr.headSha ? judgement.failures : undefined };
        this.saveJudgement(pr.number, judgement);
      }
    }

    const current = judgement!;
    const step = (name: string, run: () => Promise<void>) =>
      [
        name,
        async () => {
          await run();
          this.saveJudgement(pr.number, current);
          return { decision: current.verdict?.decision ?? null };
        },
      ] as const;

    await runDurableWorkflow({
      id: "shepherd-judgement",
      name: "Shepherd pull request judgement",
      // Once a verdict exists, the evidence steps after it have nothing to do.
      steps: [
        step("prepare_worktree", () => this.prepare(pr, current)),
        step("quality_gate", () => this.readGate(pr, current)),
        step("run_tests", () => this.runTests(current)),
        step("prove", () => this.prove(pr, current)),
        step("act", () => this.act(pr, current)),
        step("record", () => this.record(pr.number, current)),
      ],
      key,
      runId: `${key}-${pr.headSha}`,
      input: { pullRequest: String(pr.number) },
      subject: `PR #${pr.number}`,
      stateDir: config.stateDir,
      logger,
    });
    this.removeJudgement(pr.number);
  }

  private async prepare(pr: OpenPullRequest, j: Judgement): Promise<void> {
    if (j.verdict) return;
    const worktree = await this.deps.worktrees.createPrWorktree(pr.number, pr.headRef, pr.headSha);
    j.worktreePath = worktree.path;
    if (worktree.conflicts.length > 0) {
      j.verdict = {
        decision: "conflict",
        reasons: [`merge conflict with ${this.deps.config.baseBranch} in ${worktree.conflicts.join(", ")}`],
      };
    }
  }

  private async changeOf(j: Judgement) {
    const change = await this.deps.worktrees.getPrChange(j.worktreePath!);
    if (!change) throw new Error("the pull request diff could not be read");
    return change;
  }

  private async readGate(pr: OpenPullRequest, j: Judgement): Promise<void> {
    if (j.verdict) return;
    const { files } = await this.changeOf(j);
    if (files.length > 0 && !files.some(isProductCode)) {
      j.verdict = { decision: "not_product_code", reasons: [`${files.join(", ")} is not product code`] };
      return;
    }
    j.gate = await this.deps.sonar.getPullRequestGate(String(pr.number), pr.headSha);
  }

  private async runTests(j: Judgement): Promise<void> {
    if (j.verdict) return;
    const result = await this.deps.worktrees.runTestsDetailed(j.worktreePath!);
    if (result.ok) return;
    if (!(await this.network.isOnline())) throw new NetworkInterruptedError("network offline during the tests", false);
    j.verdict = {
      decision: "kept",
      reasons: [
        result.typecheck
          ? `the type check fails with ${this.deps.config.baseBranch} merged in: ${oneLine(result.detail ?? "no output")}`
          : `the tests fail with ${this.deps.config.baseBranch} merged in: ${oneLine(result.detail ?? "no output")}`,
      ],
    };
  }

  private async prove(pr: OpenPullRequest, j: Judgement): Promise<void> {
    if (j.verdict) return;
    const { worktrees, logger } = this.deps;
    const change = await this.changeOf(j);
    const { rule, line } = describePullRequest(pr);
    // The reviewer turns a thrown error into "could not run"; keep it, to tell quota and network apart.
    let failure: unknown;
    const proof = await proveMerge({
      worktreeManager: worktrees,
      worktreePath: j.worktreePath!,
      prNumber: pr.number,
      change,
      rule: rule ?? "unknown",
      fallbackPath: change.files.find(isProductCode) ?? "the change",
      task: (file) =>
        `Fix only the SonarQube issue ${rule ?? "named in the title"} at ${file}${line ? `:${line}` : ""} (${pr.title}). Do not change behaviour.`,
      gate: j.gate!,
      denylist: this.denylist,
      stateDir: this.deps.config.stateDir,
      ask: async (prompt) => {
        try {
          return await worktrees.runTirionReview(j.worktreePath!, prompt, `PR #${pr.number}`);
        } catch (err: unknown) {
          failure = err;
          throw err;
        }
      },
      logger,
    });
    // No opinion is not a judgement of the pull request, so nothing is recorded.
    if (proof.review.couldNotRun) throw failure ?? new Error("the reviewer could not run");

    const reasons = [...proof.reasons];
    if (!rule) reasons.unshift("the SonarQube rule of the pull request is unknown");
    if (process.env.MERGE_MODE === "off") reasons.push("MERGE_MODE is off");
    j.verdict =
      reasons.length > 0
        ? { decision: "kept", reasons }
        : {
            decision: "merged",
            reasons,
            evidence: [
              `- **Tests with ${this.deps.config.baseBranch} merged in:** pass`,
              `- **Changed executable lines run by the tests:** ${proof.coverage!.covered.join(", ")} in \`${proof.path}\``,
              `- **Reviewer verdict:** ${proof.review.verdict}`,
              "- **SonarQube quality gate:** OK",
            ],
          };
  }

  private async comment(prNumber: number, j: Judgement): Promise<void> {
    if (j.commented) return;
    const verdict = j.verdict!;
    const body =
      verdict.decision === "merged"
        ? ["## Shepherd: proven, merging automatically", ...verdict.evidence!]
        : ["## Shepherd: not merged automatically, needs approval", ...verdict.reasons.map((reason) => `- ${reason}`)];
    if (!(await this.deps.github.commentOnPullRequest(prNumber, body.join("\n")))) {
      throw new ServiceUnavailableError(`could not comment on PR #${prNumber}`);
    }
    j.commented = true;
    this.saveJudgement(prNumber, j);
  }

  private async act(pr: OpenPullRequest, j: Judgement): Promise<void> {
    const { github } = this.deps;
    // A judgement resumed after merging was turned off must not merge.
    if (j.verdict!.decision === "merged" && process.env.MERGE_MODE === "off") {
      j.verdict = { decision: "kept", reasons: ["MERGE_MODE is off"] };
      j.commented = false;
    }
    await this.comment(pr.number, j);
    if (j.verdict!.decision === "merged") {
      let merged = await github.isPullRequestMerged(pr.number);
      if (!merged) {
        const issueKey = /\*\*Issue Key:\*\* `([^`]+)`/.exec(pr.body)?.[1];
        await this.deps.guard.beforeMerge({ pr: pr.number, issueKey, rule: describePullRequest(pr).rule });
        merged = await github.mergePullRequest(pr.number, pr.title, pr.headSha, { throwOnRateLimit: true });
      }
      if (merged) {
        await this.deps.guard.afterMerge(pr.number);
        return;
      }
      if (!(await this.network.isOnline())) throw new NetworkInterruptedError("network offline during the merge", false);
      await this.deps.guard.mergeFailed(pr.number);
      j.verdict = { decision: "kept", reasons: ["GitHub refused the merge"] };
      // The first comment announced a merge, so say that it did not happen.
      j.commented = false;
      await this.comment(pr.number, j);
    }
    await github.addLabel(pr.number, "needs-approval");
  }

  private async record(prNumber: number, j: Judgement): Promise<void> {
    const { decision, reasons } = j.verdict!;
    this.deps.logger.infoLegacy(`shepherd_verdict: PR #${prNumber} ${decision} ${oneLine(reasons[0] ?? "proven")}`);
    const state = this.loadState();
    state[prNumber] = { sha: j.sha, decision };
    this.writeJson(this.stateFile, state);
    if (j.worktreePath) await this.deps.worktrees.removeWorktree(j.worktreePath);
  }

  /** Start over next sweep, unless the verdict is already on the pull request. */
  private async abandon(pr: OpenPullRequest): Promise<void> {
    const judgement = this.loadJudgement(pr.number);
    if (!judgement || judgement.commented) return;
    if (judgement.worktreePath) await this.deps.worktrees.removeWorktree(judgement.worktreePath);
    discardIssueWorkflow(this.deps.config.stateDir, `shepherd-pr-${pr.number}`);
    this.saveJudgement(pr.number, { sha: pr.headSha, failures: (judgement.failures ?? 0) + 1 });
  }

  /**
   * Judgements left by an interrupted sweep whose pull request is no longer waiting: it was closed, or
   * the process died after merging it and before recording that.
   */
  private async settleLeftovers(open: OpenPullRequest[]): Promise<void> {
    if (!fs.existsSync(this.workDir)) return;
    for (const name of fs.readdirSync(this.workDir)) {
      const number = Number(/^shepherd-pr-(\d+)\.judgement\.json$/.exec(name)?.[1]);
      if (!number || open.some((pr) => pr.number === number && this.loadState()[number]?.sha !== pr.headSha)) continue;
      const judgement = this.loadJudgement(number);
      const unrecorded = judgement && this.loadState()[number]?.sha !== judgement.sha;
      const announced = unrecorded && judgement.commented && judgement.verdict?.decision === "merged";
      if (announced && (await this.deps.github.isPullRequestMerged(number))) {
        await this.record(number, judgement!);
      } else if (judgement?.worktreePath) {
        await this.deps.worktrees.removeWorktree(judgement.worktreePath);
      }
      discardIssueWorkflow(this.deps.config.stateDir, `shepherd-pr-${number}`);
      this.removeJudgement(number);
    }
  }

  private judgementFile(prNumber: number): string {
    return path.join(this.workDir, `shepherd-pr-${prNumber}.judgement.json`);
  }

  private loadJudgement(prNumber: number): Judgement | null {
    return this.readJson<Judgement>(this.judgementFile(prNumber));
  }

  private saveJudgement(prNumber: number, judgement: Judgement): void {
    this.writeJson(this.judgementFile(prNumber), judgement);
  }

  private removeJudgement(prNumber: number): void {
    fs.rmSync(this.judgementFile(prNumber), { force: true });
  }

  private loadState(): ShepherdState {
    return this.readJson<ShepherdState>(this.stateFile) ?? {};
  }

  private readJson<T>(file: string): T | null {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as T;
    } catch {
      return null;
    }
  }

  private writeJson(file: string, data: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(`${file}.tmp`, file);
  }
}
