import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { CheckpointManager, WorkflowCheckpointState } from "../src/checkpoint.js";

describe("CheckpointManager (Cookbook 39 Crash-Safe Pattern)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omega-test-checkpoint-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates initial state correctly", () => {
    const manager = new CheckpointManager(tempDir);
    const initial = manager.createInitialState("test-run-1");

    expect(initial.workflowRunId).toBe("test-run-1");
    expect(initial.phase).toBe("init");
    expect(initial.queue).toEqual([]);
    expect(initial.completedIssueKeys).toEqual([]);
  });

  it("atomically saves and reloads checkpoint", () => {
    const manager = new CheckpointManager(tempDir);
    const state: WorkflowCheckpointState = {
      workflowRunId: "test-run-2",
      phase: "fixing",
      lastRunAt: new Date().toISOString(),
      queue: [],
      currentIssue: {
        key: "ISSUE-101",
        rule: "typescript:S100",
        severity: "MAJOR",
        component: "src/foo.ts",
        line: 12,
        message: "Naming convention",
        type: "CODE_SMELL",
      },
      currentStage: "tirion_ran",
      completedIssueKeys: ["ISSUE-100"],
      failedIssueKeys: [],
      gateRetries: 0,
    };

    manager.save(state);

    // Verify temp file does not linger
    expect(fs.existsSync(path.join(tempDir, "checkpoint.json.tmp"))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, "checkpoint.json"))).toBe(true);

    const loaded = manager.load();
    expect(loaded).not.toBeNull();
    expect(loaded?.workflowRunId).toBe("test-run-2");
    expect(loaded?.currentIssue?.key).toBe("ISSUE-101");
    expect(loaded?.currentStage).toBe("tirion_ran");
    expect(loaded?.completedIssueKeys).toEqual(["ISSUE-100"]);

    // Verify checkpoints.jsonl history was appended
    const historyPath = path.join(tempDir, "checkpoints.jsonl");
    expect(fs.existsSync(historyPath)).toBe(true);
    const lines = fs.readFileSync(historyPath, "utf8").trim().split("\n");
    expect(lines.length).toBe(1);
    const historyEntry = JSON.parse(lines[0]);
    expect(historyEntry.workflowRunId).toBe("test-run-2");
    expect(historyEntry.stage).toBe("tirion_ran");
  });
});
