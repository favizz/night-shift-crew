import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from 'url';

export function calculateHash(prevHash: string, line: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(prevHash + line);
  return hash.digest("hex");
}

export function verifyLogDetailed(logFilePath: string): { ok: boolean; lines: number; brokenAt?: number } {
  if (!fs.existsSync(logFilePath)) return { ok: true, lines: 0 };

  const lines = fs.readFileSync(logFilePath, "utf8").split("\n").filter(Boolean);
  let prevHash = "0".repeat(64);

  for (let i = 0; i < lines.length; i++) {
    const parts = JSON.parse(lines[i]);
    const { hash: currentHash, ...content } = parts;
    
    // Deterministic stringify
    const sortedKeys = Object.keys(content).sort((a, b) => a.localeCompare(b));
    const lineWithoutHash = JSON.stringify(content, sortedKeys);
    
    const expectedHash = calculateHash(prevHash, lineWithoutHash);
    if (currentHash !== expectedHash) {
      return { ok: false, lines: lines.length, brokenAt: i + 1 };
    }
    prevHash = currentHash;
  }
  return { ok: true, lines: lines.length };
}

export function verifyLog(logFilePath: string): boolean {
  return verifyLogDetailed(logFilePath).ok;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const runsDir = path.resolve("runs");
    let name = process.argv[2];

    if (!name) {
      const files = fs.readdirSync(runsDir)
        .filter(f => f.endsWith('.log'))
        .map(f => ({ name: f, time: fs.statSync(path.join(runsDir, f)).mtime.getTime() }))
        .sort((a, b) => b.time - a.time);
      
      if (files.length === 0) {
        console.error("No log files found in runs/");
        process.exit(1);
      }
      name = files[0].name;
    } else {
      name = path.basename(name);
      if (!/^\d{4}-\d{2}-\d{2}-run-\d+\.log$/.test(name)) {
        console.error("Invalid log filename format.");
        process.exit(1);
      }
    }

    const logFile = path.join(runsDir, name);
    if (!verifyLog(logFile)) {
      console.error("Log verification failed!");
      process.exit(1);
    }
}
