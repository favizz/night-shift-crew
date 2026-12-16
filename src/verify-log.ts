import crypto from "crypto";
import fs from "fs";
import path from "path";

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
    const lineWithoutHash = JSON.stringify(content);
    
    const expectedHash = calculateHash(prevHash, lineWithoutHash);
    if (currentHash !== expectedHash) {
      return false;
    }
    prevHash = currentHash;
  }
  return true;
}

if (require.main === module) {
  // Simple cli implementation for verify-log
  const logFile = process.argv[2];
  if (!verifyLog(logFile)) {
    console.error("Log verification failed!");
    process.exit(1);
  }
}
