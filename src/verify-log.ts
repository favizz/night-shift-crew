import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from 'url';

export function calculateHash(prevHash: string, line: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(prevHash + line);
  return hash.digest("hex");
}

export function verifyLogDetailed(logFilePath: string): { ok: boolean; lines: number; brokenAt?: number } {
  if (!fs.existsSync(logFilePath)) return { ok: true, lines: 0 };

  const lines = fs.readFileSync(logFilePath, "utf8").split("\n").filter(Boolean);
  let prevHash = "0".repeat(64);

  for (let i = 0; i < lines.length; i++) {
    let parts: Record<string, unknown>;
    try {
      parts = JSON.parse(lines[i]);
    } catch {
      return { ok: false, lines: lines.length, brokenAt: i + 1 };
    }
    if (parts === null || typeof parts !== "object" || Array.isArray(parts)) {
      return { ok: false, lines: lines.length, brokenAt: i + 1 };
    }
    const { hash: currentHash, ...content } = parts;

    // Deterministic stringify
    const sortedKeys = Object.keys(content).sort((a, b) => a.localeCompare(b));
    const lineWithoutHash = JSON.stringify(content, sortedKeys);

    const expectedHash = calculateHash(prevHash, lineWithoutHash);
    if (currentHash !== expectedHash) {
      return { ok: false, lines: lines.length, brokenAt: i + 1 };
    }
    prevHash = currentHash as string;
  }
  return { ok: true, lines: lines.length };
}

export function verifyLog(logFilePath: string): boolean {
  return verifyLogDetailed(logFilePath).ok;
}

/** A stretch of the log between two process start/restart markers (or the log's ends). */
export interface Stretch {
  ms: number;
  from: string;
  to: string;
}

export interface LogSummary {
  exists: boolean;
  lines: number;
  chainOk: boolean;
  brokenAt?: number;
  firstTs?: string;
  lastTs?: string;
  /** Longest stretch with no process start/restart marker; undefined without two usable timestamps. */
  longestStretch?: Stretch;
  /** Kills of the night process: lines starting `stale_lock: previous night`. */
  kills: number;
  /** Sweeps resumed after a kill: lines starting `sweep_resume:`. */
  sweepResumes: number;
  resumes: number;
  omegaWorkflowStart: number;
  omegaWorkflowResume: number;
  omegaStep: number;
  mergeProofTrue: number;
  mergeProofFalse: number;
  shepherdVerdicts: Record<string, number>;
  reviewVerdicts: Record<string, number>;
  acceptancePassed: number;
  gateOk: number;
  issueDone: Record<string, number>;
  postMergeBroken: number;
  autoRevert: number;
  autoRevertFailed: number;
}

/** The longest stretch of a night that must run without a restart to count as a full night. */
export const MIN_STRETCH_MS = 6 * 60 * 60 * 1000;

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** The result text of a log line: Logger puts every message in `result`. */
function resultOf(entry: unknown): string {
  if (entry === null || typeof entry !== "object") return "";
  const result = (entry as { result?: unknown }).result;
  return typeof result === "string" ? result : "";
}

function tsOf(entry: unknown): { raw: string; ms: number } | undefined {
  if (entry === null || typeof entry !== "object") return undefined;
  const ts = (entry as { ts?: unknown }).ts;
  if (typeof ts !== "string") return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? { raw: ts, ms } : undefined;
}

export function summarizeLog(logFilePath: string): LogSummary {
  const detail = verifyLogDetailed(logFilePath);
  const summary: LogSummary = {
    exists: fs.existsSync(logFilePath),
    lines: detail.lines,
    chainOk: detail.ok,
    ...(detail.brokenAt !== undefined ? { brokenAt: detail.brokenAt } : {}),
    kills: 0,
    sweepResumes: 0,
    resumes: 0,
    omegaWorkflowStart: 0,
    omegaWorkflowResume: 0,
    omegaStep: 0,
    mergeProofTrue: 0,
    mergeProofFalse: 0,
    shepherdVerdicts: {},
    reviewVerdicts: {},
    acceptancePassed: 0,
    gateOk: 0,
    issueDone: {},
    postMergeBroken: 0,
    autoRevert: 0,
    autoRevertFailed: 0,
  };
  if (!summary.exists) return summary;

  const entries: unknown[] = [];
  for (const line of fs.readFileSync(logFilePath, "utf8").split("\n")) {
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      entries.push(null);
    }
  }

  const stamps: { raw: string; ms: number }[] = [];
  const markers: number[] = [];
  const crewStarts: number[] = [];
  let nightMarkers = 0;

  for (const entry of entries) {
    const result = resultOf(entry);
    const stamp = tsOf(entry);
    if (stamp) stamps.push(stamp);

    let marker = false;
    if (result.startsWith("night_start:")) {
      marker = true;
      nightMarkers++;
    } else if (result.startsWith("night_resume:")) {
      marker = true;
      nightMarkers++;
      summary.resumes++;
    } else if (result.startsWith("stale_lock:") || result.startsWith("sweep_resume:")) {
      marker = true;
      if (result.startsWith("stale_lock: previous night")) summary.kills++;
      else if (result.startsWith("sweep_resume:")) summary.sweepResumes++;
    } else if (result.startsWith("Starting Omega SonarQube Night Shift Crew")) {
      if (stamp) crewStarts.push(stamp.ms);
    }
    if (marker && stamp) markers.push(stamp.ms);

    if (result.startsWith("omega_workflow_start:")) summary.omegaWorkflowStart++;
    else if (result.startsWith("omega_workflow_resume:")) summary.omegaWorkflowResume++;
    else if (result.startsWith("omega_step:")) summary.omegaStep++;
    else if (result.startsWith("acceptance_passed:")) summary.acceptancePassed++;
    else if (result.startsWith("gate_ok:")) summary.gateOk++;
    else if (result.startsWith("post_merge_broken:")) summary.postMergeBroken++;
    else if (result.startsWith("auto_revert_failed:")) summary.autoRevertFailed++;
    else if (result.startsWith("auto_revert:")) summary.autoRevert++;
    else if (result.startsWith("merge_proof:")) {
      const m = result.match(/^merge_proof: PR #\d+ merge=(true|false)\b/);
      if (m) {
        if (m[1] === "true") summary.mergeProofTrue++;
        else summary.mergeProofFalse++;
      }
    } else if (result.startsWith("shepherd_verdict:")) {
      const m = result.match(/^shepherd_verdict: PR #\d+ (\S+)/);
      if (m) bump(summary.shepherdVerdicts, m[1]);
    } else if (result.startsWith("review_verdict:")) {
      const m = result.match(/^review_verdict: PR #\d+ (\S+)/);
      if (m) bump(summary.reviewVerdicts, m[1]);
    } else if (result.startsWith("issue_done:")) {
      const m = result.match(/ outcome=(\S+)/);
      if (m) bump(summary.issueDone, m[1]);
    }
  }

  if (stamps.length > 0) {
    summary.firstTs = stamps[0].raw;
    summary.lastTs = stamps[stamps.length - 1].raw;

    // Crew processes start once per sweep, so they only mark a restart in a log made without the night scheduler.
    const cuts = nightMarkers > 0 ? markers : [...markers, ...crewStarts];
    const points = [stamps[0].ms, ...cuts, stamps[stamps.length - 1].ms].sort((a, b) => a - b);
    let best: Stretch | undefined;
    for (let i = 1; i < points.length; i++) {
      const ms = points[i] - points[i - 1];
      if (!best || ms > best.ms) {
        best = { ms, from: new Date(points[i - 1]).toISOString(), to: new Date(points[i]).toISOString() };
      }
    }
    summary.longestStretch = best;
  }
  return summary;
}

export function formatDuration(ms: number): string {
  const minutes = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 60000) : 0;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function countsText(counts: Record<string, number>): string {
  const keys = Object.keys(counts).sort((a, b) => a.localeCompare(b));
  if (keys.length === 0) return "0";
  const total = keys.reduce((n, k) => n + counts[k], 0);
  return `${total} (${keys.map((k) => `${k}=${counts[k]}`).join(", ")})`;
}

export function formatVerifyTable(name: string, s: LogSummary): string {
  const stretch = s.longestStretch;
  const rows: [string, string, string][] = [
    ["line count", String(s.lines), s.lines > 0 ? "PASS" : "FAIL"],
    [
      "hash chain intact",
      s.chainOk ? "yes" : `no, broken at line ${s.brokenAt ?? "?"}`,
      s.chainOk ? "PASS" : "FAIL",
    ],
    ["first timestamp", s.firstTs ?? "n/a", s.firstTs ? "PASS" : "FAIL"],
    ["last timestamp", s.lastTs ?? "n/a", s.lastTs ? "PASS" : "FAIL"],
    [
      "longest stretch without a start/restart",
      stretch ? `${formatDuration(stretch.ms)} (${stretch.from} to ${stretch.to})` : "n/a",
      stretch && stretch.ms >= MIN_STRETCH_MS ? "PASS" : "FAIL",
    ],
    ["kills of the night process (stale_lock: previous night)", String(s.kills), "info"],
    ["sweeps resumed after a kill (sweep_resume)", String(s.sweepResumes), "info"],
    ["resumes (night_resume)", String(s.resumes), "info"],
    ["omega_workflow_start", String(s.omegaWorkflowStart), "info"],
    ["omega_workflow_resume", String(s.omegaWorkflowResume), "info"],
    ["omega_step", String(s.omegaStep), "info"],
    ["merge_proof merge=true", String(s.mergeProofTrue), "info"],
    ["merge_proof merge=false", String(s.mergeProofFalse), "info"],
    ["shepherd_verdict", countsText(s.shepherdVerdicts), "info"],
    ["review_verdict", countsText(s.reviewVerdicts), "info"],
    ["acceptance_passed", String(s.acceptancePassed), "info"],
    ["gate_ok", String(s.gateOk), "info"],
    ["issue_done", countsText(s.issueDone), "info"],
    ["post_merge_broken", String(s.postMergeBroken), "info"],
    ["auto_revert", String(s.autoRevert), "info"],
    ["auto_revert_failed", String(s.autoRevertFailed), "info"],
  ];
  const w0 = Math.max("Check".length, ...rows.map((r) => r[0].length));
  const w1 = Math.max("Value".length, ...rows.map((r) => r[1].length));
  const line = (a: string, b: string, c: string) => `${a.padEnd(w0)} | ${b.padEnd(w1)} | ${c}`;
  const rule = `${"-".repeat(w0)}-+-${"-".repeat(w1)}-+-------`;
  const failed = rows.filter((r) => r[2] === "FAIL").map((r) => r[0]);
  const verdict = failed.length === 0 ? "Overall: PASS" : `Overall: FAIL (failed: ${failed.join(", ")})`;
  return [
    `Log: ${name}`,
    line("Check", "Value", "Result"),
    rule,
    ...rows.map((r) => line(r[0], r[1], r[2])),
    rule,
    verdict,
  ].join("\n");
}

/** Runs the command line; returns the exit code. */
export function runVerifyCli(argv: string[], cwd: string, out: (s: string) => void, err: (s: string) => void): number {
  const runsDir = path.resolve(cwd, "runs");
  let name = argv[0];

  if (!name) {
    if (!fs.existsSync(runsDir)) {
      err("No log files found in runs/");
      return 1;
    }
    const files = fs.readdirSync(runsDir)
      .filter(f => f.endsWith('.log'))
      .map(f => ({ name: f, time: fs.statSync(path.join(runsDir, f)).mtime.getTime() }))
      .sort((a, b) => b.time - a.time);

    if (files.length === 0) {
      err("No log files found in runs/");
      return 1;
    }
    name = files[0].name;
  } else {
    name = path.basename(name);
    if (!/^\d{4}-\d{2}-\d{2}-run-\d+\.log$/.test(name)) {
      err("Invalid log filename format.");
      return 1;
    }
  }

  const logFile = path.join(runsDir, name);
  const summary = summarizeLog(logFile);
  if (!summary.exists) {
    err(`Log not found: runs/${name}`);
    return 1;
  }
  out(formatVerifyTable(name, summary));
  if (!summary.chainOk) {
    err("Log verification failed!");
    return 1;
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = runVerifyCli(
    process.argv.slice(2),
    process.cwd(),
    (s) => console.log(s),
    (s) => console.error(s),
  );
}
