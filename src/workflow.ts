import {
  defineWorkflow,
  inputStep,
  toolStep,
  outputStep,
  ToolRegistry,
  OmegaRuntime,
  ProviderRegistry,
  tool,
  AgentWorkflowRunner,
} from "@future-agi/omega-core";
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
    this.checkpointManager = new CheckpointManager(this.config.targetRepoPath, this.logger);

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

  public createOmegaDurableWorkflow() {
    const tools = new ToolRegistry();

    const planTool = tool({
      name: "plan_sonar_issues",
      description: "Discovers and prioritizes open SonarQube code smells into the queue",
      inputSchema: { type: "object", properties: { runId: { type: "string" } } },
      execute: async () => {
        let state = this.checkpointManager.load() || this.checkpointManager.createInitialState();
        state = await this.planner.plan(state);
        return { queueLength: state.queue.length, phase: state.phase };
      },
    });

    const fixTool = tool({
      name: "fix_sonar_issues",
      description: "Processes queued issues in isolated worktrees using Tirion CLI",
      inputSchema: { type: "object", properties: { maxIssues: { type: "number" } } },
      execute: async ({ maxIssues }: { maxIssues?: number }) => {
        let state = this.checkpointManager.load() || this.checkpointManager.createInitialState();
        state = await this.fixer.fixAll(state, { maxIssuesToFix: maxIssues });
        return {
          completedCount: state.completedIssueKeys.length,
          failedCount: state.failedIssueKeys.length,
          phase: state.phase,
        };
      },
    });

    tools.register(planTool);
    tools.register(fixTool);

    const workflowDef = defineWorkflow({
      id: "omega-sonarqube-fixer-flow",
      name: "Omega SonarQube Nightly Fixer Workflow",
      steps: [
        inputStep(),
        toolStep("plan_step", "plan_sonar_issues", {
          arguments: { runId: "{{input.runId}}" },
        }),
        toolStep("fix_step", "fix_sonar_issues", {
          arguments: { maxIssues: "{{input.maxIssues}}" },
        }),
        outputStep("final_step", {
          inputFrom: "nodes.fix_step.content",
        }),
      ],
    });

    const runtime = new OmegaRuntime({
      tools,
      providers: new ProviderRegistry(),
    });

    const runner = new AgentWorkflowRunner({
      runtime,
      onEvent: (event) => {
        if (event.kind === "workflow.checkpointed") {
          this.logger.debugLegacy(
            `Omega workflow checkpoint event: runId=${event.workflowRunId}`
          );
        }
      },
    });

    return { runner, workflow: workflowDef.workflow };
  }
}
