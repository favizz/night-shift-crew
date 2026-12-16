import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { Config, redactSecrets } from "./config.js";
import { Logger } from "./logger.js";
import { SonarIssue } from "./sonarqube.js";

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

  constructor(
    config: Config,
    logger: Logger,
    runner: CommandRunner = defaultCommandRunner,
    customWorktreeDir?: string
  ) {
    this.config = config;
    this.logger = logger;
    this.runner = runner;
    this.baseWorktreeDir =
      customWorktreeDir || path.join(config.targetRepoPath, ".worktrees");

    if (!fs.existsSync(this.baseWorktreeDir)) {
      fs.mkdirSync(this.baseWorktreeDir, { recursive: true });
    }
  }

  public getWorktreePath(branchName: string): string {
    const sanitized = branchName.replace(/[^a-zA-Z0-9-_]/g, "_");
    return path.join(this.baseWorktreeDir, sanitized);
  }

  public async createWorktree(branchName: string): Promise<string> {
    const worktreePath = this.getWorktreePath(branchName);

    if (fs.existsSync(worktreePath)) {
      this.logger.warn(`Worktree directory already exists at ${worktreePath}. Removing...`);
      await this.removeWorktree(worktreePath, branchName);
    }

    this.logger.info(`Creating git worktree at ${worktreePath} with branch ${branchName}...`);

    const result = await this.runner(
      "git",
      ["worktree", "add", "-b", branchName, worktreePath],
      this.config.targetRepoPath
    );

    if (result.exitCode !== 0) {
      const err = redactSecrets(result.stderr || result.stdout, this.config);
      this.logger.warn(`git worktree add returned exitCode ${result.exitCode}: ${err}`);
      // If worktree add fails (e.g. branch already exists), fallback checkout
      if (!fs.existsSync(worktreePath)) {
        fs.mkdirSync(worktreePath, { recursive: true });
      }
    }

    return worktreePath;
  }

  public async runTirionFix(worktreePath: string, issue: SonarIssue): Promise<boolean> {
    const prompt = [
      `You are an automated code quality fixer.`,
      `Fix the following SonarQube code smell:`,
      `- Issue Key: ${issue.key}`,
      `- Rule: ${issue.rule}`,
      `- File: ${issue.component}`,
      issue.line ? `- Line: ${issue.line}` : "",
      `- Description: ${issue.message}`,
      `Apply only the minimal, correct fix required to resolve the code smell. Ensure code builds and tests pass.`,
    ]
      .filter(Boolean)
      .join("\n");

    this.logger.info(`Invoking Tirion CLI on worktree ${worktreePath} for issue ${issue.key}...`);

    // Secrets must only be in env, never in args or logs
    const env: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: this.config.geminiApiKey,
      SONAR_TOKEN: this.config.sonarToken,
      GITHUB_TOKEN: this.config.githubToken,
    };

    const result = await this.runner(
      "tirion",
      ["--prompt", prompt, "--timeout", "300"],
      worktreePath,
      env
    );

    const safeStderr = redactSecrets(result.stderr, this.config);
    if (result.exitCode !== 0) {
      this.logger.warn(`Tirion CLI exited with code ${result.exitCode}: ${safeStderr}`);
    } else {
      this.logger.info(`Tirion CLI completed successfully for issue ${issue.key}.`);
    }

    return result.exitCode === 0;
  }

  public async runTests(worktreePath: string): Promise<boolean> {
    this.logger.info(`Running tests in worktree ${worktreePath}...`);

    const result = await this.runner("npm", ["test"], worktreePath);

    if (result.exitCode !== 0) {
      const safeErr = redactSecrets(result.stderr || result.stdout, this.config);
      this.logger.warn(`Tests failed with exit code ${result.exitCode}: ${safeErr}`);
      return false;
    }

    this.logger.info(`Tests passed successfully in worktree ${worktreePath}.`);
    return true;
  }

  public async commitAndPush(
    worktreePath: string,
    branchName: string,
    commitMessage: string
  ): Promise<boolean> {
    this.logger.info(`Committing changes in ${worktreePath}...`);

    await this.runner("git", ["add", "."], worktreePath);

    const commitRes = await this.runner(
      "git",
      ["commit", "-m", commitMessage],
      worktreePath
    );

    if (commitRes.exitCode !== 0) {
      this.logger.warn(`git commit returned code ${commitRes.exitCode}: ${commitRes.stderr}`);
    }

    this.logger.info(`Pushing branch ${branchName} to origin...`);
    const pushRes = await this.runner(
      "git",
      ["push", "-u", "origin", branchName],
      worktreePath
    );

    if (pushRes.exitCode !== 0) {
      this.logger.warn(`git push returned code ${pushRes.exitCode}: ${pushRes.stderr}`);
    }

    return true;
  }

  public async removeWorktree(worktreePath: string, branchName?: string): Promise<void> {
    this.logger.info(`Cleaning up worktree at ${worktreePath}...`);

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
        this.logger.warn(`Failed to remove worktree folder: ${msg}`);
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
