import fs from "fs";
import path from "path";
import { SonarIssue } from "./sonarqube.js";
import { Logger } from "./logger.js";

export type FixerStage =
  | "queued"
  | "worktree_created"
  | "tirion_ran"
  | "tests_passed"
  | "pr_opened"
  | "quality_gate_passed"
  | "pr_merged"
  | "completed"
  | "skipped:gate_failed"
  | "skipped:gate_timeout"
  | "skipped:merge_failed"
  | "needs_approval";

export interface WorkflowCheckpointState {
  workflowRunId: string;
  phase: "init" | "planning" | "fixing" | "completed" | "failed";
  lastRunAt: string;
  queue: SonarIssue[];
  currentIssue: SonarIssue | null;
  currentStage: FixerStage | null;
  currentWorktreePath?: string;
  currentBranch?: string;
  currentPr?: { number: number; url: string } | null;
  gateRetries: number;
  /** The last merge proof posted as a PR comment, so a resumed run does not post it twice. */
  proofComment?: string;
  completedIssueKeys: string[];
  failedIssueKeys: string[];
  waitingIssueKeys?: string[];
  metadata?: Record<string, unknown>;
}

export class CheckpointManager {
  private baseDir: string;
  private checkpointFile: string;
  private checkpointTempFile: string;
  private historyFile: string;
  private logger?: Logger;

  constructor(baseDir: string, logger?: Logger) {
    this.baseDir = baseDir;
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    this.checkpointFile = path.join(baseDir, "checkpoint.json");
    this.checkpointTempFile = path.join(baseDir, "checkpoint.json.tmp");
    this.historyFile = path.join(baseDir, "checkpoints.jsonl");
    this.logger = logger;
  }

  public getFilePath(): string {
    return this.checkpointFile;
  }

  public load(): WorkflowCheckpointState | null {
    if (!fs.existsSync(this.checkpointFile)) {
      return null;
    }

    try {
      const content = fs.readFileSync(this.checkpointFile, "utf8");
      return JSON.parse(content) as WorkflowCheckpointState;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warnLegacy(`Failed to read checkpoint file: ${msg}`);
      return null;
    }
  }

  public save(state: WorkflowCheckpointState): void {
    const payload = JSON.stringify(state, null, 2);

    // Atomic write pattern from Omega Cookbook 39: write to temp file then renameSync
    fs.writeFileSync(this.checkpointTempFile, payload, "utf8");
    fs.renameSync(this.checkpointTempFile, this.checkpointFile);

    // Append to checkpoints.jsonl history
    const historyEntry = JSON.stringify({
      timestamp: new Date().toISOString(),
      workflowRunId: state.workflowRunId,
      phase: state.phase,
      stage: state.currentStage,
      issueKey: state.currentIssue?.key,
      queueLength: state.queue.length,
      completedCount: state.completedIssueKeys.length,
    });
    fs.appendFileSync(this.historyFile, historyEntry + "\n", "utf8");

    this.logger?.infoLegacy(
      `Saved checkpoint for run ${state.workflowRunId}: phase=${state.phase}, stage=${state.currentStage ?? "none"}, completed=${state.completedIssueKeys.length}, remaining=${state.queue.length}`
    );
  }

  public createInitialState(workflowRunId?: string): WorkflowCheckpointState {
    const id = workflowRunId || `run-${Date.now()}`;
    return {
      workflowRunId: id,
      phase: "init",
      lastRunAt: new Date().toISOString(),
      queue: [],
      currentIssue: null,
      currentStage: null,
      completedIssueKeys: [],
      failedIssueKeys: [],
      waitingIssueKeys: [],
      gateRetries: 0,
    };
  }
}
