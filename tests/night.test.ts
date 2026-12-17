import { describe, it, expect, vi } from "vitest";
import { NightScheduler } from "../src/night.js";
import fs from "fs";
import path from "path";
import os from "os";

describe("NightScheduler", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-test-"));
  const targets = [
    { name: "t1", sonarProjectKey: "k1", repoFullName: "r1", targetRepoPath: "/tmp/r1", baseBranch: "main", testCommand: "echo" },
    { name: "t2", sonarProjectKey: "k2", repoFullName: "r2", targetRepoPath: "/tmp/r2", baseBranch: "main", testCommand: "echo" },
  ];

  it("runs sweeps once per interval and respects window", async () => {
    let now = new Date("2025-01-01T00:00:00Z");
    const logs: string[] = [];
    const sweepCalls: string[] = [];

    const scheduler = new NightScheduler({
      stateDir,
      targets,
      hours: 1,
      sweepIntervalMs: 30 * 60 * 1000,
      maxIssuesPerSweep: 3,
      now: () => now,
      sleep: async (ms) => { now = new Date(now.getTime() + ms); },
      runSweep: async (target: any) => {
        sweepCalls.push(target.name);
        now = new Date(now.getTime() + 5 * 60 * 1000);
        return 0;
      },
      log: (msg: string) => logs.push(msg),
    });

    await scheduler.run(true);
    
    expect(sweepCalls).toEqual(["t1", "t2"]); // First tick
    
    // Simulate tick 2
    now = new Date("2025-01-01T00:30:00Z");
    await scheduler.run(false);
    
    expect(sweepCalls).toEqual(["t1", "t2", "t1", "t2"]);
    
    const queue = JSON.parse(fs.readFileSync(path.join(stateDir, "night-queue.json"), "utf-8"));
    const keys = queue.map((q: any) => q.key);
    expect(new Set(keys).size).toBe(keys.length); // Unique keys
    expect(logs.some((l) => l.includes("night_end"))).toBe(true);
  });

  it("resumes running sweeps after crash", async () => {
    const queuePath = path.join(stateDir, "night-queue.json");
    fs.writeFileSync(queuePath, JSON.stringify([{ key: "crash-key", target: "t1", status: "running", queuedAt: "..." }]));
    
    let now = new Date("2025-01-01T00:00:00Z");
    const logs: string[] = [];

    const scheduler = new NightScheduler({
      stateDir,
      targets,
      hours: 1,
      sweepIntervalMs: 30 * 60 * 1000,
      maxIssuesPerSweep: 3,
      now: () => now,
      sleep: async (ms) => { now = new Date(now.getTime() + ms); },
      runSweep: async (target: any) => 0,
      log: (msg: string) => logs.push(msg),
    });

    await scheduler.run(false);
    expect(logs.some((l) => l.includes("sweep_resume: crash-key"))).toBe(true);
  });
});
