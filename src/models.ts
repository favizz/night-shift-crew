export class NoModelAvailableError extends Error {
  constructor(public readonly resetAt: Date | null) {
    super("All models are out of quota");
    this.name = "NoModelAvailableError";
  }
}

export const DEFAULT_MODEL_CHAIN = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemma-4-31b-it",
  "gemini-3.5-flash",
];

// Google free-tier daily quotas reset at 15:00 Asia/Jakarta = 08:00 UTC.
export function nextQuotaReset(now: Date): Date {
  const d = new Date(now.getTime());
  // 08:00:00.000 UTC today
  const target = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8, 0, 0, 0)
  );
  if (d.getTime() < target.getTime()) {
    return target;
  }
  // Otherwise, 08:00:00.000 UTC tomorrow
  target.setUTCDate(target.getUTCDate() + 1);
  return target;
}

/** Split a chain entry "provider/model" (or bare "model") into its parts. */
export function parseModelEntry(entry: string, defaultProvider: string): { provider: string; model: string } {
  const slash = entry.indexOf("/");
  return slash > 0 ? { provider: entry.slice(0, slash), model: entry.slice(slash + 1) } : { provider: defaultProvider, model: entry };
}

/** When a provider's quota comes back: Google free tier resets daily at 08:00 UTC; subscription limits (claude_code) roll, so retry after an hour. */
export function quotaResetFor(provider: string, now: Date, errorText?: string): Date {
  const delay = errorText ? parseResetDelayMs(errorText) : null;
  if (delay !== null) {
    return new Date(now.getTime() + delay);
  }
  return provider === "claude_code" ? new Date(now.getTime() + 60 * 60 * 1000) : nextQuotaReset(now);
}

/** Parse `resets in 1h 39m` (either part optional) into milliseconds plus a 60s margin; null when absent. */
export function parseResetDelayMs(text: string): number | null {
  const m = /resets in\s+(?:(\d+)\s*h\b)?\s*(?:(\d+)\s*m\b)?/i.exec(text);
  if (!m || (m[1] === undefined && m[2] === undefined)) {
    return null;
  }
  const hours = m[1] === undefined ? 0 : Number(m[1]);
  const minutes = m[2] === undefined ? 0 : Number(m[2]);
  return ((hours * 60 + minutes) * 60 + 60) * 1000;
}

/** Trips (returns true) when a model fails `threshold` times in a row; a success resets the count. */
export class FailureBreaker {
  private counts = new Map<string, number>();

  constructor(private readonly threshold = 3) {}

  record(model: string, ok: boolean): boolean {
    if (ok) {
      this.counts.delete(model);
      return false;
    }
    const n = (this.counts.get(model) ?? 0) + 1;
    if (n >= this.threshold) {
      this.counts.delete(model);
      return true;
    }
    this.counts.set(model, n);
    return false;
  }
}

export function isQuotaError(text: string): boolean {
  return /RESOURCE_EXHAUSTED|quota exhausted|quota_exhausted|exceeded your current quota|requests per day|insufficient_quota|credit balance is too low|usage limit|limit reached|hit your limit|rate_limit_error|rate limit exceeded/i.test(
    text
  );
}

import * as fs from "node:fs";
import * as path from "node:path";

export class ModelChain {
  private models: string[];
  private stateFile: string;
  private now: () => Date;

  constructor(
    models: string[],
    stateFile: string,
    now: () => Date = () => new Date()
  ) {
    this.models = models;
    this.stateFile = stateFile;
    this.now = now;
  }

  private loadState(): { exhaustedUntil: Record<string, string> } {
    try {
      if (fs.existsSync(this.stateFile)) {
        const content = fs.readFileSync(this.stateFile, "utf-8");
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed === "object" && parsed.exhaustedUntil) {
          return parsed;
        }
      }
    } catch {
      // Ignore broken file or read errors
    }
    return { exhaustedUntil: {} };
  }

  private saveState(state: { exhaustedUntil: Record<string, string> }): void {
    try {
      const dir = path.dirname(this.stateFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpFile = `${this.stateFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), "utf-8");
      fs.renameSync(tmpFile, this.stateFile);
    } catch {
      // Best effort persistence
    }
  }

  current(): string | null {
    const state = this.loadState();
    const currentTime = this.now().getTime();

    for (const model of this.models) {
      const untilStr = state.exhaustedUntil[model];
      if (!untilStr) {
        return model;
      }
      const untilTime = new Date(untilStr).getTime();
      if (isNaN(untilTime) || currentTime >= untilTime) {
        return model;
      }
    }
    return null;
  }

  markExhausted(model: string, until: Date): void {
    const state = this.loadState();
    state.exhaustedUntil[model] = until.toISOString();
    this.saveState(state);
  }

  earliestReset(): Date | null {
    const state = this.loadState();
    const currentTime = this.now().getTime();
    let earliest: number | null = null;

    for (const model of this.models) {
      const untilStr = state.exhaustedUntil[model];
      if (untilStr) {
        const untilTime = new Date(untilStr).getTime();
        if (!isNaN(untilTime) && untilTime > currentTime) {
          if (earliest === null || untilTime < earliest) {
            earliest = untilTime;
          }
        }
      }
    }

    return earliest !== null ? new Date(earliest) : null;
  }
}
