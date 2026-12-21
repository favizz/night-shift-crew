import fs from "fs";
import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { SonarQubeClient } from "./sonarqube.js";
import { GitHubClient } from "./github.js";
import { GitWorktreeManager } from "./worktree.js";
import { CheckpointManager, WorkflowCheckpointState } from "./checkpoint.js";
import { NoModelAvailableError } from "./models.js";
import { acceptFix } from "./acceptance.js";
import { NetworkGuard, NetworkInterruptedError, isNetworkError } from "./network.js";

export interface FixerOptions {
  maxIssuesToFix?: number;
  skipMergeOnQgFailure?: boolean;
}

export class FixerAgent {
  private config: Config;
  private logger: Logger;
  private sonarClient: SonarQubeClient;
  private githubClient: GitHubClient;
  private worktreeManager: GitWorktreeManager;
  private checkpointManager: CheckpointManager;
  private allowlist: string[];
  private network: NetworkGuard;
  private networkRetries = new Map<string, number>();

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
    
    // Load allowlist
    try {
        const allowlistPath = "./config/allowlist.json";
        const content = fs.readFileSync(allowlistPath, "utf-8");
        this.allowlist = JSON.parse(content).allowlist;
    } catch {
        this.allowlist = [];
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
    this.checkpointManager.save(state);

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

    let worktreePath = state.currentWorktreePath;

    try {
      // 2. Stage: create worktree
      if (state.currentStage === "queued" || !worktreePath) {
        worktreePath = await this.worktreeManager.createWorktree(branchName);
        state.currentWorktreePath = worktreePath;
        state.currentStage = "worktree_created";
        this.checkpointManager.save(state);
      } else if (state.currentStage === "worktree_created") {
        this.logger.infoLegacy(`worktree_reset: discarding partial edits from an interrupted run`);
        await this.worktreeManager.resetWorktree(worktreePath);
      }

      // 3. Stage: run Tirion CLI
      if (state.currentStage === "worktree_created") {
        await this.ensureOnline(`tirion ${issue.key}`);
        const tirionSuccess = await this.worktreeManager.runTirionFix(worktreePath, issue);
        if (!tirionSuccess) {
          throw new Error(`Tirion could not produce a fix for issue ${issue.key} (see the line above)`);
        }
        state.currentStage = "tirion_ran";
        this.checkpointManager.save(state);
      }

      // 4. Stage: Omega acceptance gate (size, real change, tests). One retry with Omega's feedback.
      if (state.currentStage === "tirion_ran") {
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

      // 5. Stage: commit, push and open PR
      if (state.currentStage === "tests_passed") {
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
          `Fix written by Tirion. Accepted by the Omega acceptance gate: small change, real change, tests pass. Merges only if the SonarQube quality gate passes.`,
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
      // Added missing fall through here

      // 6. Stage: Check SonarQube Quality Gate on Pull Request
      if (state.currentStage === "pr_opened") {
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
            return false;
          } else if (qgStatus === "ERROR") {
            if (state.gateRetries >= 1) {
              await this.githubClient.closePullRequest(prNumber!);
              await this.githubClient.addLabel(prNumber!, "needs-human");
              await this.finishIssue(state, issue.key, "skipped", "gate_failed");
              return false;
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

      // 7. Stage: Merge Pull Request
      if (state.currentStage === "quality_gate_passed") {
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
            return true;
        }

        this.logger.infoLegacy(`Fixer Agent: Merging PR #${prNumber} (mode=${mergeMode})...`);
        
        let mergeResult = false;
        if (mergeMode === "off") {
            await this.githubClient.addLabel(prNumber!, "needs-approval");
            await this.finishIssue(state, issue.key, "needs_approval", "merge_mode off");
            return false;
        } else if (mergeMode === "auto-safe" && !this.allowlist.includes(issue.rule)) {
            await this.githubClient.addLabel(prNumber!, "needs-approval");
            await this.finishIssue(state, issue.key, "needs_approval", `rule ${issue.rule} not in allowlist`);
            return false;
        } else {
            mergeResult = await this.githubClient.mergePullRequest(
                prNumber!,
                `fix(sonarqube): resolve ${issue.key}`
            );
            if (!mergeResult && (await this.ensureOnline("merge"))) {
                mergeResult =
                    (await this.githubClient.isPullRequestMerged(prNumber!)) ||
                    (await this.githubClient.mergePullRequest(prNumber!, `fix(sonarqube): resolve ${issue.key}`));
            }
            if (!mergeResult) {
                this.logger.warnLegacy(`merge_failed: Could not automatically merge PR #${prNumber}`);
                await this.githubClient.addLabel(prNumber!, "needs-human");
                await this.finishIssue(state, issue.key, "skipped", "merge_failed");
                return false;
            } else {
                await this.finishIssue(state, issue.key, "merged", "successfully merged");
                
                const resolved = await this.sonarClient.waitIssueResolved(
                  issue.key, 
                  this.config.baseBranch, 
                  600000, 
                  this.config.gatePollMs ?? 30000
                );
                this.logger.infoLegacy(resolved ? "verified_resolved" : "not_resolved");
                return true;
            }
        }
      }
      
      return false;
    } catch (err: unknown) {
      if (err instanceof NoModelAvailableError) throw err;
      if (err instanceof NetworkInterruptedError) throw err;
      const msg = err instanceof Error ? err.message : String(err);

      const net = await this.network.waitUntilOnline(`issue ${issue.key}`);
      const retries = this.networkRetries.get(issue.key) ?? 0;
      if ((net.waited || isNetworkError(msg)) && retries < 3) {
        this.networkRetries.set(issue.key, retries + 1);
        if (state.currentStage === "tirion_ran") state.currentStage = "worktree_created";
        this.checkpointManager.save(state);
        this.logger.warnLegacy(`network_retry: issue ${issue.key} from stage ${state.currentStage}`);
        throw new NetworkInterruptedError(msg, net.online);
      }
      this.logger.errorLegacy(`Fixer Agent: Failed processing issue ${issue.key}: ${msg}`);

      // Attempt worktree cleanup
      if (worktreePath) {
        await this.worktreeManager.removeWorktree(worktreePath, branchName);
      }

      state.failedIssueKeys.push(issue.key);
      state.currentIssue = null;
      state.currentStage = null;
      state.currentWorktreePath = undefined;
      state.currentBranch = undefined;
      state.currentPr = null;
      this.checkpointManager.save(state);

      return false;
    }
  }
}
