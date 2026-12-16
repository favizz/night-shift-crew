import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { getFilePathFromComponent } from "./sonar-path.js";
import { CheckpointManager, WorkflowCheckpointState } from "./checkpoint.js";
import { SonarQubeClient, SonarIssue } from "./sonarqube.js";

const SEVERITY_WEIGHTS: Record<string, number> = {
  BLOCKER: 5,
  CRITICAL: 4,
  MAJOR: 3,
  MINOR: 2,
  INFO: 1,
};

export class PlannerAgent {
  private config: Config;
  private logger: Logger;
  private sonarClient: SonarQubeClient;
  private checkpointManager: CheckpointManager;

  constructor(
    config: Config,
    logger: Logger,
    sonarClient: SonarQubeClient,
    checkpointManager: CheckpointManager
  ) {
    this.config = config;
    this.logger = logger;
    this.sonarClient = sonarClient;
    this.checkpointManager = checkpointManager;
  }

  public async plan(
    currentState: WorkflowCheckpointState,
    mockIssues?: SonarIssue[]
  ): Promise<WorkflowCheckpointState> {
    this.logger.infoLegacy("Planner Agent: Starting issue discovery from SonarQube Cloud API...");

    currentState.phase = "planning";
    currentState.lastRunAt = new Date().toISOString();
    this.checkpointManager.save(currentState);

    let fetchedIssues: SonarIssue[];
    if (mockIssues) {
      fetchedIssues = mockIssues;
    } else {
      fetchedIssues = await this.sonarClient.fetchOpenCodeSmells();
    }

    // Filter out already completed or previously failed issues
    const completedSet = new Set(currentState.completedIssueKeys);
    const failedSet = new Set(currentState.failedIssueKeys);

    const filteredIssues = fetchedIssues.filter(
      (issue) => !completedSet.has(issue.key) && !failedSet.has(issue.key)
    );

    // Prioritize: non-test files first (by severity), then test files (by severity)
    filteredIssues.sort((a, b) => {
      const isATest = getFilePathFromComponent(a.component).startsWith("tests/");
      const isBTest = getFilePathFromComponent(b.component).startsWith("tests/");

      if (isATest !== isBTest) {
        return isATest ? 1 : -1;
      }

      const weightA = SEVERITY_WEIGHTS[a.severity.toUpperCase()] ?? 0;
      const weightB = SEVERITY_WEIGHTS[b.severity.toUpperCase()] ?? 0;
      return weightB - weightA;
    });

    this.logger.log("planner", "-", "planned", `ok: ${filteredIssues.length} issues queued`, 0, process.env.TIRION_BUILD_BASE_MODEL || "unknown");

    currentState.queue = filteredIssues;
    currentState.phase = "fixing";
    this.checkpointManager.save(currentState);

    return currentState;
  }
}
