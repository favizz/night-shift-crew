import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Config, redactSecrets } from "./config.js";

export function nextRunLogPath(runsDir: string, now: Date = new Date()): string {
  const fileDate = now.getFullYear() + "-" +
    (now.getMonth() + 1).toString().padStart(2, '0') + "-" +
    now.getDate().toString().padStart(2, '0');

  const existingRuns = fs.existsSync(runsDir) ? fs.readdirSync(runsDir)
    .filter(f => f.startsWith(`${fileDate}-run-`))
    .map(f => Number.parseInt(f.split("-run-")[1].split(".")[0], 10))
    .sort((a, b) => b - a) : [];

  const n = (existingRuns[0] || 0) + 1;
  return path.join(runsDir, `${fileDate}-run-${n}.log`);
}

export class Logger {
  private logFilePath: string;
  private config: Config;
  private lastHash: string = "0".repeat(64);

  private readLastHash(): string | null {
    if (!fs.existsSync(this.logFilePath)) return null;
    const stats = fs.statSync(this.logFilePath);
    const bufferSize = Math.min(stats.size, 65536);
    const buffer = Buffer.alloc(bufferSize);
    const fd = fs.openSync(this.logFilePath, 'r');
    try {
      fs.readSync(fd, buffer, 0, bufferSize, stats.size - bufferSize);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buffer.toString('utf8').split('\n');
    const lastNonEmptyLine = lines.reverse().find(l => l.trim().length > 0);
    if (!lastNonEmptyLine) return null;
    try {
      const parsed = JSON.parse(lastNonEmptyLine);
      return parsed.hash || null;
    } catch (e) {
      return null;
    }
  }

  constructor(config: Config) {
    this.config = config;

    if (process.env.RUN_LOG_FILE) {
      this.logFilePath = process.env.RUN_LOG_FILE;
      const dir = path.dirname(this.logFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      if (fs.existsSync(this.logFilePath)) {
        const stats = fs.statSync(this.logFilePath);
        if (stats.size > 0) {
          const content = fs.readFileSync(this.logFilePath, "utf8");
          const lines = content.trim().split("\n");
          const lastLine = lines[lines.length - 1];
          try {
            const parsed = JSON.parse(lastLine);
            if (parsed.hash) {
              this.lastHash = parsed.hash;
            }
          } catch (e) {
            // Keep default lastHash
          }
        }
      }
    } else {
      if (!fs.existsSync(config.runsDir)) {
        fs.mkdirSync(config.runsDir, { recursive: true });
      }
      this.logFilePath = nextRunLogPath(config.runsDir);
    }
  }

  public log(agent: string, task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    const fileHash = this.readLastHash();
    if (fileHash) this.lastHash = fileHash;

    const now = new Date();
    const tzOffset = now.getTimezoneOffset() * 60000;
    const ts = new Date(now.getTime() - tzOffset).toISOString().replace("Z", "") + 
      (now.getTimezoneOffset() <= 0 ? "+" : "-") + 
      Math.abs(Math.floor(now.getTimezoneOffset() / 60)).toString().padStart(2, '0') + ":00";
    
    const content = {
      agent,
      task,
      step,
      result,
      durationMs,
      model,
      ts,
      prevHash: this.lastHash,
    };

    const sortedContent = Object.fromEntries(Object.entries(content).sort(([a], [b]) => a.localeCompare(b)));
    const lineWithoutHash = JSON.stringify(sortedContent);
    const hash = crypto.createHash("sha256").update(this.lastHash + lineWithoutHash).digest("hex");
    
    const lineWithHash = JSON.stringify({ ...sortedContent, hash });
    
    fs.appendFileSync(this.logFilePath, lineWithHash + "\n", "utf8");
    this.lastHash = hash;
  }

  public info(task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    this.log("fixer", task, step, result, durationMs, model);
  }

  public warn(task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    this.log("fixer", task, step, result, durationMs, model);
  }

  public error(task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    this.log("fixer", task, step, result, durationMs, model);
  }

  public debug(task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    this.log("fixer", task, step, result, durationMs, model);
  }

  public infoLegacy(message: string): void { this.log("agent-orchestrator", "-", "legacy", message, 0, "unknown"); }
  public warnLegacy(message: string): void { this.log("agent-orchestrator", "-", "legacy", message, 0, "unknown"); }
  public errorLegacy(message: string): void { this.log("agent-orchestrator", "-", "legacy", message, 0, "unknown"); }
  public debugLegacy(message: string): void { this.log("agent-orchestrator", "-", "legacy", message, 0, "unknown"); }
}
