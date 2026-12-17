import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { GitWorktreeManager } from "../src/worktree.js";
import { Config } from "../src/config.js";
import { Logger } from "../src/logger.js";
import { NoModelAvailableError } from "../src/models.js";
import { SonarIssue } from "../src/sonarqube.js";

// Mock @future-agi/omega-core CommandSubagentRunner
vi.mock("@future-agi/omega-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@future-agi/omega-core")>();
  return {
    ...actual,
    CommandSubagentRunner: class {
      async run(opts: any) {
        // Check args for model name
        const args = opts.profile.args;
        const modelIndex = args.indexOf("--build-base-model");
        const model = modelIndex !== -1 ? args[modelIndex + 1] : "";
        if (model === "gemini-3.1-flash-lite") {
          return {
            status: "failed",
            stdout: "RESOURCE_EXHAUSTED: Quota exceeded ... requests per day",
            stderr: "",
          };
        }
        return {
          status: "succeeded",
          stdout: "",
          stderr: "",
        };
      }
    },
  };
});

describe("model fallback and rotation", () => {
  let tmpDir: string;
  let targetRepoPath: string;
  let stateDir: string;
  let config: Config;
  let logger: Logger;
  let manager: GitWorktreeManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-fallback-test-"));
    targetRepoPath = path.join(tmpDir, "repo");
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(targetRepoPath, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    // Initialize minimal git repo in targetRepoPath
    fs.writeFileSync(path.join(targetRepoPath, "index.ts"), "export const x = 1;\n");
    
    config = {
      targetRepoPath,
      stateDir,
      baseBranch: "main",
      maxDiffLines: 100,
      testCommand: "node --version",
      sonarToken: "token",
      gateTimeoutMs: 1000,
      gatePollMs: 100,
      pollIntervalMs: 100,
      maxIssues: 10,
    } as unknown as Config;

    logger = {
      infoLegacy: () => {},
      warnLegacy: () => {},
      errorLegacy: () => {},
      debugLegacy: () => {},
    } as unknown as Logger;

    manager = new GitWorktreeManager(config, logger);
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    vi.clearAllMocks();
  });

  it("switches models when one runs out of daily quota and succeeds with the second", async () => {
    const worktreePath = path.join(tmpDir, "worktree");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "index.ts"), "export const x = 1;\n");

    const issue: SonarIssue = {
      key: "ISSUE-1",
      rule: "typescript:S100",
      component: "index.ts",
      message: "Fix variable naming",
      severity: "MAJOR",
      line: 1,
      type: "BUG",
    };

    const success = await manager.runTirionFix(worktreePath, issue);
    expect(success).toBe(true);

    // Verify state file marks the first model exhausted
    const stateFile = path.join(stateDir, "models.json");
    expect(fs.existsSync(stateFile)).toBe(true);
    const stateData = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
    expect(stateData.exhaustedUntil["gemini-3.1-flash-lite"]).toBeDefined();
  });

  it("throws NoModelAvailableError when all models are exhausted", async () => {
    const worktreePath = path.join(tmpDir, "worktree-exhausted");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "index.ts"), "export const x = 1;\n");

    const issue: SonarIssue = {
      key: "ISSUE-2",
      rule: "typescript:S100",
      component: "index.ts",
      message: "Fix variable naming",
      severity: "MAJOR",
      line: 1,
      type: "BUG",
    };

    // Mark all models in the chain exhausted
    const futureDate = new Date(Date.now() + 3600000);
    for (const m of manager.modelChain["models"]) {
      manager.modelChain.markExhausted(m, futureDate);
    }

    await expect(manager.runTirionFix(worktreePath, issue)).rejects.toThrow(NoModelAvailableError);
  });
});
