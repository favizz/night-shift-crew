import fs from "fs";
import path from "path";
import { Config, redactSecrets } from "./config.js";

export class Logger {
  private logFilePath: string;
  private config: Config;

  constructor(config: Config, customFilename?: string) {
    this.config = config;

    if (!fs.existsSync(config.runsDir)) {
      fs.mkdirSync(config.runsDir, { recursive: true });
    }

    const filename =
      customFilename ||
      `run-${new Date().toISOString().replace(/:/g, "-")}.log`;
    this.logFilePath = path.join(config.runsDir, filename);
  }

  getFilePath(): string {
    return this.logFilePath;
  }

  public log(level: "INFO" | "WARN" | "ERROR" | "DEBUG", message: string, data?: unknown): void {
    const timestamp = new Date().toISOString();
    let detailStr = "";
    if (data !== undefined) {
      try {
        detailStr = " " + JSON.stringify(data);
      } catch {
        detailStr = " [unserializable data]";
      }
    }

    const rawLine = `[${timestamp}] [${level}] ${message}${detailStr}`;
    const redactedLine = redactSecrets(rawLine, this.config);

    fs.appendFileSync(this.logFilePath, redactedLine + "\n", "utf8");
    if (process.env.NODE_ENV !== "test") {
      console.log(redactedLine);
    }
  }

  public info(message: string, data?: unknown): void {
    this.log("INFO", message, data);
  }

  public warn(message: string, data?: unknown): void {
    this.log("WARN", message, data);
  }

  public error(message: string, data?: unknown): void {
    this.log("ERROR", message, data);
  }

  public debug(message: string, data?: unknown): void {
    this.log("DEBUG", message, data);
  }
}
