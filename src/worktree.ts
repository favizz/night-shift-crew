import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox, InMemoryTraceSink } from "@future-agi/omega-core";
import { Config, redactSecrets } from "./config.js";
import { Logger } from "./logger.js";
import { ModelChain, DEFAULT_MODEL_CHAIN, isQuotaError, parseModelEntry, quotaResetFor, NoModelAvailableError, FailureBreaker } from "./models.js";
import { SonarIssue } from "./sonarqube.js";
import { getFilePathFromComponent } from "./sonar-path.js";
import type { FixCandidate } from "./acceptance.js";

const execFileAsync = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** The whole change a pull request would merge. */
export interface PrChange {
  files: string[];
  linesChanged: number;
  unifiedDiff: string;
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
  private failureBreaker = new FailureBreaker();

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

    await this.fetchOrigin(this.config.baseBranch);

    const result = await this.runner(
      "git",
      ["worktree", "add", "--no-track", "-b", branchName, worktreePath, `origin/${this.config.baseBranch}`],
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

    this.linkNodeModules(worktreePath);

    return worktreePath;
  }

  private async fetchOrigin(...branches: string[]): Promise<void> {
    const fetchRes = await this.runner("git", ["fetch", "origin", ...branches], this.config.targetRepoPath);
    if (fetchRes.exitCode !== 0) {
      const fetchErr = redactSecrets(fetchRes.stderr || fetchRes.stdout, this.config);
      this.logger.warnLegacy(`base_fetch_failed: ${fetchErr}`);
      throw new Error("git fetch failed: " + fetchErr);
    }
    this.logger.infoLegacy(`base_updated: origin/${this.config.baseBranch}`);
  }

  private linkNodeModules(worktreePath: string): void {
    const targetNodeModules = path.join(this.config.targetRepoPath, "node_modules");
    const worktreeNodeModules = path.join(worktreePath, "node_modules");

    if (fs.existsSync(targetNodeModules) && !fs.existsSync(worktreeNodeModules)) {
      this.logger.infoLegacy(`Symlinking node_modules from target repo to worktree...`);
      fs.symlinkSync(targetNodeModules, worktreeNodeModules, "dir");
    }
  }

  /** The commit origin/<base> points at, after fetching it. */
  public async fetchBaseSha(): Promise<string> {
    await this.fetchOrigin(this.config.baseBranch);
    const result = await this.runner("git", ["rev-parse", `origin/${this.config.baseBranch}`], this.config.targetRepoPath);
    return result.stdout.trim();
  }

  /**
   * A detached worktree at a pull request's head with the current origin/<base> merged into it. The
   * merge stays local. `conflicts` names the files that could not be merged.
   */
  public async createPrWorktree(
    prNumber: number,
    branchName: string,
    headSha: string
  ): Promise<{ path: string; conflicts: string[] }> {
    const worktreePath = this.getWorktreePath(`shepherd-pr-${prNumber}`);
    if (fs.existsSync(worktreePath)) await this.removeWorktree(worktreePath);
    await this.runner("git", ["worktree", "prune"], this.config.targetRepoPath);
    await this.fetchOrigin(this.config.baseBranch, branchName);

    const added = await this.runner("git", ["worktree", "add", "--detach", worktreePath, headSha], this.config.targetRepoPath);
    if (added.exitCode !== 0) {
      throw new Error("git worktree add failed: " + redactSecrets(added.stderr || added.stdout, this.config));
    }
    this.linkNodeModules(worktreePath);

    const merge = await this.runner(
      "git",
      ["-c", "user.name=Night Shift Crew", "-c", "user.email=night-shift@localhost", "merge", "--no-edit", `origin/${this.config.baseBranch}`],
      worktreePath
    );
    if (merge.exitCode === 0) return { path: worktreePath, conflicts: [] };

    const unmerged = await this.runner("git", ["diff", "--name-only", "--diff-filter=U"], worktreePath);
    const conflicts = unmerged.stdout.split("\n").filter(Boolean);
    if (conflicts.length === 0) {
      throw new Error("git merge failed: " + redactSecrets(merge.stderr || merge.stdout, this.config));
    }
    return { path: worktreePath, conflicts };
  }

  /** A detached worktree at the freshly fetched origin/<base>. */
  public async createBaseWorktree(name: string): Promise<string> {
    const worktreePath = this.getWorktreePath(name);
    if (fs.existsSync(worktreePath)) await this.removeWorktree(worktreePath);
    await this.runner("git", ["worktree", "prune"], this.config.targetRepoPath);
    await this.fetchOrigin(this.config.baseBranch);

    const added = await this.runner(
      "git",
      ["worktree", "add", "--detach", worktreePath, `origin/${this.config.baseBranch}`],
      this.config.targetRepoPath
    );
    if (added.exitCode !== 0) {
      throw new Error("git worktree add failed: " + redactSecrets(added.stderr || added.stdout, this.config));
    }
    this.linkNodeModules(worktreePath);
    return worktreePath;
  }

  /**
   * `git revert` one commit on top of origin/<base> and push the result as `branchName`. Returns the
   * head of that branch. The branch is the crew's own, so what an interrupted attempt pushed is replaced.
   */
  public async pushRevertBranch(branchName: string, commitSha: string): Promise<string> {
    const worktreePath = await this.createBaseWorktree(branchName);
    try {
      const reverted = await this.runner("git", ["revert", "--no-edit", commitSha], worktreePath);
      if (reverted.exitCode !== 0) {
        throw new Error(`git revert of ${commitSha} failed: ` + redactSecrets(reverted.stderr || reverted.stdout, this.config));
      }
      const headSha = await this.getHeadCommitSha(worktreePath);
      const pushed = await this.runner("git", ["push", "--force", "origin", `HEAD:refs/heads/${branchName}`], worktreePath);
      if (pushed.exitCode !== 0) {
        throw new Error("git push failed: " + redactSecrets(pushed.stderr, this.config));
      }
      return headSha;
    } finally {
      await this.removeWorktree(worktreePath);
    }
  }

  public async resetWorktree(worktreePath: string): Promise<void> {
    await this.runner("git", ["checkout", "--", "."], worktreePath);
    await this.runner("git", ["clean", "-fd", "-e", "node_modules"], worktreePath);
  }

  public async runTirionFix(worktreePath: string, issue: SonarIssue, extraTask?: string): Promise<boolean> {
    const task = [
      `Fix only this one SonarQube issue at ${this.issueFilePath(issue)}:${issue.line}.`,
      `Edit only lines near line ${issue.line} (within 10 lines).`,
      `Do not reformat, rename, or touch any other code. Make the smallest possible change.`,
      `- Rule: ${issue.rule}`,
      `- Description: ${issue.message}`,
      `First call the SonarQube MCP tool show_rule with rule key ${issue.rule} and follow its "How to fix" guidance. You may also use search_sonar_issues_in_projects to see the issue in context. You cannot change issue statuses; fix the code.`,
      extraTask || "",
      `To check your change, run: CI=true ${this.config.testCommand}. That is the project's full test suite; it must pass. A source file has no tests of its own, so do not pass the source file to the test runner. Never run a command in watch mode.`,
      this.config.typecheckCommand?.trim()
        ? `Your change must also type-check, because passing tests are not enough: run ${this.config.typecheckCommand.trim()}. It must report no errors.`
        : "",
      `When done, stop.`
    ]
      .filter(Boolean)
      .join("\n");

    const reply = await this.runTirionSession(worktreePath, {
      role: "fixer",
      subject: `issue ${issue.key}`,
      task,
      args: ["--format", "result-json", "--timeout", "600", "--access", "workspace"],
      env: { SONAR_TOKEN: this.config.sonarToken },
    });
    return reply !== null;
  }

  /**
   * A second, separate Tirion session in Ask mode, which cannot edit. Returns what it answered, or
   * null when it could not run. It gets SONAR_TOKEN like the fixer, because a required SonarQube MCP
   * server stops a session from starting without it. The answer can reach a pull request comment, so
   * secrets are redacted from it.
   */
  public async runTirionReview(worktreePath: string, prompt: string, subject: string): Promise<string | null> {
    const reply = await this.runTirionSession(worktreePath, {
      role: "reviewer",
      subject,
      task: prompt,
      args: ["--mode", "ask", "--timeout", "600"],
      env: { SONAR_TOKEN: this.config.sonarToken },
    });
    return reply === null ? null : redactSecrets(reply, this.config);
  }

  /** Run one Tirion session, moving down the model chain on quota errors and repeated failures. */
  private async runTirionSession(
    worktreePath: string,
    session: {
      role: "fixer" | "reviewer";
      subject: string;
      task: string;
      args: string[];
      env: Record<string, string>;
    }
  ): Promise<string | null> {
    const { role, subject, task } = session;
    let attempts = 0;
    while (attempts < 10) {
      const model = this.modelChain.current();
      if (!model) {
        const earliest = this.modelChain.earliestReset();
        const earliestIso = earliest ? earliest.toISOString() : "unknown";
        this.logger.warnLegacy(`model_none: all models out of quota until ${earliestIso}`);
        throw new NoModelAvailableError(earliest);
      }
      const { provider, model: modelId } = parseModelEntry(model, process.env.MODEL_PROVIDER || "google");

      attempts++;
      this.logger.infoLegacy(`model_use: ${provider}/${modelId} for ${role === "fixer" ? "" : "review of "}${subject}`);

      this.logger.infoLegacy(`Invoking Omega subagent Tirion ${role} on worktree ${worktreePath} for ${subject}...`);

      const trace = new InMemoryTraceSink();
      const profile = createShellSubagentProfile({
        id: "tirion",
        name: `Tirion ${role}`,
        command: process.env.TIRION_BIN ?? `${process.env.HOME}/.local/bin/tirion`,
        args: ["--build-base-model", modelId, "--prompt", "-", ...session.args, "-C", worktreePath],
        env: {
          HOME: process.env.HOME || "",
          PATH: process.env.PATH || "",
          // Claude Code finds its sign-in in the macOS Keychain only with the user's identity.
          USER: process.env.USER || "",
          LOGNAME: process.env.LOGNAME || "",
          TIRION_BUILD_PROVIDER_PROFILE: provider,
          TIRION_BUILD_BASE_MODEL: modelId,
          // Ask mode has a model role of its own; keep it on the chain's model.
          TIRION_ASK_BASE_MODEL: modelId,
          ...session.env,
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
        parent: { agentId: role }
      });

      if (result.status !== "succeeded") {
        const errorText = (result.stdout || "") + "\n" + (result.stderr || "");
        if (isQuotaError(errorText)) {
          const reset = quotaResetFor(provider, new Date(), errorText);
          this.modelChain.markExhausted(model, reset);
          this.logger.warnLegacy(`model_exhausted: ${model} until ${reset.toISOString()}`);
          continue;
        }

        if (this.failureBreaker.record(model, false)) {
          const pausedUntil = new Date(Date.now() + 30 * 60 * 1000);
          this.modelChain.markExhausted(model, pausedUntil);
          this.logger.warnLegacy(`model_paused: ${model} after 3 failures in a row, retrying at ${pausedUntil.toISOString()}`);
          continue;
        }

        const why = `${result.stderr || ""}\n${result.stdout || ""}`
          .split("\n")
          .filter((l) => /error|failed|denied|not signed in|tirion:/i.test(l))
          .slice(-4)
          .join(" | ")
          .slice(0, 600);
        this.logger.warnLegacy(`Tirion ${role} failed for ${subject}. Status: ${result.status}. ${redactSecrets(why, this.config)}`);
        return null;
      }

      this.failureBreaker.record(model, true);
      this.logger.infoLegacy(`Tirion ${role} completed successfully for ${subject}.`);
      this.logger.debugLegacy(`Trace: ${JSON.stringify(trace.events)}`);
      return result.stdout ?? "";
    }
    return null;
  }

  /** Every commit since the base branch, as one diff. Null when git cannot tell. */
  public async getPrChange(worktreePath: string): Promise<PrChange | null> {
    const range = `origin/${this.config.baseBranch}...HEAD`;
    const numstat = await this.runner("git", ["diff", "--no-renames", "--numstat", range], worktreePath);
    const full = await this.runner("git", ["diff", "--no-renames", "--no-ext-diff", range], worktreePath);
    if (numstat.exitCode !== 0 || full.exitCode !== 0) return null;
    const files: string[] = [];
    let linesChanged = 0;
    for (const line of numstat.stdout.split("\n")) {
      const [added, deleted, file] = line.split("\t");
      if (file === undefined) continue;
      files.push(file);
      linesChanged += (Number.parseInt(added, 10) || 0) + (Number.parseInt(deleted, 10) || 0);
    }
    return { files, linesChanged, unifiedDiff: redactSecrets(full.stdout, this.config) };
  }

  /** The lcov report of the tests for one file, or null when there is no coverage command or no report. */
  public async coverageForFile(worktreePath: string, file: string): Promise<string | null> {
    const command = this.config.coverageCommand?.trim();
    if (!command) return null;
    const reportsDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-coverage-"));
    try {
      const [cmd, ...args] = command.split(/\s+/);
      this.logger.infoLegacy(`Collecting coverage of ${file} in worktree ${worktreePath}...`);
      const result = await this.runner(
        cmd,
        [...args, `--coverage.reportsDirectory=${reportsDir}`, `--coverage.include=${file}`],
        worktreePath,
        { CI: "true" }
      );
      const report = path.join(reportsDir, "lcov.info");
      if (!fs.existsSync(report)) {
        this.logger.warnLegacy(`coverage_missing: no report for ${file} (exit code ${result.exitCode})`);
        return null;
      }
      return fs.readFileSync(report, "utf8");
    } finally {
      fs.rmSync(reportsDir, { recursive: true, force: true });
    }
  }

  /** Measure what Tirion changed, without changing anything. */
  public async getCandidate(worktreePath: string): Promise<FixCandidate> {
    await this.runner("git", ["add", "-N", "."], worktreePath);
    const numstat = await this.runner("git", ["diff", "--numstat"], worktreePath);
    const full = await this.runner("git", ["diff", "-U0"], worktreePath);
    let linesChanged = 0;
    let filesChanged = 0;
    for (const line of numstat.stdout.split("\n")) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      filesChanged++;
      linesChanged += (Number.parseInt(parts[0], 10) || 0) + (Number.parseInt(parts[1], 10) || 0);
    }
    return { linesChanged, filesChanged, unifiedDiff: full.stdout };
  }

  public async runTests(worktreePath: string): Promise<boolean> {
    return (await this.runTestsDetailed(worktreePath)).ok;
  }

  /**
   * Type-check the target, when it has a command. On a type error returns the first error lines
   * (secrets redacted) and logs `typecheck_failed: <first error line>`; null when it passes or there is none.
   */
  private async runTypecheck(worktreePath: string): Promise<{ ok: false; detail: string } | null> {
    const command = this.config.typecheckCommand?.trim();
    if (!command) return null;
    this.logger.infoLegacy(`Type-checking worktree ${worktreePath}...`);
    const [cmd, ...args] = command.split(/\s+/);
    const result = await this.runner(cmd, args, worktreePath, { ...process.env, CI: "true" });
    if (result.exitCode === 0) return null;
    const lines = `${result.stdout}\n${result.stderr}`
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() && !/ExperimentalWarning|--trace-warnings/.test(l));
    const errors = lines.filter((l) => /\berror TS\d+/.test(l));
    const first = (errors.length > 0 ? errors : lines).slice(0, 3);
    const firstLine = redactSecrets(first[0] ?? `exit code ${result.exitCode}`, this.config).trim();
    this.logger.warnLegacy(`typecheck_failed: ${firstLine}`);
    const detail = redactSecrets(`type check failed (exit code ${result.exitCode}): ${first.join("\n")}`, this.config);
    return { ok: false, detail };
  }

  /**
   * Type-check, then run the target's tests; on failure return the last useful output lines (no Node
   * warnings, secrets redacted). `typecheck` is set when the failure is a type error.
   */
  public async runTestsDetailed(worktreePath: string): Promise<{ ok: boolean; detail?: string; typecheck?: boolean }> {
    const typeError = await this.runTypecheck(worktreePath);
    if (typeError) return { ...typeError, typecheck: true };
    this.logger.infoLegacy(`Running tests in worktree ${worktreePath}...`);
    const [cmd, ...args] = this.config.testCommand.split(" ");
    const result = await this.runner(cmd, args, worktreePath, { ...process.env, CI: "true" });
    if (result.exitCode === 0) {
      this.logger.infoLegacy(`Tests passed successfully in worktree ${worktreePath}.`);
      return { ok: true };
    }
    const useful = `${result.stdout}\n${result.stderr}`
      .split("\n")
      .filter((l) => l.trim() && !/ExperimentalWarning|--trace-warnings/.test(l))
      .slice(-15)
      .join("\n");
    const detail = redactSecrets(`exit code ${result.exitCode}: ${useful}`, this.config);
    this.logger.warnLegacy(`Tests failed with ${detail}`);
    return { ok: false, detail };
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
      throw new Error("git push failed: " + redactSecrets(pushRes.stderr, this.config));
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
