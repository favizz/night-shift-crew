import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  DEFAULT_MODEL_CHAIN,
  nextQuotaReset,
  isQuotaError,
  parseModelEntry,
  quotaResetFor,
  ModelChain,
} from "../src/models.js";

describe("models", () => {
  let tmpDir: string;
  let stateFilePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "models-test-"));
    stateFilePath = path.join(tmpDir, "state.json");
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it("parseModelEntry splits provider/model and falls back to default provider", () => {
    expect(parseModelEntry("claude_code/claude-sonnet-5-5", "google")).toEqual({ provider: "claude_code", model: "claude-sonnet-5-5" });
    expect(parseModelEntry("gemini-3.1-flash-lite", "google")).toEqual({ provider: "google", model: "gemini-3.1-flash-lite" });
  });

  it("quotaResetFor uses one hour for claude_code and daily reset otherwise", () => {
    const d = new Date("2026-12-17T10:00:00Z");
    expect(quotaResetFor("claude_code", d).getTime()).toBe(d.getTime() + 3600000);
    expect(quotaResetFor("google", d).toISOString()).toBe("2026-12-18T08:00:00.000Z");
  });

  it("isQuotaError detects subscription limit messages", () => {
    expect(isQuotaError("You've hit your limit · resets 2am")).toBe(true);
  });

  it("nextQuotaReset calculates correct reset times", () => {
    const t1 = new Date("2026-12-17T07:59:00Z");
    expect(nextQuotaReset(t1).toISOString()).toBe("2026-12-17T08:00:00.000Z");

    const t2 = new Date("2026-12-17T08:00:00Z");
    expect(nextQuotaReset(t2).toISOString()).toBe("2026-12-18T08:00:00.000Z");
  });

  it("isQuotaError detects quota errors", () => {
    expect(isQuotaError("Quota exceeded ... requests per day")).toBe(true);
    expect(isQuotaError("RESOURCE_EXHAUSTED: limit reached")).toBe(true);
    expect(isQuotaError("exceeded your current quota")).toBe(true);
    expect(isQuotaError("insufficient_quota")).toBe(true);
    expect(isQuotaError("credit balance is too low")).toBe(true);
    expect(isQuotaError("tests failed")).toBe(false);
  });

  it("ModelChain handles exhaustion, persistence, clock progression, and earliestReset", () => {
    let mockTime = new Date("2026-12-17T07:00:00Z");
    const nowFn = () => mockTime;

    const chain = new ModelChain(
      ["model-a", "model-b", "model-c"],
      stateFilePath,
      nowFn
    );

    // 1. Initial current() is the first model
    expect(chain.current()).toBe("model-a");

    // 2. Mark first model exhausted until 08:00
    const exhaustedUntil = new Date("2026-12-17T08:00:00Z");
    chain.markExhausted("model-a", exhaustedUntil);

    // current() should now be the second model
    expect(chain.current()).toBe("model-b");

    // 3. A new ModelChain on the same file still returns the second (persistence)
    const chain2 = new ModelChain(
      ["model-a", "model-b", "model-c"],
      stateFilePath,
      nowFn
    );
    expect(chain2.current()).toBe("model-b");

    // 4. When fake clock passes until time, current() is the first again
    mockTime = new Date("2026-12-17T08:01:00Z");
    expect(chain2.current()).toBe("model-a");

    // 5. When all are exhausted, current() is null and earliestReset() is smallest future date
    mockTime = new Date("2026-12-17T07:00:00Z");
    const chain3 = new ModelChain(
      ["model-a", "model-b"],
      stateFilePath,
      nowFn
    );
    chain3.markExhausted("model-a", new Date("2026-12-17T09:00:00Z"));
    chain3.markExhausted("model-b", new Date("2026-12-17T08:30:00Z"));

    expect(chain3.current()).toBe(null);
    expect(chain3.earliestReset()?.toISOString()).toBe(
      "2026-12-17T08:30:00.000Z"
    );
  });
});
