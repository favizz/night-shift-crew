import {
  runDueOmegaDurableTaskSchedules,
  type OmegaDurableTaskSchedule,
  type OmegaDurableTaskDueRunQueuePort,
  type OmegaDurableTaskSchedulePlan,
  type OmegaDurableTaskDueRunQueueContext,
} from "@future-agi/omega-core";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import * as fs from "fs";
import { nextRunLogPath, Logger } from "./logger.js";
import { acquireLock, releaseLock } from "./lock.js";
import { NetworkGuard } from "./network.js";
import { githubApiUrl } from "./github.js";

interface Target {
  name: string;
  sonarProjectKey: string;
  repoFullName: string;
  targetRepoPath: string;
  baseBranch: string;
  testCommand: string;
  coverageCommand?: string;
  typecheckCommand?: string;
}

interface NightConfig {
  startedAt: string;
  endsAt: string;
}

interface ScheduleState {
  lastRunAt?: string;
}

interface QueueEntry {
  key: string;
  target: string;
  status: "queued" | "running" | "done" | "failed";
  queuedAt: string;
  finishedAt?: string;
  dueAt: string;
}

export class NightScheduler {
  constructor(
    private options: {
      stateDir: string;
      targets: Target[];
      hours: number;
      sweepIntervalMs: number;
      maxIssuesPerSweep: number;
      now: () => Date;
      sleep: (ms: number) => Promise<void>;
      runSweep: (target: Target) => Promise<number>;
      log: (msg: string) => void;
      waitForNetwork?: (deadline: Date) => Promise<boolean>;
      /** The run log a new night writes to; the one the process already logs to. */
      runLogFile?: string;
    }
  ) {}

  async run(newNight: boolean) {
    const lockFile = path.join(this.options.stateDir, "night.lock");
    const lock = acquireLock(lockFile);
    if (!lock.ok) {
      this.options.log(`lock_held: ${lockFile}`);
      return;
    }
    process.on("exit", () => releaseLock(lockFile));
    if (lock.stale !== undefined) {
      this.options.log(`stale_lock: previous night (pid ${lock.stale}) did not exit cleanly; resuming`);
    }

    const nightJsonPath = path.join(this.options.stateDir, "night.json");
    if (newNight && fs.existsSync(nightJsonPath)) {
      fs.unlinkSync(nightJsonPath);
    }

    let night: NightConfig & { runLogFile: string };
    if (fs.existsSync(nightJsonPath)) {
      night = JSON.parse(fs.readFileSync(nightJsonPath, "utf-8"));
      if (new Date(night.endsAt) > this.options.now()) {
        this.options.log(`night_resume: window ends ${night.endsAt}`);
      } else {
        night = this.createNewNight(nightJsonPath);
      }
    } else {
      night = this.createNewNight(nightJsonPath);
    }
    if (night.runLogFile) process.env.RUN_LOG_FILE = night.runLogFile;
    process.env.NIGHT_ENDS_AT = night.endsAt;

    const schedulesPath = path.join(this.options.stateDir, "schedules.json");
    const queuePath = path.join(this.options.stateDir, "night-queue.json");

    while (this.options.now() < new Date(night.endsAt)) {
      const schedules: Record<string, ScheduleState> = fs.existsSync(schedulesPath)
        ? JSON.parse(fs.readFileSync(schedulesPath, "utf-8"))
        : {};
      const queue: QueueEntry[] = fs.existsSync(queuePath) ? JSON.parse(fs.readFileSync(queuePath, "utf-8")) : [];

      const omegaSchedules: OmegaDurableTaskSchedule[] = this.options.targets.map((t) => ({
        scheduleId: `sweep-${t.name}`,
        taskId: `sweep-${t.name}`,
        cadence: "interval",
        intervalMs: this.options.sweepIntervalMs,
        lastRunAt: schedules[`sweep-${t.name}`]?.lastRunAt,
      }));

      const omegaQueue: OmegaDurableTaskDueRunQueuePort = {
        queueDueTask: async (plan: OmegaDurableTaskSchedulePlan, ctx: OmegaDurableTaskDueRunQueueContext) => {
          if (queue.some((q) => q.key === ctx.scheduleRunKey)) return false;
          queue.push({
            key: ctx.scheduleRunKey,
            target: plan.scheduleId.slice("sweep-".length),
            status: "queued",
            queuedAt: this.options.now().toISOString(),
            dueAt: plan.dueState.nextRunAt ?? this.options.now().toISOString(),
          });
          this.saveAtomic(queuePath, queue);
          return true;
        },
      };

      const receipt = await runDueOmegaDurableTaskSchedules({
        schedules: omegaSchedules,
        queue: omegaQueue,
        now: this.options.now().toISOString(),
      });

      this.options.log(`schedule_tick: queued=${receipt.counts.queued} alreadyQueued=${receipt.counts.alreadyQueued}`);

      // Re-read queue for processing
      const currentQueue = JSON.parse(fs.existsSync(queuePath) ? fs.readFileSync(queuePath, "utf-8") : "[]") as QueueEntry[];
      const pending = currentQueue.filter(e => e.status === "queued" || e.status === "running");

      if (pending.length === 0) {
        const endMs = new Date(night.endsAt).getTime();
        let nextMs = endMs;
        const sched = fs.existsSync(schedulesPath)
          ? (JSON.parse(fs.readFileSync(schedulesPath, "utf-8")) as Record<string, ScheduleState>)
          : {};
        for (const t of this.options.targets) {
          const last = sched[`sweep-${t.name}`]?.lastRunAt;
          const due = last ? new Date(last).getTime() + this.options.sweepIntervalMs : this.options.now().getTime();
          if (due < nextMs) nextMs = due;
        }
        this.options.log(`idle: next sweep at ${new Date(nextMs).toISOString()}`);
        const waitMs = Math.max(1000, Math.min(600000, nextMs - this.options.now().getTime()));
        await this.options.sleep(waitMs);
        continue;
      }

      for (const entry of pending) {
        if (this.options.now() >= new Date(night.endsAt)) break;
        if (entry.status === "running") this.options.log(`sweep_resume: ${entry.key}`);
        
        if (this.options.waitForNetwork && !(await this.options.waitForNetwork(new Date(night.endsAt)))) break;
        this.setStatus(queuePath, entry.key, "running");
        this.options.log(`sweep_start: ${entry.target}`);
        
        const target = this.options.targets.find((t) => t.name === entry.target);
        const code = target ? await this.options.runSweep(target) : 1;
        
        this.setStatus(queuePath, entry.key, code === 0 ? "done" : "failed", this.options.now().toISOString());
        this.setLastRunAt(schedulesPath, `sweep-${entry.target}`, entry.dueAt);
        
        this.options.log(`sweep_end: ${entry.target} exit=${code}`);
      }
    }

    const finalQueue = JSON.parse(fs.existsSync(queuePath) ? fs.readFileSync(queuePath, "utf-8") : "[]") as QueueEntry[];
    const done = finalQueue.filter((q) => q.status === "done").length;
    const failed = finalQueue.filter((q) => q.status === "failed").length;
    this.options.log(`night_end: ${done} sweeps done, ${failed} failed`);
  }

  private setStatus(queuePath: string, key: string, status: QueueEntry["status"], finishedAt?: string) {
    const queue = JSON.parse(fs.readFileSync(queuePath, "utf-8")) as QueueEntry[];
    const entry = queue.find(e => e.key === key);
    if (entry) {
      entry.status = status;
      if (finishedAt) entry.finishedAt = finishedAt;
      this.saveAtomic(queuePath, queue);
    }
  }

  private setLastRunAt(schedulesPath: string, key: string, lastRunAt: string) {
    const schedules = JSON.parse(fs.existsSync(schedulesPath) ? fs.readFileSync(schedulesPath, "utf-8") : "{}") as Record<string, ScheduleState>;
    schedules[key] = { lastRunAt };
    this.saveAtomic(schedulesPath, schedules);
  }

  private createNewNight(filePath: string): NightConfig & { runLogFile: string } {
    const endsAt = new Date(this.options.now().getTime() + this.options.hours * 60 * 60 * 1000).toISOString();
    const runLogFile = this.options.runLogFile ?? nextRunLogPath(path.join(process.cwd(), "runs"));
    const night = { startedAt: this.options.now().toISOString(), endsAt, runLogFile };
    this.saveAtomic(filePath, night);
    this.options.log(`night_start: window ends ${endsAt}`);
    return night;
  }

  private saveAtomic(filePath: string, data: any) {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, filePath);
  }
}

/** The environment of one target's sweep. */
export function sweepEnv(target: Target, stateDir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    SONAR_PROJECT_KEY: target.sonarProjectKey,
    REPO_FULL_NAME: target.repoFullName,
    TARGET_REPO_PATH: target.targetRepoPath.replace(/^~/, os.homedir()),
    BASE_BRANCH: target.baseBranch,
    TEST_COMMAND: target.testCommand,
    // Always set, so a target without one never inherits another's.
    COVERAGE_COMMAND: target.coverageCommand ?? "",
    TYPECHECK_COMMAND: target.typecheckCommand ?? "",
    STATE_DIR: path.join(stateDir, target.name),
    MODELS_STATE_FILE: path.join(stateDir, "models.json"),
  };
}

async function runSweep(target: Target): Promise<number> {
  const env = sweepEnv(target, process.env.STATE_DIR || "./state", process.env);
  return new Promise((resolve) => {
    const cp = spawn(process.execPath, [
      "node_modules/tsx/dist/cli.mjs",
      "src/index.ts",
      "--sweep",
      "--max-issues",
      String(process.env.MAX_ISSUES_PER_SWEEP || 3),
    ], {
      cwd: process.cwd(),
      stdio: "inherit",
      env,
    });
    cp.on("exit", (code) => resolve(code ?? 1));
  });
}

if (process.env.NODE_ENV !== "test") {
  const args = process.argv.slice(2);
  const targets = JSON.parse(fs.readFileSync("config/targets.json", "utf-8"));
  
  const stateDir = process.env.STATE_DIR || "./state";
  const nightJsonPath = path.join(stateDir, "night.json");
  let runLogFile = "";
  if (!args.includes("--new-night") && fs.existsSync(nightJsonPath)) {
    const night = JSON.parse(fs.readFileSync(nightJsonPath, "utf-8"));
    if (new Date(night.endsAt) > new Date()) {
      runLogFile = night.runLogFile;
    }
  }
  if (!runLogFile) {
    runLogFile = nextRunLogPath(path.join(process.cwd(), "runs"));
  }
  process.env.RUN_LOG_FILE = runLogFile;

  const logger = new Logger({ 
    runsDir: path.join(process.cwd(), "runs"),
    geminiApiKey: "",
    sonarToken: "",
    githubToken: "",
    sonarHostUrl: "",
    sonarProjectKey: "",
    repoFullName: "",
    targetRepoPath: "",
    stateDir: "",
    gateTimeoutMs: 0,
    gatePollMs: 0,
    baseBranch: "",
    testCommand: "",
    maxDiffLines: 0
  });

  const netGuardLog = (msg: string) => {
    logger.log("night-scheduler", "-", msg.split(":")[0], msg, 0, "-");
    console.log(`${new Date().toISOString()} ${msg}`);
  };
  const scheduler = new NightScheduler({
    stateDir,
    targets,
    hours: Number(args.includes("--hours") ? args[args.indexOf("--hours") + 1] : 6),
    sweepIntervalMs: Number(process.env.SWEEP_INTERVAL_MS || 1800000),
    maxIssuesPerSweep: Number(process.env.MAX_ISSUES_PER_SWEEP || 3),
    runLogFile,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    runSweep,
    waitForNetwork: async (deadline) =>
      (
        await new NetworkGuard({
          urls: [githubApiUrl(), process.env.SONAR_HOST_URL || "https://sonarcloud.io"],
          log: netGuardLog,
          deadline: deadline.getTime(),
        }).waitUntilOnline("night sweep")
      ).online,
    log: (msg) => {
      logger.log("night-scheduler", "-", msg.split(":")[0], msg, 0, "-");
      console.log(`${new Date().toISOString()} ${msg}`);
    },
  });
  scheduler.run(args.includes("--new-night")).catch(console.error);
}
