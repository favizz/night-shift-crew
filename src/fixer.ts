import fs from "fs";
import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { SonarQubeClient } from "./sonarqube.js";
import { GitHubClient } from "./github.js";
import { GitWorktreeManager } from "./worktree.js";
import { CheckpointManager, WorkflowCheckpointState } from "./checkpoint.js";
import { NoModelAvailableError } from "./models.js";
import { acceptFix } from "./acceptance.js";
import { IssueStages, discardIssueWorkflow, runIssueWorkflow } from "./issue-workflow.js";
import { NetworkGuard, NetworkInterruptedError, isNetworkError } from "./network.js";
import { LineCoverage, MergeDecision, changedNewLines, decideMerge, uncoveredChangedLines } from "./proof.js";
import { Review, reviewChange } from "./reviewer.js";
import { getFilePathFromComponent } from "./sonar-path.js";
import type { SonarIssue } from "./sonarqube.js";

export interface FixerOptions {
  maxIssuesToFix?: number;
  skipMergeOnQgFailure?: boolean;
}

/** What was established about one pull request before deciding whether to merge it. */
interface MergeProof extends MergeDecision {
  path: string;
  headSha: string;
  coverage: LineCoverage | null;
  review: Review | null;
}

export class FixerAgent implements IssueStages {
  private config: Config;
  private logger: Logger;
  private sonarClient: SonarQubeClient;
  private githubClient: GitHubClient;
  private worktreeManager: GitWorktreeManager;
  private checkpointManager: CheckpointManager;
  /** Null when config/denylist.json cannot be read; then nothing is merged automatically. */
  private denylist: string[] | null = null;
  private network: NetworkGuard;
  private networkRetries = new Map<string, number>();
  /** True while the worktree was just created or reset and Tirion has not edited it. */
  private worktreeClean = false;

  constructor(
    config: Config,
    logger: Logger,
    sonarClient: SonarQubeClient,
    githubClient: GitHubClient,
    worktreeManager: GitWorktreeManager,
    checkpointManager: CheckpointManager,
    network?: NetworkGuard
  ) {
    this.config = config;
    this.logger = logger;
    this.sonarClient = sonarClient;
    this.githubClient = githubClient;
    this.worktreeManager = worktreeManager;
    this.checkpointManager = checkpointManager;
    const endsAt = Date.parse(process.env.NIGHT_ENDS_AT ?? "");
    this.network =
      network ??
      new NetworkGuard({
        urls: ["https://api.github.com", config.sonarHostUrl],
        log: (msg) => this.logger.warnLegacy(msg),
        deadline: Number.isNaN(endsAt) ? null : endsAt,
      });
    
    try {
      const { rules } = JSON.parse(fs.readFileSync("./config/denylist.json", "utf-8"));
      if (Array.isArray(rules)) this.denylist = rules;
    } catch {
      // Left null.
    }
  }

  private async ensureOnline(where: string): Promise<boolean> {
    const res = await this.network.waitUntilOnline(where);
    if (!res.online) throw new NetworkInterruptedError(`network offline: ${where}`, false);
    return res.waited;
  }

  private async finishIssue(
    state: WorkflowCheckpointState,
    issueKey: string,
    outcome: "merged" | "needs_approval" | "skipped",
    reason: string
  ) {
    if (state.currentWorktreePath) {
      await this.worktreeManager.removeWorktree(state.currentWorktreePath, state.currentBranch!);
    }

    state.waitingIssueKeys = state.waitingIssueKeys || [];
    state.completedIssueKeys = state.completedIssueKeys || [];
    state.failedIssueKeys = state.failedIssueKeys || [];

    if (outcome === "merged") {
      state.completedIssueKeys.push(issueKey);
      state.currentStage = null;
    } else if (outcome === "needs_approval") {
      state.waitingIssueKeys.push(issueKey);
      state.currentStage = "needs_approval";
    } else {
      state.failedIssueKeys.push(issueKey);
      state.currentStage = `skipped:${reason}` as any;
    }

    state.currentIssue = null;
    state.currentWorktreePath = undefined;
    state.currentBranch = undefined;
    state.currentPr = null;
    state.gateRetries = 0;
    this.checkpointManager.save(state);
    // Now, not only when the workflow returns: verifying a merge can take minutes.
    discardIssueWorkflow(this.config.stateDir, issueKey);

    this.logger.infoLegacy(`issue_done: ${issueKey} outcome=${outcome} reason=${reason}`);
  }

  public async fixAll(
    currentState: WorkflowCheckpointState,
    options?: FixerOptions
  ): Promise<WorkflowCheckpointState> {
    const maxIssues = options?.maxIssuesToFix ?? Infinity;
    let attemptedIssues = 0;

    this.logger.infoLegacy("Fixer Agent: Starting processing queue of code smells...");

    while (
      (currentState.currentIssue || currentState.queue.length > 0) &&
      attemptedIssues < maxIssues
    ) {
      try {
        const success = await this.processNextIssue(currentState);
        attemptedIssues++;
      } catch (err: unknown) {
        if (err instanceof NoModelAvailableError) {
          await this.waitForQuota(err.resetAt);
          continue;
        }
        if (err instanceof NetworkInterruptedError) {
          if (err.recovered) continue;
          this.checkpointManager.save(currentState);
          return currentState;
        }
        throw err;
      }
    }

    if (currentState.queue.length === 0 && !currentState.currentIssue) {
      currentState.phase = "completed";
      this.logger.infoLegacy(
        `Fixer Agent: All issues processed. Completed: ${currentState.completedIssueKeys.length}, Failed: ${currentState.failedIssueKeys.length}, Waiting: ${currentState.waitingIssueKeys?.length ?? 0}`
      );
    }

    this.checkpointManager.save(currentState);
    return currentState;
  }

  private sleep: (ms: number) => Promise<void> = (ms) => new Promise(r => setTimeout(r, ms));

  private async waitForQuota(resetAt: Date | null): Promise<void> {
    const target = resetAt ? new Date(resetAt.getTime() + 60000) : new Date(Date.now() + 60 * 60 * 1000);
    while (Date.now() < target.getTime()) {
      const remaining = target.getTime() - Date.now();
      const waitTime = Math.min(10 * 60 * 1000, remaining);
      this.logger.infoLegacy(`idle: all models out of quota, waiting until ${target.toISOString()}`);
      await this.sleep(Math.max(1000, waitTime));
    }
    this.logger.infoLegacy(`idle_end: retrying models`);
  }

  public async processNextIssue(state: WorkflowCheckpointState): Promise<boolean> {
    // 1. Pick or resume current issue
    if (!state.currentIssue) {
      if (state.queue.length === 0) return false;
      state.currentIssue = state.queue.shift()!;
      state.currentStage = "queued";
      state.gateRetries = 0;
      // A newly picked issue never resumes files left by an earlier attempt or a reset.
      discardIssueWorkflow(this.config.stateDir, state.currentIssue.key);
      this.checkpointManager.save(state);
    } else {
      if (
        state.currentStage &&
        (state.currentStage.startsWith("skipped:") || state.currentStage === "needs_approval")
      ) {
        await this.finishIssue(
          state,
          state.currentIssue.key,
          state.currentStage === "needs_approval" ? "needs_approval" : "skipped",
          "resumed after restart"
        );
        return false;
      }
    }

    const issue = state.currentIssue;
    this.logger.infoLegacy(
      `Fixer Agent: Handling issue ${issue.key} [${issue.severity}] - ${issue.rule} at stage ${state.currentStage}...`
    );

    const branchName =
      state.currentBranch ||
      `fix/sonar-${issue.key.toLowerCase().replace(/[^a-z0-9]/g, "-")}-${Date.now().toString().slice(-4)}`;
    state.currentBranch = branchName;
    this.worktreeClean = false;

    try {
      // Stages 2-7 run as the steps of one Omega workflow.
      await runIssueWorkflow({
        stages: this,
        state,
        issueKey: issue.key,
        stateDir: this.config.stateDir,
        logger: this.logger,
      });
      return !state.currentIssue && state.completedIssueKeys.includes(issue.key);
    } catch (err: unknown) {
      if (err instanceof NoModelAvailableError) throw err;
      if (err instanceof NetworkInterruptedError) throw err;
      const msg = err instanceof Error ? err.message : String(err);

      const net = await this.network.waitUntilOnline(`issue ${issue.key}`);
      const retries = this.networkRetries.get(issue.key) ?? 0;
      if ((net.waited || isNetworkError(msg)) && retries < 3) {
        this.networkRetries.set(issue.key, retries + 1);
        if (state.currentStage === "tirion_ran") {
          // Tirion has to run again, but the Omega checkpoint counts it as finished: start the workflow over.
          discardIssueWorkflow(this.config.stateDir, issue.key);
          state.currentStage = "worktree_created";
        }
        this.checkpointManager.save(state);
        this.logger.warnLegacy(`network_retry: issue ${issue.key} from stage ${state.currentStage}`);
        throw new NetworkInterruptedError(msg, net.online);
      }
      this.logger.errorLegacy(`Fixer Agent: Failed processing issue ${issue.key}: ${msg}`);

      // Attempt worktree cleanup
      if (state.currentWorktreePath) {
        await this.worktreeManager.removeWorktree(state.currentWorktreePath, branchName);
      }

      state.failedIssueKeys.push(issue.key);
      state.currentIssue = null;
      state.currentStage = null;
      state.currentWorktreePath = undefined;
      state.currentBranch = undefined;
      state.currentPr = null;
      state.gateRetries = 0;
      this.checkpointManager.save(state);

      return false;
    } finally {
      // Finished, whatever the outcome: nothing is left to resume.
      if (!state.currentIssue) discardIssueWorkflow(this.config.stateDir, issue.key);
    }
  }

  // The stage methods, one per workflow step. Each does nothing unless the issue is at its stage,
  // so the steps after an early end, and repeats of finished work, have no effect.

  // 2. Stage: create worktree
  public async prepareWorktree(state: WorkflowCheckpointState): Promise<void> {
      const worktreePath = state.currentWorktreePath;
      if (state.currentStage === "queued" || !worktreePath) {
        state.currentWorktreePath = await this.worktreeManager.createWorktree(state.currentBranch!);
        state.currentStage = "worktree_created";
        this.checkpointManager.save(state);
        this.worktreeClean = true;
      } else if (state.currentStage === "worktree_created") {
        this.logger.infoLegacy(`worktree_reset: discarding partial edits from an interrupted run`);
        await this.worktreeManager.resetWorktree(worktreePath);
        this.worktreeClean = true;
      }
  }

  // 3. Stage: run Tirion CLI
  public async tirionFix(state: WorkflowCheckpointState): Promise<void> {
      if (state.currentStage === "worktree_created") {
        const issue = state.currentIssue!;
        const worktreePath = state.currentWorktreePath!;
        // A resumed workflow skips prepare_worktree, so partial edits are discarded here.
        if (!this.worktreeClean) {
          this.logger.infoLegacy(`worktree_reset: discarding partial edits from an interrupted run`);
          await this.worktreeManager.resetWorktree(worktreePath);
        }
        this.worktreeClean = false;
        await this.ensureOnline(`tirion ${issue.key}`);
        const tirionSuccess = await this.worktreeManager.runTirionFix(worktreePath, issue);
        if (!tirionSuccess) {
          throw new Error(`Tirion could not produce a fix for issue ${issue.key} (see the line above)`);
        }
        state.currentStage = "tirion_ran";
        this.checkpointManager.save(state);
      }
  }

  // 4. Stage: Omega acceptance gate (size, real change, tests). One retry with Omega's feedback.
  public async acceptanceGate(state: WorkflowCheckpointState): Promise<void> {
      if (state.currentStage === "tirion_ran") {
        const issue = state.currentIssue!;
        const worktreePath = state.currentWorktreePath!;
        const retries = Number.parseInt(process.env.ACCEPTANCE_RETRIES || "1", 10);
        const deps = { maxDiffLines: this.config.maxDiffLines, runTests: () => this.worktreeManager.runTestsDetailed(worktreePath!) };
        let verdict = await acceptFix(await this.worktreeManager.getCandidate(worktreePath!), deps);
        for (let attempt = 0; !verdict.accepted && attempt < retries; attempt++) {
          this.logger.warnLegacy(`acceptance_rejected: issue ${issue.key} attempt ${attempt + 1}: ${verdict.violations.join("; ")}`);
          await this.worktreeManager.resetWorktree(worktreePath!);
          const again = await this.worktreeManager.runTirionFix(worktreePath!, issue, verdict.feedback);
          if (!again) break;
          verdict = await acceptFix(await this.worktreeManager.getCandidate(worktreePath!), deps);
        }
        if (!verdict.accepted) {
          this.logger.warnLegacy(`acceptance_rejected: issue ${issue.key} final: ${verdict.violations.join("; ")}`);
          await this.worktreeManager.resetWorktree(worktreePath!);
          throw new Error(`Omega acceptance gate rejected the fix for issue ${issue.key}`);
        }
        this.logger.infoLegacy(`acceptance_passed: issue ${issue.key} (small change, real change, tests pass)`);
        state.currentStage = "tests_passed";
        this.checkpointManager.save(state);
      }
  }

  // 5. Stage: commit, push and open PR
  public async openPullRequest(state: WorkflowCheckpointState): Promise<void> {
      if (state.currentStage === "tests_passed") {
        const issue = state.currentIssue!;
        const worktreePath = state.currentWorktreePath!;
        const branchName = state.currentBranch!;
        await this.ensureOnline(`push ${issue.key}`);
        const commitMsg = `fix(sonarqube): resolve ${issue.rule} in ${issue.component} (${issue.key})`;
        await this.worktreeManager.commitAndPush(worktreePath, branchName, commitMsg);

        const prBody = [
          `## SonarQube Automated Fix`,
          `This pull request resolves a code smell detected by SonarQube:`,
          `- **Issue Key:** \`${issue.key}\``,
          `- **Rule:** \`${issue.rule}\``,
          `- **Component:** \`${issue.component}\``,
          issue.line ? `- **Line:** ${issue.line}` : "",
          `- **Severity:** ${issue.severity}`,
          ``,
          `Fix written by Tirion. Accepted by the Omega acceptance gate: small change, real change, tests pass. Merges automatically only if the change is proven: quality gate OK, changed lines run by the tests, and a second reviewer finds no flaw.`,
        ].join("\n");

        const prResult = await this.githubClient.createPullRequest({
          title: `fix(sonarqube): ${issue.rule} in ${issue.component}`,
          head: branchName,
          base: this.config.baseBranch,
          body: prBody,
        });

        state.currentPr = { number: prResult.number, url: prResult.url };
        state.currentStage = "pr_opened";
        this.checkpointManager.save(state);
      }
  }

  // 6. Stage: Check SonarQube Quality Gate on Pull Request
  public async qualityGate(state: WorkflowCheckpointState): Promise<void> {
      if (state.currentStage === "pr_opened") {
        const issue = state.currentIssue!;
        const worktreePath = state.currentWorktreePath!;
        const branchName = state.currentBranch!;
        let gateLoop = true;
        while (gateLoop) {
          gateLoop = false;
          await this.ensureOnline("gate");
          const commitSha = await this.worktreeManager.getHeadCommitSha(worktreePath);
          const prNumber = state.currentPr?.number;
          const t0 = Date.now();
          const qgStatus = await this.sonarClient.pollQualityGate(
            String(prNumber),
            this.config.gateTimeoutMs ?? 1200000,
            this.config.gatePollMs ?? 30000,
            commitSha,
            () => this.githubClient.reopenPullRequest(prNumber as number)
          );

          this.logger.infoLegacy(`gate_${qgStatus.toLowerCase()}: PR #${prNumber} durationMs=${Date.now() - t0}`);

          if (qgStatus === "OK") {
            state.currentStage = "quality_gate_passed";
            this.checkpointManager.save(state);
          } else if (qgStatus === "TIMEOUT") {
            if (await this.ensureOnline("gate")) {
              gateLoop = true;
              continue;
            }
            await this.githubClient.addLabel(prNumber!, "needs-human");
            await this.finishIssue(state, issue.key, "skipped", "gate_timeout");
            return;
          } else if (qgStatus === "ERROR") {
            if (state.gateRetries >= 1) {
              await this.githubClient.closePullRequest(prNumber!);
              await this.githubClient.addLabel(prNumber!, "needs-human");
              await this.finishIssue(state, issue.key, "skipped", "gate_failed");
              return;
            } else {
              state.gateRetries++;
              this.checkpointManager.save(state);
              
              const findings = await this.sonarClient.getPullRequestFindings(String(prNumber));
              const tirionSuccess = await this.worktreeManager.runTirionFix(
                worktreePath!, 
                issue, 
                "The SonarQube quality gate failed on your previous change:\n" + findings
              );
              
              if (!tirionSuccess) throw new Error("Fixer pass after QG failure failed");
              if (!(await this.worktreeManager.runTests(worktreePath!))) throw new Error("Tests failed on retry");
              await this.worktreeManager.commitAndPush(worktreePath!, branchName, `fix(sonarqube): resolve issues from quality gate failure`);
              
              gateLoop = true;
            }
          }
        }
      }
  }

  /** Collect coverage, run the reviewer, and decide. The quality gate has already passed here. */
  private async proveChange(state: WorkflowCheckpointState, issue: SonarIssue, prNumber: number): Promise<MergeProof> {
    const worktreePath = state.currentWorktreePath!;
    const headSha = await this.worktreeManager.getHeadCommitSha(worktreePath);
    const change = await this.worktreeManager.getPrChange(worktreePath);
    if (!change) {
      const path = getFilePathFromComponent(issue.component);
      const reasons = ["the pull request diff could not be read"];
      return { merge: false, reasons, path, headSha, coverage: null, review: null };
    }

    const oneFile = change.files.length === 1;
    const path = oneFile ? change.files[0] : getFilePathFromComponent(issue.component);

    let coverage: LineCoverage | null = null;
    if (oneFile) {
      try {
        const lcov = await this.worktreeManager.coverageForFile(worktreePath, path);
        if (lcov !== null) coverage = uncoveredChangedLines(lcov, path, changedNewLines(change.unifiedDiff));
      } catch (err: unknown) {
        this.logger.warnLegacy(`coverage_failed: PR #${prNumber} ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const review = await reviewChange({
      prNumber,
      request: {
        task: `Fix only the SonarQube issue ${issue.rule} at ${path}:${issue.line}: ${issue.message}. Do not change behaviour.`,
        claimedSolution: "The workspace diff fixes this issue and changes nothing else.",
        diff: change.unifiedDiff,
      },
      ask: (prompt) => this.worktreeManager.runTirionReview(worktreePath, prompt, `PR #${prNumber}`),
      logger: this.logger,
    });

    const { reasons } = decideMerge({
      rule: issue.rule,
      path,
      denylist: this.denylist ?? [],
      diffLines: change.linesChanged,
      maxAutoLines: Number(process.env.MAX_AUTO_MERGE_LINES || "10"),
      coverage,
      gate: "OK",
      review,
    });
    if (!oneFile) reasons.unshift(`the pull request changes ${change.files.length} files, not exactly one`);
    if (!this.denylist) reasons.unshift("config/denylist.json could not be read");

    return { merge: reasons.length === 0, reasons, path, headSha, coverage, review };
  }

  private async commentProof(state: WorkflowCheckpointState, prNumber: number, proof: MergeProof): Promise<void> {
    const id = `${prNumber}:${proof.merge}`;
    if (state.proofComment === id) return;
    const body = proof.merge
      ? [
          "## Proven: merging automatically",
          `- **Changed executable lines run by the tests:** ${proof.coverage!.covered.join(", ")} in \`${proof.path}\``,
          `- **Reviewer verdict:** ${proof.review!.verdict}`,
          "- **SonarQube quality gate:** OK",
        ]
      : ["## Not merged automatically: needs approval", ...proof.reasons.map((reason) => `- ${reason}`)];
    if (await this.githubClient.commentOnPullRequest(prNumber, body.join("\n"))) {
      state.proofComment = id;
      this.checkpointManager.save(state);
    }
  }

  // 7. Stage: Merge Pull Request
  public async mergeDecision(state: WorkflowCheckpointState): Promise<void> {
      if (state.currentStage === "quality_gate_passed") {
        const issue = state.currentIssue!;
        await this.ensureOnline(`merge ${issue.key}`);
        const prNumber = state.currentPr?.number;
        const mergeMode = process.env.MERGE_MODE ?? "auto-safe";
        
        if (prNumber && (await this.githubClient.isPullRequestMerged(prNumber))) {
            this.logger.infoLegacy(`already_merged: PR #${prNumber} was merged before a restart`);
            await this.finishIssue(state, issue.key, "merged", "already merged before restart");
            
            const resolved = await this.sonarClient.waitIssueResolved(
              issue.key, 
              this.config.baseBranch, 
              600000, 
              this.config.gatePollMs ?? 30000
            );
            this.logger.infoLegacy(resolved ? "verified_resolved" : "not_resolved");
            return;
        }

        this.logger.infoLegacy(`Fixer Agent: Merging PR #${prNumber} (mode=${mergeMode})...`);
        
        let mergeResult = false;
        if (mergeMode === "off") {
            await this.githubClient.addLabel(prNumber!, "needs-approval");
            await this.finishIssue(state, issue.key, "needs_approval", "merge_mode off");
            return;
        } else {
            const proof = await this.proveChange(state, issue, prNumber!);
            this.logger.infoLegacy(
              `merge_proof: PR #${prNumber} merge=${proof.merge} reasons=${proof.reasons.join("; ") || "-"}`
            );
            await this.commentProof(state, prNumber!, proof);
            if (!proof.merge) {
                await this.githubClient.addLabel(prNumber!, "needs-approval");
                await this.finishIssue(state, issue.key, "needs_approval", proof.reasons[0]);
                return;
            }
            mergeResult = await this.githubClient.mergePullRequest(
                prNumber!,
                `fix(sonarqube): resolve ${issue.key}`,
                proof.headSha
            );
            if (!mergeResult && (await this.ensureOnline("merge"))) {
                mergeResult =
                    (await this.githubClient.isPullRequestMerged(prNumber!)) ||
                    (await this.githubClient.mergePullRequest(prNumber!, `fix(sonarqube): resolve ${issue.key}`, proof.headSha));
            }
            if (!mergeResult) {
                this.logger.warnLegacy(`merge_failed: Could not automatically merge PR #${prNumber}`);
                await this.githubClient.addLabel(prNumber!, "needs-human");
                await this.finishIssue(state, issue.key, "skipped", "merge_failed");
                return;
            } else {
                await this.finishIssue(state, issue.key, "merged", "successfully merged");
                
                const resolved = await this.sonarClient.waitIssueResolved(
                  issue.key, 
                  this.config.baseBranch, 
                  600000, 
                  this.config.gatePollMs ?? 30000
                );
                this.logger.infoLegacy(resolved ? "verified_resolved" : "not_resolved");
            }
        }
      }
  }
}
