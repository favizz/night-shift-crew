import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { GitWorktreeManager, CommandRunner } from "../src/worktree.js";
import { Config } from "../src/config.js";
import { Logger } from "../src/logger.js";

describe("createWorktree base branch", () => {
  let tmpDir: string;
  let worktreeDir: string;
  let config: Config;
  let logger: Logger;
  let calls: { cmd: string; args: string[]; cwd?: string }[];
  let warnings: string[];
  let infos: string[];

  const makeManager = (fetchExit: number) => {
    const runner: CommandRunner = async (cmd, args, cwd) => {
      calls.push({ cmd, args, cwd });
      if (args[0] === "fetch") {
        return {
          stdout: "",
          stderr: fetchExit === 0 ? "" : "fatal: unable to access token-123",
          exitCode: fetchExit,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    return new GitWorktreeManager(config, logger, runner, worktreeDir);
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-base-test-"));
    worktreeDir = path.join(tmpDir, "worktrees");
    const targetRepoPath = path.join(tmpDir, "repo");
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(targetRepoPath, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    calls = [];
    warnings = [];
    infos = [];

    config = {
      targetRepoPath,
      stateDir,
      baseBranch: "main",
      sonarToken: "token-123",
    } as unknown as Config;

    logger = {
      infoLegacy: (m: string) => infos.push(m),
      warnLegacy: (m: string) => warnings.push(m),
      errorLegacy: () => {},
      debugLegacy: () => {},
    } as unknown as Logger;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("fetches origin/<base> before worktree add and branches from it", async () => {
    const manager = makeManager(0);
    const wt = await manager.createWorktree("fix-1");

    const fetchIdx = calls.findIndex((c) => c.args[0] === "fetch");
    const addIdx = calls.findIndex((c) => c.args[0] === "worktree" && c.args[1] === "add");
    expect(fetchIdx).toBeGreaterThanOrEqual(0);
    expect(addIdx).toBeGreaterThan(fetchIdx);
    expect(calls[fetchIdx].args).toEqual(["fetch", "origin", "main"]);
    expect(calls[fetchIdx].cwd).toBe(config.targetRepoPath);
    expect(calls[addIdx].args).toEqual(["worktree", "add", "--no-track", "-b", "fix-1", wt, "origin/main"]);
    expect(calls[addIdx].cwd).toBe(config.targetRepoPath);
    expect(infos).toContain("base_updated: origin/main");
  });

  it("throws on a failed fetch, redacts stderr and never calls worktree add", async () => {
    const manager = makeManager(128);
    await expect(manager.createWorktree("fix-2")).rejects.toThrow(/^git fetch failed: /);
    await expect(manager.createWorktree("fix-2")).rejects.not.toThrow(/token-123/);

    expect(calls.some((c) => c.args[0] === "worktree" && c.args[1] === "add")).toBe(false);
    expect(warnings.some((w) => w.startsWith("base_fetch_failed: ") && !w.includes("token-123"))).toBe(true);
  });
});
