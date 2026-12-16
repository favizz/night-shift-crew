import crypto from "crypto";
import fs from "fs";
import path from "path";
import { Config, redactSecrets } from "./config.js";

export class Logger {
  private logFilePath: string;
  private config: Config;
  private lastHash: string = "0".repeat(64);

  constructor(config: Config) {
    this.config = config;

    if (!fs.existsSync(config.runsDir)) {
      fs.mkdirSync(config.runsDir, { recursive: true });
    }

    const today = new Date().toISOString().split("T")[0];
    const now = new Date();
    const tzOffset = now.getTimezoneOffset() * 60000;
    const localISOTime = new Date(now.getTime() - tzOffset).toISOString().slice(0, 19);
    
    const fileDate = localISOTime.split("T")[0];
    const existingRuns = fs.readdirSync(config.runsDir)
      .filter(f => f.startsWith(`${fileDate}-run-`))
      .map(f => parseInt(f.split("-run-")[1].split(".")[0], 10))
      .sort((a, b) => b - a);
    
    const n = (existingRuns[0] || 0) + 1;
    this.logFilePath = path.join(config.runsDir, `${fileDate}-run-${n}.log`);
  }

  public log(agent: string, task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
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

