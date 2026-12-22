/**
 * The safety net after a merge made by the crew, for the fixer and the Shepherd alike: test the base
 * branch and read its quality gate, and revert the merge when it broke them.
 *
 * A check is written to <stateDir>/guard.json before the merge and removed only when it has an answer,
 * so neither a crash nor an outage loses it.
 */
import fs from "fs";
import path from "path";
import type { Config } from "./config.js";
import { githubApiUrl, type GitHubClient } from "./github.js";
import type { Logger } from "./logger.js";
import { NoModelAvailableError, isQuotaError } from "./models.js";
import { NetworkGuard, NetworkInterruptedError, ServiceUnavailableError, isNetworkError } from "./network.js";
import { oneLine } from "./proof.js";
import type { SonarQubeClient } from "./sonarqube.js";
import type { GitWorktreeManager } from "./worktree.js";

/** How long to wait for SonarQube to analyse the merge commit. */
const ANALYSIS_WAIT_MS = 5 * 60 * 1000;
const MERGE_ATTEMPTS = 3;
const MERGE_RETRY_MS = 5000;

/** Names a run that has no night window: this process. */
const PROCESS_RUN = `process-${process.pid}-${Date.now()}`;

/** "none": there was nothing to check. "pending": to be done at the next sweep. */
export type CheckOutcome = "ok" | "broken" | "pending" | "none";

/** A merge the crew had to take back, or tried to. */
export interface Lesson {
  pr: number;
  issueKey?: string;
  rule?: string;
  reason: string;
  at: string;
}

interface Finding {
  reason: string;
  evidence: string;
}

interface PendingCheck {
  pr: number;
  issueKey?: string;
  rule?: string;
  /** The base branch's quality gate just before the merge. */
  gateBefore: string;
  /** Set once the merge is known to be broken; then only the revert is left. */
  broken?: Finding & { title: string; mergeSha: string };
  revertPr?: number;
  revertSha?: string;
}

interface GuardState {
  pending: Record<string, PendingCheck>;
  /** Auto-merging is off for the run named here. */
  stopped?: { run: string; reason: string };
}

export interface GuardDeps {
  config: Config;
  logger: Logger;
  github: Pick<GitHubClient, "getPullRequest" | "createPullRequest" | "mergePullRequest" | "isPullRequestMerged" | "addLabel">;
  sonar: Pick<SonarQubeClient, "getBranchGate" | "getCommitGate">;
  worktrees: Pick<GitWorktreeManager, "createBaseWorktree" | "runTestsDetailed" | "removeWorktree" | "pushRevertBranch">;
  network?: Pick<NetworkGuard, "isOnline">;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** What the fixer and the Shepherd call around a merge. */
export type MergeGuard = Pick<PostMergeGuard, "stopReason" | "beforeMerge" | "mergeFailed" | "afterMerge">;

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Quota or network: nothing is wrong with the work itself, so it is tried again later. */
export function isTransient(err: unknown): boolean {
  if (err instanceof NoModelAvailableError || err instanceof NetworkInterruptedError || err instanceof ServiceUnavailableError) {
    return true;
  }
  return isNetworkError(messageOf(err)) || isQuotaError(messageOf(err));
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(`${file}.tmp`, file);
}

/** The lessons in <stateDir>/learned.json; null when the file is there but cannot be read. */
export function loadLearned(stateDir: string | undefined): Lesson[] | null {
  if (!stateDir) return [];
  const file = path.join(stateDir, "learned.json");
  if (!fs.existsSync(file)) return [];
  try {
    const { lessons } = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(lessons) ? lessons : null;
  } catch {
    return null;
  }
}

export class PostMergeGuard {
  private readonly network: Pick<NetworkGuard, "isOnline">;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: GuardDeps) {
    this.network =
      deps.network ??
      new NetworkGuard({ urls: [githubApiUrl(), deps.config.sonarHostUrl], log: (m) => deps.logger.warnLegacy(m) });
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? (() => Date.now());
  }

  private get stateFile(): string {
    return path.join(this.deps.config.stateDir, "guard.json");
  }

  /** Why nothing may be merged automatically now, or null. */
  public stopReason(): string | null {
    const { stopped, pending } = this.load();
    if (stopped?.run === this.run()) return stopped.reason;
    // A merge on top of a broken base would be blamed for it.
    const broken = Object.values(pending).find((check) => check.broken);
    return broken ? `auto-merge is stopped: PR #${broken.pr} broke the base branch and is not reverted yet` : null;
  }

  /** Call just before merging: notes the quality gate as it is now, and that a check is due. */
  public async beforeMerge(merge: { pr: number; issueKey?: string; rule?: string }): Promise<void> {
    let gateBefore = "UNKNOWN";
    try {
      gateBefore = await this.deps.sonar.getBranchGate(this.deps.config.baseBranch);
    } catch (err: unknown) {
      this.deps.logger.warnLegacy(`post_merge_gate_before_unknown: PR #${merge.pr} ${oneLine(messageOf(err))}`);
    }
    this.keep({ ...merge, gateBefore });
  }

  /** The merge did not happen. The check stays when GitHub cannot confirm that. */
  public async mergeFailed(pr: number): Promise<void> {
    try {
      if ((await this.deps.github.getPullRequest(pr)).merged) return;
    } catch {
      return;
    }
    this.drop(pr);
  }

  /** Check the base branch after the merge of `pr`, and revert it if broken. Never throws. */
  public async afterMerge(pr: number): Promise<CheckOutcome> {
    const check = this.load().pending[pr];
    if (!check) return "none";
    const { logger } = this.deps;
    logger.infoLegacy(`post_merge_start: PR #${pr}`);
    try {
      return await this.check(check);
    } catch (err: unknown) {
      logger.warnLegacy(`post_merge_pending: PR #${pr} ${oneLine(messageOf(err))}; checked again at the next sweep`);
      return check.broken ? "broken" : "pending";
    }
  }

  /** The checks an earlier sweep could not finish. */
  public async runPending(): Promise<void> {
    for (const check of Object.values(this.load().pending)) await this.afterMerge(check.pr);
  }

  private async check(check: PendingCheck): Promise<CheckOutcome> {
    const { github, logger } = this.deps;
    if (!check.broken) {
      const pr = await github.getPullRequest(check.pr);
      if (!pr.merged) {
        logger.infoLegacy(`post_merge_dropped: PR #${check.pr} was not merged`);
        this.drop(check.pr);
        return "none";
      }
      if (!pr.mergeCommitSha) throw new Error("GitHub did not name the merge commit");
      const finding = await this.inspect(check, pr.mergeCommitSha);
      if (!finding) {
        logger.infoLegacy(`post_merge_ok: PR #${check.pr}`);
        this.drop(check.pr);
        return "ok";
      }
      // The lesson first: it must survive whatever happens to the revert.
      this.learn(check, finding.reason);
      check.broken = { ...finding, title: pr.title, mergeSha: pr.mergeCommitSha };
      this.keep(check);
      logger.warnLegacy(`post_merge_broken: PR #${check.pr} ${finding.reason}`);
    }
    await this.revert(check, check.broken);
    this.drop(check.pr);
    return "broken";
  }

  /** What the merge broke, or null. */
  private async inspect(check: PendingCheck, mergeSha: string): Promise<Finding | null> {
    const { worktrees, config } = this.deps;
    const worktreePath = await worktrees.createBaseWorktree(`post-merge-${check.pr}`);
    try {
      let tests = await worktrees.runTestsDetailed(worktreePath);
      if (!tests.ok) tests = await worktrees.runTestsDetailed(worktreePath);
      if (!tests.ok) {
        if (!(await this.network.isOnline())) throw new NetworkInterruptedError("network offline during the tests", false);
        return { reason: `the tests fail twice on ${config.baseBranch}`, evidence: tests.detail ?? "no output" };
      }
    } finally {
      await worktrees.removeWorktree(worktreePath);
    }

    // Only a gate that this merge turned from OK to ERROR counts against it.
    if (check.gateBefore !== "OK" || (await this.gateOfCommit(check.pr, mergeSha)) !== "ERROR") return null;
    return {
      reason: `the SonarQube quality gate of ${config.baseBranch} was OK before the merge and is ERROR for the merge commit`,
      evidence: `Quality gate of analysis of ${mergeSha}: ERROR`,
    };
  }

  /** The gate of the merge commit's analysis, or null when that does not appear in time. */
  private async gateOfCommit(pr: number, sha: string): Promise<string | null> {
    const { sonar, config, logger } = this.deps;
    const deadline = this.now() + ANALYSIS_WAIT_MS;
    let problem = "";
    for (;;) {
      try {
        const gate = await sonar.getCommitGate(config.baseBranch, sha);
        if (gate !== null) return gate;
      } catch (err: unknown) {
        if (isTransient(err) || !(await this.network.isOnline())) throw err;
        problem = ` (${oneLine(messageOf(err))})`;
      }
      if (this.now() >= deadline) break;
      await this.sleep(config.gatePollMs || 30000);
    }
    logger.warnLegacy(`post_merge_gate_unknown: PR #${pr} no analysis of ${sha}${problem}`);
    return null;
  }

  /** Throws only for a quota or network problem; any other failure hands the merge to a person. */
  private async revert(check: PendingCheck, broken: NonNullable<PendingCheck["broken"]>): Promise<void> {
    const { github, logger } = this.deps;
    try {
      if (check.revertPr === undefined) await this.openRevert(check, broken);
      if (!(await this.mergeRevert(check, broken.title))) throw new Error("GitHub refused to merge the revert");
      logger.infoLegacy(`auto_revert: PR #${check.pr} reverted by PR #${check.revertPr}`);
    } catch (err: unknown) {
      if (isTransient(err) || !(await this.network.isOnline())) throw err;
      // Stop first: that must hold even if labelling fails.
      this.stop(`auto-merge is stopped for this run: PR #${check.pr} broke the base branch and could not be reverted`);
      await github.addLabel(check.pr, "needs-human");
      if (check.revertPr !== undefined) await github.addLabel(check.revertPr, "needs-human");
      logger.errorLegacy(`auto_revert_failed: PR #${check.pr} ${oneLine(messageOf(err))}`);
    }
  }

  private async openRevert(check: PendingCheck, broken: NonNullable<PendingCheck["broken"]>): Promise<void> {
    const { worktrees, github, config } = this.deps;
    const branch = `revert/pr-${check.pr}`;
    const headSha = await worktrees.pushRevertBranch(branch, broken.mergeSha);
    const revert = await github.createPullRequest({
      title: `Revert: ${broken.title}`,
      head: branch,
      base: config.baseBranch,
      body: [
        "## Automatic revert",
        `The crew merged #${check.pr} and then found \`${config.baseBranch}\` broken: ${broken.reason}.`,
        `- **Reverted commit:** \`${broken.mergeSha}\``,
        `- **Quality gate before the merge:** ${check.gateBefore}`,
        ...(check.issueKey ? [`- **SonarQube issue:** \`${check.issueKey}\``] : []),
        "",
        "```",
        broken.evidence.replace(/```/g, "'''"),
        "```",
      ].join("\n"),
    });
    check.revertPr = revert.number;
    check.revertSha = headSha;
    this.keep(check);
  }

  private async mergeRevert(check: PendingCheck, title: string): Promise<boolean> {
    const { github } = this.deps;
    const number = check.revertPr!;
    if (await github.isPullRequestMerged(number)) return true;
    // GitHub can refuse a pull request it has only just been given, so ask more than once.
    for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
      if (await github.mergePullRequest(number, `Revert: ${title}`, check.revertSha, { throwOnRateLimit: true })) return true;
      if (await github.isPullRequestMerged(number)) return true;
      if (!(await this.network.isOnline())) throw new NetworkInterruptedError("network offline during the revert", false);
      if (attempt < MERGE_ATTEMPTS) await this.sleep(MERGE_RETRY_MS);
    }
    return false;
  }

  private learn(check: PendingCheck, reason: string): void {
    const lessons = loadLearned(this.deps.config.stateDir);
    // An unreadable file is left for a person: overwriting it would forget the earlier lessons. Nothing
    // is merged automatically while it cannot be read.
    if (!lessons) {
      this.deps.logger.errorLegacy(
        `post_merge_lesson_not_saved: PR #${check.pr} learned.json cannot be read; issue ${check.issueKey ?? "unknown"}, rule ${check.rule ?? "unknown"}`
      );
      return;
    }
    const lesson: Lesson = { pr: check.pr, issueKey: check.issueKey, rule: check.rule, reason, at: new Date(this.now()).toISOString() };
    writeJson(path.join(this.deps.config.stateDir, "learned.json"), {
      lessons: [...lessons.filter((other) => other.pr !== check.pr), lesson],
    });
  }

  private run(): string {
    return process.env.NIGHT_ENDS_AT || PROCESS_RUN;
  }

  private stop(reason: string): void {
    writeJson(this.stateFile, { ...this.load(), stopped: { run: this.run(), reason } });
  }

  private keep(check: PendingCheck): void {
    const state = this.load();
    state.pending[check.pr] = check;
    writeJson(this.stateFile, state);
  }

  private drop(pr: number): void {
    const state = this.load();
    delete state.pending[pr];
    writeJson(this.stateFile, state);
  }

  private load(): GuardState {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as GuardState;
      return { ...state, pending: state.pending ?? {} };
    } catch {
      return { pending: {} };
    }
  }
}
