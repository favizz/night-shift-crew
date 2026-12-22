import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner, GitWorktreeManager } from "../src/worktree.js";
import { loadConfig } from "../src/config.js";
import { sweepEnv } from "../src/night.js";

const sessions: any[] = [];
let reply = "VERDICT: CORRECT";
vi.mock("@future-agi/omega-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@future-agi/omega-core")>()),
  CommandSubagentRunner: class {
    async run(opts: any) {
      sessions.push(opts);
      return { status: "succeeded", stdout: reply, stderr: "" };
    }
  },
}));

const logger = { infoLegacy: () => {}, warnLegacy: () => {}, errorLegacy: () => {}, debugLegacy: () => {} } as any;
let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-evidence-"));
  sessions.length = 0;
  reply = "VERDICT: CORRECT";
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const manager = (runner: CommandRunner, coverageCommand?: string) =>
  new GitWorktreeManager(
    { targetRepoPath: tmpDir, stateDir: tmpDir, baseBranch: "main", sonarToken: "secret-token", coverageCommand } as any,
    logger,
    runner,
    path.join(tmpDir, "worktrees")
  );

const ok = { stdout: "", stderr: "", exitCode: 0 };
const reportsDirOf = (args: string[]) =>
  args.find((a) => a.startsWith("--coverage.reportsDirectory="))!.split("=")[1];

describe("coverageForFile", () => {
  it("runs the command for one file with a fresh report directory and returns the lcov text", async () => {
    const calls: { cmd: string; args: string[]; cwd?: string }[] = [];
    const runner: CommandRunner = async (cmd, args, cwd) => {
      calls.push({ cmd, args, cwd });
      fs.writeFileSync(path.join(reportsDirOf(args), "lcov.info"), "SF:src/a.ts\n");
      return ok;
    };
    const m = manager(runner, "npx vitest run src");

    expect(await m.coverageForFile("/wt", "src/a.ts")).toBe("SF:src/a.ts\n");
    expect(await m.coverageForFile("/wt", "src/a.ts")).toBe("SF:src/a.ts\n");

    expect(calls[0].cmd).toBe("npx");
    expect(calls[0].cwd).toBe("/wt");
    expect(calls[0].args.slice(0, 3)).toEqual(["vitest", "run", "src"]);
    expect(calls[0].args[4]).toBe("--coverage.include=src/a.ts");
    expect(reportsDirOf(calls[0].args)).not.toBe(reportsDirOf(calls[1].args));
    expect(fs.existsSync(reportsDirOf(calls[0].args))).toBe(false);
  });

  it("returns null without a command, and runs nothing", async () => {
    const runner = vi.fn();
    expect(await manager(runner).coverageForFile("/wt", "src/a.ts")).toBeNull();
    expect(runner).not.toHaveBeenCalled();
  });

  it("returns null when no report is written", async () => {
    const runner: CommandRunner = async () => ({ ...ok, exitCode: 1 });
    expect(await manager(runner, "npx vitest run").coverageForFile("/wt", "src/a.ts")).toBeNull();
  });
});

describe("getPrChange", () => {
  it("measures the whole pull request against the base branch", async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      calls.push(args);
      return { ...ok, stdout: args.includes("--numstat") ? "2\t1\tsrc/a.ts\n3\t0\tsrc/b.ts\n" : "the diff" };
    };
    expect(await manager(runner).getPrChange("/wt")).toEqual({
      files: ["src/a.ts", "src/b.ts"],
      linesChanged: 6,
      unifiedDiff: "the diff",
    });
    expect(calls.every((args) => args.at(-1) === "origin/main...HEAD")).toBe(true);
  });

  it("returns null when git fails", async () => {
    const runner: CommandRunner = async () => ({ ...ok, exitCode: 128 });
    expect(await manager(runner).getPrChange("/wt")).toBeNull();
  });
});

describe("runTirionReview", () => {
  const chain = process.env.MODEL_CHAIN;
  afterEach(() => {
    if (chain === undefined) delete process.env.MODEL_CHAIN;
    else process.env.MODEL_CHAIN = chain;
  });

  it("runs a separate Ask session on the fixer's model, without edit access, with SONAR_TOKEN", async () => {
    process.env.MODEL_CHAIN = "claude_code/model-a";
    expect(await manager(vi.fn()).runTirionReview("/wt", "review this", "PR #7")).toBe("VERDICT: CORRECT");

    const { task, profile } = sessions[0];
    expect(task).toBe("review this");
    expect(profile.args).toEqual([
      "--build-base-model", "model-a", "--prompt", "-", "--mode", "ask", "--timeout", "600", "-C", "/wt",
    ]);
    expect(profile.env).toMatchObject({ TIRION_BUILD_PROVIDER_PROFILE: "claude_code", TIRION_ASK_BASE_MODEL: "model-a" });
    expect(profile.env).toHaveProperty("SONAR_TOKEN", "secret-token");
  });

  it("redacts the token from the answer", async () => {
    process.env.MODEL_CHAIN = "claude_code/model-a";
    reply = "VERDICT: WRONG\nFLAW: saw secret-token";
    expect(await manager(vi.fn()).runTirionReview("/wt", "review this", "PR #7")).toBe("VERDICT: WRONG\nFLAW: saw [REDACTED]");
  });
});

describe("coverage command configuration", () => {
  const target = { name: "t", sonarProjectKey: "k", repoFullName: "o/r", targetRepoPath: "/repo", baseBranch: "main", testCommand: "npm test" };

  it("reaches the sweep as COVERAGE_COMMAND, and is cleared for a target without one", () => {
    const base = { COVERAGE_COMMAND: "inherited" };
    expect(sweepEnv({ ...target, coverageCommand: "npx vitest" }, "/state", base).COVERAGE_COMMAND).toBe("npx vitest");
    expect(sweepEnv(target, "/state", base).COVERAGE_COMMAND).toBe("");
  });

  it("is loaded into the config", () => {
    expect(loadConfig({ SONAR_PROJECT_KEY: "k", COVERAGE_COMMAND: "npx vitest" }).coverageCommand).toBe("npx vitest");
    expect(loadConfig({ SONAR_PROJECT_KEY: "k", COVERAGE_COMMAND: "" }).coverageCommand).toBeUndefined();
  });

  it("is set for hono in config/targets.json", () => {
    const targets = JSON.parse(fs.readFileSync("config/targets.json", "utf-8"));
    expect(targets.find((t: any) => t.name === "hono").coverageCommand).toBe(
      "npx vitest run --retry=1 --coverage.enabled=true --coverage.reporter=lcovonly --coverage.thresholds.lines=0 src"
    );
  });
});

describe("type check before the tests", () => {
  const withTypecheck = (runner: CommandRunner, warnings: string[] = []) =>
    new GitWorktreeManager(
      { targetRepoPath: tmpDir, stateDir: tmpDir, baseBranch: "main", sonarToken: "secret-token", testCommand: "npx vitest run", typecheckCommand: "npx tsc --noEmit -p tsconfig.build.json" } as any,
      { ...logger, warnLegacy: (m: string) => warnings.push(m) },
      runner,
      path.join(tmpDir, "worktrees")
    );

  it("runs the type check first, then the tests", async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return ok;
    };
    expect(await withTypecheck(runner).runTestsDetailed("/wt")).toEqual({ ok: true });
    expect(calls).toEqual(["npx tsc --noEmit -p tsconfig.build.json", "npx vitest run"]);
  });

  it("fails on a type error with the first error lines, skips the tests, and logs typecheck_failed", async () => {
    const calls: string[] = [];
    const warnings: string[] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push(cmd);
      return {
        stdout: "src/a.ts(3,5): error TS2741: Property 'x' is missing.\nsrc/b.ts(1,1): error TS2322: bad secret-token\n",
        stderr: "",
        exitCode: 2,
      };
    };
    const result = await withTypecheck(runner, warnings).runTestsDetailed("/wt");
    expect(result.ok).toBe(false);
    expect(result.typecheck).toBe(true);
    expect(result.detail).toContain("error TS2741");
    expect(result.detail).toContain("[REDACTED]");
    expect(result.detail).not.toContain("secret-token");
    expect(calls).toEqual(["npx"]);
    expect(warnings).toContain("typecheck_failed: src/a.ts(3,5): error TS2741: Property 'x' is missing.");
  });

  it("runs only the tests when the target has no type check", async () => {
    const runner = vi.fn().mockResolvedValue(ok);
    const plain = new GitWorktreeManager(
      { targetRepoPath: tmpDir, stateDir: tmpDir, baseBranch: "main", sonarToken: "x", testCommand: "npx vitest run" } as any,
      logger,
      runner,
      path.join(tmpDir, "worktrees")
    );
    await plain.runTestsDetailed("/wt");
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("is told to Tirion in the fixer task", async () => {
    process.env.MODEL_CHAIN = "claude_code/model-a";
    await withTypecheck(vi.fn()).runTirionFix("/wt", { key: "K", rule: "r", line: 1, message: "m", component: "p:src/a.ts" } as any);
    expect(sessions.at(-1).task).toContain("npx tsc --noEmit -p tsconfig.build.json");
    delete process.env.MODEL_CHAIN;
  });
});

describe("type check configuration", () => {
  const target = { name: "t", sonarProjectKey: "k", repoFullName: "o/r", targetRepoPath: "/repo", baseBranch: "main", testCommand: "npm test" };

  it("reaches the sweep as TYPECHECK_COMMAND, always set", () => {
    const base = { TYPECHECK_COMMAND: "inherited" };
    expect(sweepEnv({ ...target, typecheckCommand: "npx tsc --noEmit" }, "/state", base).TYPECHECK_COMMAND).toBe("npx tsc --noEmit");
    expect(sweepEnv(target, "/state", base).TYPECHECK_COMMAND).toBe("");
  });

  it("is loaded into the config, empty meaning none", () => {
    expect(loadConfig({ SONAR_PROJECT_KEY: "k", TYPECHECK_COMMAND: "npx tsc" }).typecheckCommand).toBe("npx tsc");
    expect(loadConfig({ SONAR_PROJECT_KEY: "k", TYPECHECK_COMMAND: "" }).typecheckCommand).toBeUndefined();
  });

  it("is set for hono in config/targets.json", () => {
    const targets = JSON.parse(fs.readFileSync("config/targets.json", "utf-8"));
    expect(targets.find((t: any) => t.name === "hono").typecheckCommand).toBe("npx tsc --noEmit -p tsconfig.build.json");
  });
});
