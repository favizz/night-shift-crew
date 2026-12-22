import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { calculateHash, summarizeLog, formatVerifyTable, formatDuration, runVerifyCli } from "../src/verify-log.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type L = [string, string]; // [iso time, result]

function writeLog(file: string, lines: L[], corruptLine?: number): void {
  let prev = "0".repeat(64);
  const out: string[] = [];
  lines.forEach(([ts, result], i) => {
    const content = { agent: "x", durationMs: 0, model: "-", prevHash: prev, result, step: result.split(":")[0], task: "-", ts };
    const hash = calculateHash(prev, JSON.stringify(content));
    const row = i + 1 === corruptLine ? { ...content, result: result + " tampered", hash } : { ...content, hash };
    out.push(JSON.stringify(row));
    prev = hash;
  });
  fs.writeFileSync(file, out.join("\n") + "\n");
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "verify-summary-"));
}

const night: L[] = [
  ["2026-12-17T00:00:00.000+07:00", "night_start: window ends 2026-12-17T06:00:00.000Z"],
  ["2026-12-17T00:00:01.000+07:00", "Starting Omega SonarQube Night Shift Crew..."],
  ["2026-12-17T00:10:00.000+07:00", "omega_workflow_start: k1"],
  ["2026-12-17T00:10:01.000+07:00", "omega_step: plan k1"],
  ["2026-12-17T00:10:02.000+07:00", "omega_step: fix k1"],
  ["2026-12-17T00:20:00.000+07:00", "gate_ok: PR #1 durationMs=5"],
  ["2026-12-17T00:21:00.000+07:00", "acceptance_passed: issue k1 (small change)"],
  ["2026-12-17T00:22:00.000+07:00", "review_verdict: PR #1 likely_correct -"],
  ["2026-12-17T00:23:00.000+07:00", "merge_proof: PR #1 merge=true reasons=-"],
  ["2026-12-17T00:24:00.000+07:00", "issue_done: k1 outcome=merged reason=ok"],
  ["2026-12-17T00:30:00.000+07:00", "merge_proof: PR #2 merge=false reasons=big"],
  ["2026-12-17T00:31:00.000+07:00", "issue_done: k2 outcome=needs_approval reason=big"],
  ["2026-12-17T00:32:00.000+07:00", "shepherd_verdict: PR #3 kept not product code"],
  ["2026-12-17T00:33:00.000+07:00", "shepherd_verdict: PR #4 merged proven"],
  ["2026-12-17T00:34:00.000+07:00", "shepherd_verdict: PR #5 kept other"],
  ["2026-12-17T00:35:00.000+07:00", "post_merge_broken: PR #1 tests failed"],
  ["2026-12-17T00:36:00.000+07:00", "auto_revert: PR #1 reverted by PR #9"],
  // killed here, found again 2h later: only a restart marker, then a long quiet stretch
  ["2026-12-17T02:00:00.000+07:00", "stale_lock: previous night (pid 5) did not exit cleanly; resuming"],
  ["2026-12-17T02:00:00.500+07:00", "stale_lock: previous run (pid 6) did not exit cleanly; resuming"],
  ["2026-12-17T02:00:01.000+07:00", "night_resume: window ends 2026-12-17T06:00:00.000Z"],
  ["2026-12-17T02:00:02.000+07:00", "sweep_resume: key1"],
  ["2026-12-17T02:00:03.000+07:00", "omega_workflow_resume: k3 completed=[] next=[plan]"],
  ["2026-12-17T08:30:00.000+07:00", "night_end: 4 sweeps done, 0 failed"],
];

describe("summarizeLog", () => {
  it("counts every kind of line and finds the longest restart-free stretch", () => {
    const dir = tmp();
    const file = path.join(dir, "2026-12-17-run-1.log");
    writeLog(file, night);
    const s = summarizeLog(file);
    expect(s.lines).toBe(night.length);
    expect(s.chainOk).toBe(true);
    expect(s.firstTs).toBe("2026-12-17T00:00:00.000+07:00");
    expect(s.lastTs).toBe("2026-12-17T08:30:00.000+07:00");
    // 02:00:03 to 08:30:00 is the longest: the "Starting Omega" line of a sweep is not a restart.
    expect(formatDuration(s.longestStretch!.ms)).toBe("6h 29m");
    // One real kill logs three lines (stale_lock night, stale_lock run, sweep_resume): 1 kill, 1 resumed sweep.
    expect(s.kills).toBe(1);
    expect(s.sweepResumes).toBe(1);
    expect(s.resumes).toBe(1);
    expect(s.omegaWorkflowStart).toBe(1);
    expect(s.omegaWorkflowResume).toBe(1);
    expect(s.omegaStep).toBe(2);
    expect(s.mergeProofTrue).toBe(1);
    expect(s.mergeProofFalse).toBe(1);
    expect(s.shepherdVerdicts).toEqual({ kept: 2, merged: 1 });
    expect(s.reviewVerdicts).toEqual({ likely_correct: 1 });
    expect(s.acceptancePassed).toBe(1);
    expect(s.gateOk).toBe(1);
    expect(s.issueDone).toEqual({ merged: 1, needs_approval: 1 });
    expect(s.postMergeBroken).toBe(1);
    expect(s.autoRevert).toBe(1);
    const table = formatVerifyTable("2026-12-17-run-1.log", s);
    expect(table).toContain("longest stretch without a start/restart");
    expect(table).toContain("6h 29m");
    expect(table).toContain("shepherd_verdict");
    expect(table).toContain("3 (kept=2, merged=1)");
    expect(table).toMatch(/kills of the night process \(stale_lock: previous night\)\s+\| 1\s+\| info/);
    expect(table).toMatch(/sweeps resumed after a kill \(sweep_resume\)\s+\| 1\s+\| info/);
    expect(table).toMatch(/Overall: PASS$/);
    expect(table).not.toMatch(/undefined|NaN/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fails the stretch check below 6 hours", () => {
    const dir = tmp();
    const file = path.join(dir, "2026-12-17-run-1.log");
    writeLog(file, night.slice(0, 17));
    const table = formatVerifyTable("x", summarizeLog(file));
    expect(table).toMatch(/longest stretch[^\n]*FAIL/);
    // The chain is fine here: only the stretch row fails, and the last line must say so.
    expect(table).toMatch(/Overall: FAIL \(failed: longest stretch without a start\/restart\)$/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("without night markers a crew start counts as a restart", () => {
    const dir = tmp();
    const file = path.join(dir, "a.log");
    writeLog(file, [
      ["2026-12-17T00:00:00.000Z", "Starting Omega SonarQube Night Shift Crew..."],
      ["2026-12-17T01:00:00.000Z", "Starting Omega SonarQube Night Shift Crew..."],
      ["2026-12-17T01:30:00.000Z", "other"],
    ]);
    expect(formatDuration(summarizeLog(file).longestStretch!.ms)).toBe("1h 00m");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports a broken chain and never prints undefined or NaN on odd logs", () => {
    const dir = tmp();
    const file = path.join(dir, "a.log");
    writeLog(file, night.slice(0, 5), 3);
    const s = summarizeLog(file);
    expect(s.chainOk).toBe(false);
    expect(s.brokenAt).toBe(3);
    expect(formatVerifyTable("a.log", s)).toMatch(/broken at line 3/);
    expect(formatVerifyTable("a.log", s)).toMatch(/Overall: FAIL \(failed: hash chain intact[,)]/);

    fs.writeFileSync(file, 'not json\n{"result":5,"ts":"garbage","hash":"x"}\nnull\n');
    const odd = summarizeLog(file);
    expect(odd.chainOk).toBe(false);
    const table = formatVerifyTable("a.log", odd);
    expect(table).not.toMatch(/undefined|NaN/);
    expect(table).toMatch(/first timestamp\s+\| n\/a/);

    fs.writeFileSync(file, "");
    const empty = formatVerifyTable("a.log", summarizeLog(file));
    expect(empty).not.toMatch(/undefined|NaN/);
    expect(empty).toMatch(/line count\s+\| 0\s+\| FAIL/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("verify CLI", () => {
  it("prints the table, defaults to the newest log and exits 1 on a broken chain", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "runs"));
    const good = path.join(dir, "runs", "2026-12-17-run-1.log");
    writeLog(good, night);
    const out: string[] = [];
    const err: string[] = [];
    expect(runVerifyCli([], dir, (s) => out.push(s), (s) => err.push(s))).toBe(0);
    expect(out.join("\n")).toContain("Log: 2026-12-17-run-1.log");

    const bad = path.join(dir, "runs", "2026-12-18-run-1.log");
    writeLog(bad, night, 2);
    fs.utimesSync(bad, new Date(), new Date(Date.now() + 5000));
    out.length = 0;
    expect(runVerifyCli([], dir, (s) => out.push(s), (s) => err.push(s))).toBe(1);
    expect(out.join("\n")).toContain("Overall: FAIL (failed: hash chain intact");
    expect(err.join("\n")).toContain("Log verification failed!");

    expect(runVerifyCli(["../evil.log"], dir, () => {}, (s) => err.push(s))).toBe(1);
    expect(runVerifyCli(["2026-12-19-run-1.log"], dir, () => {}, () => {})).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("works as `tsx src/verify-log.ts <log>` with the exit code", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "runs"));
    writeLog(path.join(dir, "runs", "2026-12-17-run-2.log"), night, 4);
    const r = spawnSync(process.execPath, [path.join(root, "node_modules/tsx/dist/cli.mjs"), path.join(root, "src/verify-log.ts"), "2026-12-17-run-2.log"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/hash chain intact\s+\| no, broken at line 4\s+\| FAIL/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
