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
    const existingRuns = fs.readdirSync(config.runsDir)
      .filter(f => f.startsWith(`${today}-run-`))
      .map(f => parseInt(f.split("-run-")[1].split(".")[0], 10))
      .sort((a, b) => b - a);
    
    const n = (existingRuns[0] || 0) + 1;
    this.logFilePath = path.join(config.runsDir, `${today}-run-${n}.log`);
  }

  public log(agent: string, task: string, step: string, result: unknown, durationMs: number, model: string): void {
    const ts = new Date().toISOString();
    const content = {
      ts,
      agent,
      task,
      step,
      result,
      durationMs,
      model,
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
    this.log("agent-orchestrator", task, step, result, durationMs, model);
  }

  public warn(task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    this.log("agent-orchestrator", task, step, result, durationMs, model);
  }

  public error(task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    this.log("agent-orchestrator", task, step, result, durationMs, model);
  }

  public debug(task: string, step: string, result: unknown, durationMs: number = 0, model: string = "unknown"): void {
    this.log("agent-orchestrator", task, step, result, durationMs, model);
  }

  public infoLegacy(message: string): void { this.log("agent-orchestrator", "legacy", "legacy", message, 0, "unknown"); }
  public warnLegacy(message: string): void { this.log("agent-orchestrator", "legacy", "legacy", message, 0, "unknown"); }
  public errorLegacy(message: string): void { this.log("agent-orchestrator", "legacy", "legacy", message, 0, "unknown"); }
  public debugLegacy(message: string): void { this.log("agent-orchestrator", "legacy", "legacy", message, 0, "unknown"); }
}

