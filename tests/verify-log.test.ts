import { describe, it, expect } from "vitest";
import { calculateHash } from "../src/verify-log.js";

describe("Log Verification", () => {
  it("calculates correct hash for chain", () => {
    const prevHash = "0".repeat(64);
    const line = JSON.stringify({ step: "test" });
    const hash = calculateHash(prevHash, line);
    expect(hash).toBeDefined();
    expect(hash.length).toBe(64);
  });
});
