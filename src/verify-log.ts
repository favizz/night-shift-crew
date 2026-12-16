import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from 'url';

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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let logFile = process.argv[2];
  const runsDir = path.resolve("runs");

  if (!logFile) {
    const files = fs.readdirSync(runsDir)
      .filter(f => f.endsWith('.log'))
      .map(f => ({ name: f, time: fs.statSync(path.join(runsDir, f)).mtime.getTime() }))
      .sort((a, b) => b.time - a.time);
    
    if (files.length === 0) {
      console.error("No log files found in runs/");
      process.exit(1);
    }
    logFile = path.join(runsDir, files[0].name);
  } else {
    const resolvedPath = path.resolve(logFile);
    const relativePath = path.relative(runsDir, resolvedPath);
    
    if (relativePath.startsWith("..") || path.isAbsolute(relativePath) || relativePath === "") {
        console.error("Access denied: File must be inside the runs/ directory.");
        process.exit(1);
    }
    logFile = resolvedPath;
  }

  if (!verifyLog(logFile)) {
    console.error("Log verification failed!");
    process.exit(1);
  }
}
