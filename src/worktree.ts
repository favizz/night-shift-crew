import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox, InMemoryTraceSink } from "@future-agi/omega-core";
import { Config, redactSecrets } from "./config.js";
import { Logger } from "./logger.js";
import { ModelChain, DEFAULT_MODEL_CHAIN, isQuotaError, nextQuotaReset, NoModelAvailableError } from "./models.js";
import { SonarIssue } from "./sonarqube.js";
import { getFilePathFromComponent } from "./sonar-path.js";
import { isNoOpDiff } from "./noop.js";

// ... (other imports)

const execFileAsync = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv
) => Promise<CommandResult>;

export const defaultCommandRunner: CommandRunner = async (
  cmd: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv
): Promise<CommandResult> => {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error: unknown) {
    const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      stdout: err.stdout || "",
      stderr: err.stderr || err.message || "",
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
};

export class GitWorktreeManager {
  private config: Config;
  private logger: Logger;
  private runner: CommandRunner;
  private baseWorktreeDir: string;
  public modelChain: ModelChain;

  constructor(
    config: Config,
    logger: Logger,
    runner: CommandRunner = defaultCommandRunner,
    customWorktreeDir?: string
  ) {
    this.config = config;
    this.logger = logger;
    this.runner = runner;
    this.modelChain = new ModelChain(
      process.env.MODEL_CHAIN ? process.env.MODEL_CHAIN.split(",").map(s => s.trim()).filter(Boolean) : DEFAULT_MODEL_CHAIN,
      process.env.MODELS_STATE_FILE || path.join(config.stateDir, "models.json")
    );
    this.baseWorktreeDir =
      customWorktreeDir || path.join(config.targetRepoPath, ".worktrees");

    if (!fs.existsSync(this.baseWorktreeDir)) {
      fs.mkdirSync(this.baseWorktreeDir, { recursive: true });
    }
  }

  public issueFilePath(issue: SonarIssue): string {
    return getFilePathFromComponent(issue.component);
  }

  public getWorktreePath(branchName: string): string {
    const sanitized = branchName.replace(/[^a-zA-Z0-9-_]/g, "_");
    return path.join(this.baseWorktreeDir, sanitized);
  }

  public async createWorktree(branchName: string): Promise<string> {
    const worktreePath = this.getWorktreePath(branchName);

    if (fs.existsSync(worktreePath)) {
      this.logger.warnLegacy(`Worktree directory already exists at ${worktreePath}. Removing...`);
      await this.removeWorktree(worktreePath, branchName);
    }

    this.logger.infoLegacy(`Creating git worktree at ${worktreePath} with branch ${branchName}...`);

    const result = await this.runner(
      "git",
      ["worktree", "add", "-b", branchName, worktreePath, this.config.baseBranch],
      this.config.targetRepoPath
    );

    if (result.exitCode !== 0) {
      const err = redactSecrets(result.stderr || result.stdout, this.config);
      this.logger.warnLegacy(`git worktree add returned exitCode ${result.exitCode}: ${err}`);
      // If worktree add fails (e.g. branch already exists), fallback checkout
      if (!fs.existsSync(worktreePath)) {
        fs.mkdirSync(worktreePath, { recursive: true });
      }
    }

    const targetNodeModules = path.join(this.config.targetRepoPath, "node_modules");
    const worktreeNodeModules = path.join(worktreePath, "node_modules");

    if (fs.existsSync(targetNodeModules) && !fs.existsSync(worktreeNodeModules)) {
      this.logger.infoLegacy(`Symlinking node_modules from target repo to worktree...`);
      fs.symlinkSync(targetNodeModules, worktreeNodeModules, "dir");
    }

    return worktreePath;
  }

  public async resetWorktree(worktreePath: string): Promise<void> {
    await this.runner("git", ["checkout", "--", "."], worktreePath);
    await this.runner("git", ["clean", "-fd", "-e", "node_modules"], worktreePath);
  }

  public async runTirionFix(worktreePath: string, issue: SonarIssue, extraTask?: string): Promise<boolean> {
    const provider = process.env.MODEL_PROVIDER || "google";
    let attempts = 0;
    while (attempts < 10) {
      const model = this.modelChain.current();
      if (!model) {
        const earliest = this.modelChain.earliestReset();
        const earliestIso = earliest ? earliest.toISOString() : "unknown";
        this.logger.warnLegacy(`model_none: all models out of quota until ${earliestIso}`);
        throw new NoModelAvailableError(earliest);
      }

      attempts++;
      this.logger.infoLegacy(`model_use: ${provider}/${model} for issue ${issue.key}`);

      const task = [
        `Fix only this one SonarQube issue at ${this.issueFilePath(issue)}:${issue.line}.`,
        `Edit only lines near line ${issue.line} (within 10 lines).`,
        `Do not reformat, rename, or touch any other code. Make the smallest possible change.`,
        `- Rule: ${issue.rule}`,
        `- Description: ${issue.message}`,
        extraTask || "",
        `To check your change, run only: CI=true ${this.config.testCommand} ${this.issueFilePath(issue)}. Never run a command in watch mode.`,
        `When done, stop.`
      ]
        .filter(Boolean)
        .join("\n");

      this.logger.infoLegacy(`Invoking Omega subagent Tirion fixer on worktree ${worktreePath} for issue ${issue.key}...`);

      const trace = new InMemoryTraceSink();
      const profile = createShellSubagentProfile({
        id: "tirion",
        name: "Tirion fixer",
        command: process.env.TIRION_BIN ?? `${process.env.HOME}/.local/bin/tirion`,
        args: [
          "--build-provider-profile", provider,
          "--build-base-model", model,
          "--prompt", "-", "--format", "result-json", "--timeout", "600", "--access", "workspace", "-C", worktreePath
        ],
        env: {
          HOME: process.env.HOME || "",
          PATH: process.env.PATH || "",
          TIRION_BUILD_PROVIDER_PROFILE: provider,
          TIRION_BUILD_BASE_MODEL: model,
          SONAR_TOKEN: this.config.sonarToken,
          CI: "true",
        },
        timeoutMs: 900000
      });

      const runner = new CommandSubagentRunner();
      const result = await runner.run({
        task,
        profile,
        sandbox: new LocalSandbox({ mode: "local", root: worktreePath, inheritEnv: false }),
        trace,
        parent: { agentId: "fixer" }
      });

      if (result.status !== "succeeded") {
        const errorText = (result.stdout || "") + "\n" + (result.stderr || "");
        if (isQuotaError(errorText)) {
          const reset = nextQuotaReset(new Date());
          this.modelChain.markExhausted(model, reset);
          this.logger.warnLegacy(`model_exhausted: ${model} until ${reset.toISOString()}`);
          continue;
        }

        this.logger.warnLegacy(`Tirion fixer failed for issue ${issue.key}. Status: ${result.status}`);
        return false;
      }

      const diffResult = await this.runner("git", ["diff", "--numstat"], worktreePath);
      const statusResult = await this.runner("git", ["status", "--porcelain"], worktreePath);
      const lines = diffResult.stdout.trim().split("\n");
      const statusLines = statusResult.stdout.trim().split("\n");
      let added = 0;
      let removed = 0;
      
      let untrackedFiles = 0;
      for (const line of statusLines) {
        if (line.startsWith("??")) {
          untrackedFiles++;
        }
      }

      let filesChanged = lines.length + untrackedFiles;
      if (lines.length === 1 && lines[0] === "") filesChanged = untrackedFiles;

      for (const line of lines) {
        const parts = line.split("\t");
        if (parts.length >= 2) {
          added += Number.parseInt(parts[0], 10) || 0;
          removed += Number.parseInt(parts[1], 10) || 0;
        }
      }

      if (added + removed > this.config.maxDiffLines || filesChanged > 1) {
        this.logger.warnLegacy(`Fix too large: ${added + removed} lines changed in ${filesChanged} files. Reverting.`);
        await this.runner("git", ["checkout", "--", "."], worktreePath);
        await this.runner("git", ["clean", "-fd", "-e", "node_modules"], worktreePath);
        return false;
      }

      const diffResultFull = await this.runner("git", ["diff", "-U0"], worktreePath);
      if (isNoOpDiff(diffResultFull.stdout)) {
        this.logger.warnLegacy(`rejected_no_op: issue ${issue.key} only added comments, braces or empty conditions`);
        await this.runner("git", ["checkout", "--", "."], worktreePath);
        await this.runner("git", ["clean", "-fd", "-e", "node_modules"], worktreePath);
        return false;
      }

      this.logger.infoLegacy(`Tirion fixer completed successfully for issue ${issue.key}.`);
      this.logger.debugLegacy(`Trace: ${JSON.stringify(trace.events)}`);
      return true;
    }
    return false;
  }

  public async runTests(worktreePath: string): Promise<boolean> {
    this.logger.infoLegacy(`Running tests in worktree ${worktreePath}...`);

    const parts = this.config.testCommand.split(" ");
    const cmd = parts[0];
    const args = parts.slice(1);

    const result = await this.runner(cmd, args, worktreePath, { ...process.env, CI: "true" });

    if (result.exitCode !== 0) {
      const safeErr = redactSecrets(result.stderr || result.stdout, this.config);
      this.logger.warnLegacy(`Tests failed with exit code ${result.exitCode}: ${safeErr}`);
      return false;
    }

    this.logger.infoLegacy(`Tests passed successfully in worktree ${worktreePath}.`);
    return true;
  }

  public async getHeadCommitSha(worktreePath: string): Promise<string> {
    const result = await this.runner("git", ["rev-parse", "HEAD"], worktreePath);
    return result.stdout.trim();
  }

  public async commitAndPush(
    worktreePath: string,
    branchName: string,
    commitMessage: string
  ): Promise<boolean> {
    this.logger.infoLegacy(`Committing changes in ${worktreePath}...`);

    await this.runner("git", ["add", "-A", "--", ".", ":!node_modules"], worktreePath);

    const commitRes = await this.runner(
      "git",
      ["commit", "-m", commitMessage],
      worktreePath
    );

    if (commitRes.exitCode !== 0) {
      this.logger.warnLegacy(`git commit returned code ${commitRes.exitCode}: ${commitRes.stderr}`);
    }

    this.logger.infoLegacy(`Pushing branch ${branchName} to origin...`);
    const pushRes = await this.runner(
      "git",
      ["push", "-u", "origin", branchName],
      worktreePath
    );

    if (pushRes.exitCode !== 0) {
      this.logger.warnLegacy(`git push returned code ${pushRes.exitCode}: ${pushRes.stderr}`);
    }

    return true;
  }

  public async removeWorktree(worktreePath: string, branchName?: string): Promise<void> {
    this.logger.infoLegacy(`Cleaning up worktree at ${worktreePath}...`);

    try {
      await this.runner(
        "git",
        ["worktree", "remove", "--force", worktreePath],
        this.config.targetRepoPath
      );
    } catch {
      // Ignore if git worktree remove failed
    }

    if (fs.existsSync(worktreePath)) {
      try {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warnLegacy(`Failed to remove worktree folder: ${msg}`);
      }
    }

    if (branchName) {
      await this.runner(
        "git",
        ["branch", "-D", branchName],
        this.config.targetRepoPath
      );
    }
  }
}
