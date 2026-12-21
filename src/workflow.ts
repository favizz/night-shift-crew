import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { SonarQubeClient } from "./sonarqube.js";
import { GitHubClient } from "./github.js";
import { GitWorktreeManager, CommandRunner } from "./worktree.js";
import { CheckpointManager, WorkflowCheckpointState } from "./checkpoint.js";
import { PlannerAgent } from "./planner.js";
import { FixerAgent } from "./fixer.js";

export interface WorkflowOptions {
  config: Config;
  logger: Logger;
  customRunner?: CommandRunner;
  maxIssuesToFix?: number;
  mockIssues?: Array<{
    key: string;
    rule: string;
    severity: string;
    component: string;
    line?: number;
    message: string;
    type: string;
  }>;
}

export class OmegaSonarWorkflow {
  private config: Config;
  private logger: Logger;
  private checkpointManager: CheckpointManager;
  private planner: PlannerAgent;
  private fixer: FixerAgent;

  constructor(options: WorkflowOptions) {
    this.config = options.config;
    this.logger = options.logger;

    const sonarClient = new SonarQubeClient(this.config, this.logger);
    const githubClient = new GitHubClient(this.config, this.logger);
    this.checkpointManager = new CheckpointManager(this.config.stateDir, this.logger);

    const worktreeManager = new GitWorktreeManager(
      this.config,
      this.logger,
      options.customRunner
    );

    this.planner = new PlannerAgent(
      this.config,
      this.logger,
      sonarClient,
      this.checkpointManager
    );

    this.fixer = new FixerAgent(
      this.config,
      this.logger,
      sonarClient,
      githubClient,
      worktreeManager,
      this.checkpointManager
    );
  }

  public getCheckpointManager(): CheckpointManager {
    return this.checkpointManager;
  }

  public async runOrResume(options?: {
    maxIssues?: number;
    mockIssues?: WorkflowOptions["mockIssues"];
  }): Promise<WorkflowCheckpointState> {
    let state = this.checkpointManager.load();

    if (!state) {
      this.logger.infoLegacy("No prior checkpoint found. Initializing new workflow state...");
      state = this.checkpointManager.createInitialState();
    } else {
      this.logger.infoLegacy(
        `Loaded existing checkpoint: phase=${state.phase}, stage=${state.currentStage ?? "none"}, completed=${state.completedIssueKeys.length}, queued=${state.queue.length}`
      );
    }

    // 1. Planner Phase
    if (state.phase === "init" || state.phase === "planning") {
      this.logger.infoLegacy("Executing Planner step...");
      state = await this.planner.plan(state, options?.mockIssues);
    }

    // 2. Fixer Phase
    if (state.phase === "fixing") {
      this.logger.infoLegacy("Executing Fixer step...");
      state = await this.fixer.fixAll(state, {
        maxIssuesToFix: options?.maxIssues,
      });
    }

    return state;
  }
}
