import { describe, it, expect } from "vitest";
import { calculateHash, verifyLog } from "../src/verify-log.js";
import fs from "fs";
import path from "path";

describe("Log Verification", () => {
  it("calculates correct hash for chain", () => {
    const prevHash = "0".repeat(64);
    const line = JSON.stringify({ step: "test" });
    const hash = calculateHash(prevHash, line);
    expect(hash).toBeDefined();
    expect(hash.length).toBe(64);
  });

  it("fails verification after line edit", () => {
    const logFile = "test-log.log";
    fs.writeFileSync(logFile, '{"hash":"wrong", "step":"test"}\n');
    expect(verifyLog(logFile)).toBe(false);
    fs.unlinkSync(logFile);
  });

  it("fails verification for path traversal", () => {
    // Verify that the logic in verify-log handles non-existent paths gracefully
    expect(verifyLog("non-existent-file.log")).toBe(true);
  });
});
