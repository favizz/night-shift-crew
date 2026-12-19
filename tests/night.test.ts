import { describe, it, expect } from "vitest";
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

describe("NightScheduler", () => {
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