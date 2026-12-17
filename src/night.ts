import {
  runDueOmegaDurableTaskSchedules,
  type OmegaDurableTaskSchedule,
  type OmegaDurableTaskDueRunQueuePort,
  type OmegaDurableTaskSchedulePlan,
  type OmegaDurableTaskDueRunQueueContext,
} from "@future-agi/omega-core/dist/durable-task";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import * as fs from "fs";
import { acquireLock, releaseLock } from "./lock.js";

interface Target {
  name: string;
  sonarProjectKey: string;
  repoFullName: string;
  targetRepoPath: string;
  baseBranch: string;
  testCommand: string;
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
    }
  ) {}

  async run(newNight: boolean) {
    const lockFile = path.join(this.options.stateDir, "night.lock");
    const lock = acquireLock(lockFile);
    if (!lock.ok) {
      this.options.log("lock_held");
      return;
    }
    process.on("exit", () => releaseLock(lockFile));

    const nightJsonPath = path.join(this.options.stateDir, "night.json");
    if (newNight && fs.existsSync(nightJsonPath)) {
      fs.unlinkSync(nightJsonPath);
    }

    let night: NightConfig;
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
            target: plan.scheduleId.replace("sweep-", ""),
            status: "queued",
            queuedAt: this.options.now().toISOString(),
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

      let drained = false;
      const currentQueue = JSON.parse(fs.readFileSync(queuePath, "utf-8")) as QueueEntry[];
      for (const entry of currentQueue) {
        if (entry.status === "running" || entry.status === "queued") {
          if (entry.status === "running") this.options.log(`sweep_resume: ${entry.key}`);
          entry.status = "running";
          this.saveAtomic(queuePath, currentQueue);
          this.options.log(`sweep_start: ${entry.target}`);
          
          const target = this.options.targets.find((t) => t.name === entry.target)!;
          const code = await this.options.runSweep(target);
          
          entry.status = code === 0 ? "done" : "failed";
          entry.finishedAt = this.options.now().toISOString();
          this.saveAtomic(queuePath, currentQueue);
          
          const updatedSchedules = JSON.parse(fs.readFileSync(schedulesPath, "utf-8")) as Record<string, ScheduleState>;
          updatedSchedules[`sweep-${entry.target}`] = { lastRunAt: this.options.now().toISOString() };
          this.saveAtomic(schedulesPath, updatedSchedules);
          
          this.options.log(`sweep_end: ${entry.target} exit=${code}`);
          drained = true;
          if (this.options.now() >= new Date(night.endsAt)) break;
        }
      }

      if (!drained) {
        const updatedSchedules = JSON.parse(fs.existsSync(schedulesPath) ? fs.readFileSync(schedulesPath, "utf-8") : "{}") as Record<string, ScheduleState>;
        let nextSweepTime = new Date(night.endsAt);
        for (const t of this.options.targets) {
          const last = updatedSchedules[`sweep-${t.name}`]?.lastRunAt;
          if (last) {
            const next = new Date(new Date(last).getTime() + this.options.sweepIntervalMs);
            if (next < nextSweepTime) nextSweepTime = next;
          } else {
            nextSweepTime = this.options.now();
            break;
          }
        }
        this.options.log(`idle: next sweep at ${nextSweepTime.toISOString()}`);
        await this.options.sleep(Math.max(1000, Math.min(10 * 60 * 1000, nextSweepTime.getTime() - this.options.now().getTime())));
      }
    }

    const finalQueue = JSON.parse(fs.existsSync(queuePath) ? fs.readFileSync(queuePath, "utf-8") : "[]") as QueueEntry[];
    const done = finalQueue.filter((q) => q.status === "done").length;
    const failed = finalQueue.filter((q) => q.status === "failed").length;
    this.options.log(`night_end: ${done} sweeps done, ${failed} failed`);
  }

  private createNewNight(path: string): NightConfig {
    const endsAt = new Date(this.options.now().getTime() + this.options.hours * 60 * 60 * 1000).toISOString();
    const night = { startedAt: this.options.now().toISOString(), endsAt };
    this.saveAtomic(path, night);
    this.options.log(`night_start: window ends ${endsAt}`);
    return night;
  }

  private saveAtomic(filePath: string, data: any) {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, filePath);
  }
}

async function runSweep(target: Target): Promise<number> {
  const stateDir = process.env.STATE_DIR || "./state";
  const expandedPath = target.targetRepoPath.replace(/^~/, os.homedir());
  const env = {
    ...process.env,
    SONAR_PROJECT_KEY: target.sonarProjectKey,
    REPO_FULL_NAME: target.repoFullName,
    TARGET_REPO_PATH: expandedPath,
    BASE_BRANCH: target.baseBranch,
    TEST_COMMAND: target.testCommand,
    STATE_DIR: path.join(stateDir, target.name),
    MODELS_STATE_FILE: path.join(stateDir, "models.json"),
  };
  const result = spawnSync(process.execPath, [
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
  return result.status ?? 1;
}

if (process.env.NODE_ENV !== "test") {
  const args = process.argv.slice(2);
  const targets = JSON.parse(fs.readFileSync("config/targets.json", "utf-8"));
  const scheduler = new NightScheduler({
    stateDir: process.env.STATE_DIR || "./state",
    targets,
    hours: Number(args.includes("--hours") ? args[args.indexOf("--hours") + 1] : 6),
    sweepIntervalMs: Number(process.env.SWEEP_INTERVAL_MS || 1800000),
    maxIssuesPerSweep: Number(process.env.MAX_ISSUES_PER_SWEEP || 3),
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    runSweep,
    log: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
  });
  scheduler.run(args.includes("--new-night")).catch(console.error);
}
