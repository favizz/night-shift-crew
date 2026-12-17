import fs from "fs";
import path from "path";

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(
  lockFile: string,
  isAlive: (pid: number) => boolean = defaultIsAlive
): { ok: true; stale?: number } | { ok: false; pid: number } {
  try {
    if (fs.existsSync(lockFile)) {
      const content = fs.readFileSync(lockFile, "utf8").trim();
      const existingPid = Number.parseInt(content, 10);
      if (!Number.isNaN(existingPid)) {
        if (existingPid === process.pid) {
          return { ok: true };
        }
        if (isAlive(existingPid)) {
          return { ok: false, pid: existingPid };
        }
        // Stale lock
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        fs.writeFileSync(lockFile, String(process.pid), "utf8");
        return { ok: true, stale: existingPid };
      }
    }
  } catch {
    // If reading fails or unreadable, treat as not locked or overwrite
  }

  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    // Use flag 'wx' or write directly. The prompt says "Otherwise write process.pid to lockFile (create the directory if needed)"
    fs.writeFileSync(lockFile, String(process.pid), "utf8");
    return { ok: true };
  } catch (err) {
    // If write fails due to concurrent race or permissions
    return { ok: false, pid: 0 };
  }
}

export function releaseLock(lockFile: string): void {
  try {
    if (fs.existsSync(lockFile)) {
      const content = fs.readFileSync(lockFile, "utf8").trim();
      const existingPid = Number.parseInt(content, 10);
      if (existingPid === process.pid) {
        fs.unlinkSync(lockFile);
      }
    }
  } catch {
    // ignore
  }
}

export function findOrphanTirionPids(psOutput: string, worktreesDir: string): number[] {
  const lines = psOutput.split("\n");
  const pids: number[] = [];
  const normalizedWorktreesDir = path.resolve(worktreesDir);
  const currentPid = process.pid;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Match line format: pid followed by space/command
    const match = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;

    const pid = Number.parseInt(match[1], 10);
    const cmd = match[2];

    if (pid === currentPid) continue;

    const lowerCmd = cmd.toLowerCase();
    if (lowerCmd.includes("tirion") && cmd.includes(worktreesDir)) {
      pids.push(pid);
    }
  }

  return pids;
}
