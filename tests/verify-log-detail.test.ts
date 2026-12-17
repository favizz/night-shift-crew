import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { verifyLogDetailed } from "../src/verify-log.js";
import { calculateHash } from "../src/verify-log.js";

describe("verify-log-detail", () => {
  it("verifies logs", () => {
    const tmpDir = "tests/tmp";
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir);

    const logPath = path.join(tmpDir, "test.log");
    
    // Valid 3-line chain
    const lines = [
      { id: 1 },
      { id: 2 },
      { id: 3 }
    ];
    let prevHash = "0".repeat(64);
    let logContent = "";
    for (const line of lines) {
      const lineStr = JSON.stringify(line);
      const hash = calculateHash(prevHash, lineStr);
      logContent += JSON.stringify({ ...line, hash }) + "\n";
      prevHash = hash;
    }
    fs.writeFileSync(logPath, logContent);

    expect(verifyLogDetailed(logPath)).toEqual({ ok: true, lines: 3 });

    // Break line 2
    const linesArr = logContent.trim().split("\n");
    const l2 = JSON.parse(linesArr[1]);
    l2.id = 99; // corrupt
    linesArr[1] = JSON.stringify(l2);
    fs.writeFileSync(logPath, linesArr.join("\n"));

    expect(verifyLogDetailed(logPath)).toEqual({ ok: false, lines: 3, brokenAt: 2 });
  });
});
