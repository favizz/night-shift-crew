import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { SonarQubeClient } from "./sonarqube.js";
import { GitHubClient } from "./github.js";
import { GitWorktreeManager } from "./worktree.js";
import { CheckpointManager, WorkflowCheckpointState } from "./checkpoint.js";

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

  constructor(
    config: Config,
    logger: Logger,
    sonarClient: SonarQubeClient,
    githubClient: GitHubClient,
    worktreeManager: GitWorktreeManager,
    checkpointManager: CheckpointManager
  ) {
    this.config = config;
    this.logger = logger;
    this.sonarClient = sonarClient;
    this.githubClient = githubClient;
    this.worktreeManager = worktreeManager;
    this.checkpointManager = checkpointManager;
  }

  public async fixAll(
    currentState: WorkflowCheckpointState,
    options?: FixerOptions
  ): Promise<WorkflowCheckpointState> {
    const maxIssues = options?.maxIssuesToFix ?? Infinity;
    let fixedInThisRun = 0;

    this.logger.infoLegacy("Fixer Agent: Starting processing queue of code smells...");

    while (
      (currentState.currentIssue || currentState.queue.length > 0) &&
      fixedInThisRun < maxIssues
    ) {
      const success = await this.processNextIssue(currentState);
      if (success) {
        fixedInThisRun++;
      }
    }

    if (currentState.queue.length === 0 && !currentState.currentIssue) {
      currentState.phase = "completed";
      this.logger.infoLegacy(
        `Fixer Agent: All issues processed. Completed: ${currentState.completedIssueKeys.length}, Failed: ${currentState.failedIssueKeys.length}`
      );
    }

    this.checkpointManager.save(currentState);
    return currentState;
  }

  public async processNextIssue(state: WorkflowCheckpointState): Promise<boolean> {
    // 1. Pick or resume current issue
    if (!state.currentIssue) {
      if (state.queue.length === 0) return false;
      state.currentIssue = state.queue.shift()!;
      state.currentStage = "queued";
      this.checkpointManager.save(state);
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
      }

      // 3. Stage: run Tirion CLI
      if (state.currentStage === "worktree_created") {
        const tirionSuccess = await this.worktreeManager.runTirionFix(worktreePath, issue);
        if (!tirionSuccess) {
          throw new Error(`Tirion CLI failed to fix issue ${issue.key}`);
        }
        state.currentStage = "tirion_ran";
        this.checkpointManager.save(state);
      }

      // 4. Stage: run tests
      if (state.currentStage === "tirion_ran") {
        const testsPassed = await this.worktreeManager.runTests(worktreePath);
        if (!testsPassed) {
          throw new Error(`Tests failed after applying fix for issue ${issue.key}`);
        }
        state.currentStage = "tests_passed";
        this.checkpointManager.save(state);
      }

      // 5. Stage: commit, push and open PR
      if (state.currentStage === "tests_passed") {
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
          `Automated fix applied by Tirion CLI and verified by local test suite.`,
        ].join("\n");

        const prResult = await this.githubClient.createPullRequest({
          title: `fix(sonarqube): ${issue.rule} in ${issue.component}`,
          head: branchName,
          base: "main",
          body: prBody,
        });

        state.currentPr = { number: prResult.number, url: prResult.url };
        state.currentStage = "pr_opened";
        this.checkpointManager.save(state);
      }

      // 6. Stage: Check SonarQube Quality Gate on Pull Request
      if (state.currentStage === "pr_opened") {
        const prNumber = state.currentPr?.number;
        const qgStatus = await this.sonarClient.getQualityGateStatus(
          this.config.sonarProjectKey,
          prNumber ? String(prNumber) : undefined
        );

        if (qgStatus.status !== "OK") {
          throw new Error(
            `SonarQube Quality Gate failed for PR #${prNumber} with status ${qgStatus.status}`
          );
        }

        state.currentStage = "quality_gate_passed";
        this.checkpointManager.save(state);
      }

      // 7. Stage: Merge Pull Request
      if (state.currentStage === "quality_gate_passed") {
        const prNumber = state.currentPr?.number;
        if (prNumber) {
          const merged = await this.githubClient.mergePullRequest(
            prNumber,
            `fix(sonarqube): resolve ${issue.key}`
          );
          if (!merged) {
            this.logger.warnLegacy(`Could not automatically merge PR #${prNumber}`);
          }
        }
        state.currentStage = "pr_merged";
        this.checkpointManager.save(state);
      }

      // 8. Clean up and mark completed
      if (worktreePath) {
        await this.worktreeManager.removeWorktree(worktreePath, branchName);
      }

      state.completedIssueKeys.push(issue.key);
      state.currentIssue = null;
      state.currentStage = null;
      state.currentWorktreePath = undefined;
      state.currentBranch = undefined;
      state.currentPr = null;
      this.checkpointManager.save(state);

      this.logger.infoLegacy(`Fixer Agent: Issue ${issue.key} successfully fixed and merged.`);
      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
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
