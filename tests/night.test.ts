import { describe, it, expect, afterEach } from "vitest";
import { NightScheduler } from "../src/night.js";
import fs from "fs";
import path from "path";
import os from "os";

const targets = [
  { name: "t1", sonarProjectKey: "k1", repoFullName: "r1", targetRepoPath: "/tmp/r1", baseBranch: "main", testCommand: "echo" },
  { name: "t2", sonarProjectKey: "k2", repoFullName: "r2", targetRepoPath: "/tmp/r2", baseBranch: "main", testCommand: "echo" },
];

function make(stateDir: string, clock: { now: Date }, logs: string[], calls: string[]) {
  return new NightScheduler({
    stateDir,
    targets,
    hours: 1,
    sweepIntervalMs: 30 * 60 * 1000,
    maxIssuesPerSweep: 3,
    now: () => clock.now,
    sleep: async (ms) => { clock.now = new Date(clock.now.getTime() + ms); },
    runSweep: async (target: any) => { calls.push(target.name); clock.now = new Date(clock.now.getTime() + 5 * 60 * 1000); return 0; },
    log: (msg: string) => logs.push(msg),
  });
}

const savedEnv = { RUN_LOG_FILE: process.env.RUN_LOG_FILE, NIGHT_ENDS_AT: process.env.NIGHT_ENDS_AT };

describe("NightScheduler", () => {
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("one run() covers the whole window: two rounds, idle in between, unique keys", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-a-"));
    const clock = { now: new Date("2025-01-01T00:00:00Z") };
    const logs: string[] = [];
    const calls: string[] = [];
    await make(stateDir, clock, logs, calls).run(true);
    expect(calls).toEqual(["t1", "t2", "t1", "t2"]);
    expect(logs.some((l) => l.startsWith("idle: next sweep at"))).toBe(true);
    expect(logs[logs.length - 1]).toMatch(/^night_end: 4 sweeps done, 0 failed/);
    expect(clock.now.getTime()).toBeGreaterThanOrEqual(new Date("2025-01-01T01:00:00Z").getTime());
    const queue = JSON.parse(fs.readFileSync(path.join(stateDir, "night-queue.json"), "utf-8"));
    const keys = queue.map((q: any) => q.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("after a crash, the interrupted sweep runs first and is logged as resumed", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-b-"));
    const clock = { now: new Date("2025-01-01T00:10:00Z") };
    fs.writeFileSync(path.join(stateDir, "night.json"), JSON.stringify({ startedAt: "2025-01-01T00:00:00.000Z", endsAt: "2025-01-01T01:00:00.000Z" }));
    fs.writeFileSync(path.join(stateDir, "night-queue.json"), JSON.stringify([{ key: "k1", target: "t1", status: "running", queuedAt: "2025-01-01T00:00:00.000Z", dueAt: "2025-01-01T00:00:00.000Z" }]));
    const logs: string[] = [];
    const calls: string[] = [];
    await make(stateDir, clock, logs, calls).run(false);
    expect(calls[0]).toBe("t1");
    expect(logs.some((l) => l === "sweep_resume: k1")).toBe(true);
    expect(logs.some((l) => l.startsWith("night_resume:"))).toBe(true);
  });

  it("resumes the same night after a kill: stale lock logged, same window and run log, no new night", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-d-"));
    const clock = { now: new Date("2025-01-01T00:10:00Z") };
    const night = { startedAt: "2025-01-01T00:00:00.000Z", endsAt: "2025-01-01T01:00:00.000Z", runLogFile: "/tmp/runs/2025-01-01-run-7.log" };
    fs.writeFileSync(path.join(stateDir, "night.json"), JSON.stringify(night));
    // The killed night left its lock behind; this pid cannot be alive.
    fs.writeFileSync(path.join(stateDir, "night.lock"), "2147483646");
    const logs: string[] = [];
    const calls: string[] = [];
    await make(stateDir, clock, logs, calls).run(false);
    expect(logs[0]).toMatch(/^stale_lock: previous night \(pid 2147483646\)/);
    expect(logs[1]).toBe("night_resume: window ends 2025-01-01T01:00:00.000Z");
    expect(logs.some((l) => l.startsWith("night_start:"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, "night.json"), "utf-8"))).toEqual(night);
    expect(process.env.RUN_LOG_FILE).toBe(night.runLogFile);
    expect(process.env.NIGHT_ENDS_AT).toBe(night.endsAt);
    expect(fs.readFileSync(path.join(stateDir, "night.lock"), "utf8").trim()).toBe(String(process.pid));
    expect(logs[logs.length - 1]).toMatch(/^night_end:/);
  });

  it("a new night uses the run log the process already writes to", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-e-"));
    const clock = { now: new Date("2025-01-01T00:00:00Z") };
    const logs: string[] = [];
    const scheduler = new NightScheduler({
      stateDir,
      targets,
      hours: 1,
      sweepIntervalMs: 30 * 60 * 1000,
      maxIssuesPerSweep: 3,
      runLogFile: "/tmp/runs/2025-01-01-run-9.log",
      now: () => clock.now,
      sleep: async (ms) => { clock.now = new Date(clock.now.getTime() + ms); },
      runSweep: async () => { clock.now = new Date(clock.now.getTime() + 40 * 60 * 1000); return 0; },
      log: (msg: string) => logs.push(msg),
    });
    await scheduler.run(true);
    const night = JSON.parse(fs.readFileSync(path.join(stateDir, "night.json"), "utf-8"));
    expect(night.runLogFile).toBe("/tmp/runs/2025-01-01-run-9.log");
    expect(logs[0]).toBe("night_start: window ends 2025-01-01T01:00:00.000Z");
  });

  it("does not start a sweep when waitForNetwork returns false", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-c-"));
    const clock = { now: new Date("2025-01-01T00:00:00Z") };
    const logs: string[] = [];
    const calls: string[] = [];
    const scheduler = new NightScheduler({
      stateDir,
      targets,
      hours: 1,
      sweepIntervalMs: 30 * 60 * 1000,
      maxIssuesPerSweep: 3,
      now: () => clock.now,
      sleep: async (ms) => { clock.now = new Date(clock.now.getTime() + ms); },
      runSweep: async (target: any) => { calls.push(target.name); return 0; },
      log: (msg: string) => logs.push(msg),
      waitForNetwork: async (deadline: Date) => { clock.now = deadline; return false; },
    });
    await scheduler.run(true);
    expect(calls).toEqual([]);
    expect(logs.some((l) => l.startsWith("sweep_start"))).toBe(false);
  });
});