import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { acquireLock, releaseLock, defaultIsAlive, findOrphanTirionPids } from "../src/lock.js";

describe("Lock and Orphan Cleanup", () => {
  let tempDir: string;
  let lockFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omega-lock-test-"));
    lockFile = path.join(tempDir, "crew.lock");
  });

  afterEach(() => {
    try {
      releaseLock(lockFile);
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("acquires lock on a fresh temp file", () => {
    const res = acquireLock(lockFile);
    expect(res.ok).toBe(true);
    expect(fs.existsSync(lockFile)).toBe(true);
    expect(fs.readFileSync(lockFile, "utf8").trim()).toBe(String(process.pid));
  });

  it("fails to acquire lock when another process is alive", () => {
    // Write a dummy pid (e.g. 999999) and mock isAlive to return true
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, "999999", "utf8");

    const res = acquireLock(lockFile, () => true);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.pid).toBe(999999);
    }
  });

  it("succeeds with stale set when isAlive returns false for stored pid", () => {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, "999999", "utf8");

    const res = acquireLock(lockFile, () => false);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.stale).toBe(999999);
    }
    expect(fs.readFileSync(lockFile, "utf8").trim()).toBe(String(process.pid));
  });

  it("findOrphanTirionPids picks only lines with both tirion and worktrees dir", () => {
    const worktreesDir = "/repo/.worktrees";
    const psOutput = [
      "  123 node dist/index.js --target /repo/.worktrees/w1 tirion",
      "  456 grep tirion",
      "  789 node /repo/.worktrees/w2/node_modules/.bin/tirion",
      "  101 node dist/index.js",
      `  ${process.pid} node src/index.ts --worktree ${worktreesDir}/current`,
    ].join("\n");

    const pids = findOrphanTirionPids(psOutput, worktreesDir);
    // Line 123 has both "tirion" (case insensitive) and worktreesDir
    // Line 789 has worktreesDir and "tirion" in path/cmd
    // Current process pid is excluded
    expect(pids).toContain(123);
    expect(pids).toContain(789);
    expect(pids).not.toContain(456);
    expect(pids).not.toContain(101);
    expect(pids).not.toContain(process.pid);
  });
});
