import crypto from "crypto";
import fs from "fs";

export function calculateHash(prevHash: string, line: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(prevHash + line);
  return hash.digest("hex");
}

export function verifyLog(logFilePath: string): boolean {
  if (!fs.existsSync(logFilePath)) return true;

  const lines = fs.readFileSync(logFilePath, "utf8").split("\n").filter(Boolean);
  let prevHash = "0".repeat(64);

  for (const line of lines) {
    const parts = JSON.parse(line);
    const { hash: currentHash, ...content } = parts;
    
    // Deterministic stringify
    const sortedKeys = Object.keys(content).sort((a, b) => a.localeCompare(b));
    const lineWithoutHash = JSON.stringify(content, sortedKeys);
    
    const expectedHash = calculateHash(prevHash, lineWithoutHash);
    if (currentHash !== expectedHash) {
      return false;
    }
    prevHash = currentHash;
  }
  return true;
}

import { fileURLToPath } from 'url';
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const logFile = process.argv[2];
  if (!verifyLog(logFile)) {
    console.error("Log verification failed!");
    process.exit(1);
  }
}
