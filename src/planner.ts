import fs from "fs";
import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { getFilePathFromComponent } from "./sonar-path.js";
import { isProductCode } from "./proof.js";
import { loadLearned } from "./guard.js";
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

    // Filter out issues in the skip list
    let skipConfig: { skip: Array<{ key: string; reason: string }> } = { skip: [] };
    try {
      if (fs.existsSync("./config/skip-issues.json")) {
        skipConfig = JSON.parse(fs.readFileSync("./config/skip-issues.json", "utf-8"));
      }
    } catch (e) {
      this.logger.warnLegacy(`Failed to load skip-issues.json: ${e}`);
    }
    const skipReasons = new Map(skipConfig.skip.map((s) => [s.key, s.reason]));

    // Issues whose fix was merged and had to be reverted are not tried again.
    const learned = loadLearned(this.config.stateDir);
    if (!learned) this.logger.warnLegacy("Failed to load learned.json");
    for (const lesson of learned ?? []) {
      if (lesson.issueKey) skipReasons.set(lesson.issueKey, `its merged fix was reverted: ${lesson.reason}`);
    }

    fetchedIssues = fetchedIssues.filter((issue) => {
      if (skipReasons.has(issue.key)) {
        this.logger.infoLegacy(`skipped_issue: ${issue.key} reason=${skipReasons.get(issue.key)}`);
        return false;
      }
      return true;
    });

    // Filter out already completed, previously failed, or waiting issues
    const completedSet = new Set(currentState.completedIssueKeys);
    const failedSet = new Set(currentState.failedIssueKeys);
    const waitingSet = new Set(currentState.waitingIssueKeys ?? []);

    const filteredIssues = fetchedIssues.filter(
      (issue) => !completedSet.has(issue.key) && !failedSet.has(issue.key) && !waitingSet.has(issue.key)
    );

    // Prioritize: product code first (by severity), then everything else (by severity)
    filteredIssues.sort((a, b) => {
      const isAProduct = isProductCode(getFilePathFromComponent(a.component));
      const isBProduct = isProductCode(getFilePathFromComponent(b.component));

      if (isAProduct !== isBProduct) {
        return isAProduct ? -1 : 1;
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
