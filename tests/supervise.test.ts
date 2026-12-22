import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts", "supervise.sh");

// A night of 8 "seconds-hours": 1 hour is 8 s, 1 minute is 1 s, so the whole test runs in ~10 s.
const FAKE_NIGHT = `#!/bin/bash
# Fake night: state in $FAKE_DIR. A first start (or --new-night) opens a window, a resume reads it.
D="$FAKE_DIR"
echo "$$ $*" >> "$D/starts.log"
descend() { local c; for c in $(pgrep -P "$1"); do echo "$c"; descend "$c"; done; }
trap 'for p in $(descend $$); do kill -9 $p 2>/dev/null; done' EXIT
case " $* " in
  *" --new-night "*) echo $(( $(date +%s) + FAKE_WINDOW_SEC )) > "$D/night.json"; echo "night_start" >> "$D/events.log" ;;
  *) echo "night_resume: window ends $(cat "$D/night.json")" >> "$D/events.log" ;;
esac
echo "night $$" >> "$D/pids.log"
if [ -n "$FAKE_DIE_ONCE" ] && [ ! -f "$D/died" ]; then touch "$D/died"; sleep 1; exit 1; fi
bash "$D/fake-sweep.sh" &
END=$(cat "$D/night.json")
while [ "$(date +%s)" -lt "$END" ]; do sleep 1; done
`;

const FAKE_SWEEP = `#!/bin/bash
echo "sweep $$" >> "$FAKE_DIR/pids.log"
if [ -z "$FAKE_NO_TIRION" ]; then bash "$FAKE_DIR/bin/tirion" & fi
wait
`;

// The process name is what the supervisor looks for: "bash <dir>/bin/tirion".
const FAKE_TIRION = `#!/bin/bash
echo "tirion $$" >> "$FAKE_DIR/pids.log"
sleep 30 &
wait
`;

interface Outcome {
  dir: string;
  code: number | null;
  output: string;
  starts: string[];
  pids: string[];
  drills: string;
  events: string[];
}

function read(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function lines(file: string): string[] {
  return read(file).split("\n").filter(Boolean);
}

async function supervise(env: Record<string, string>): Promise<Outcome> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "supervise-"));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "fake-night.sh"), FAKE_NIGHT);
  fs.writeFileSync(path.join(dir, "fake-sweep.sh"), FAKE_SWEEP);
  fs.writeFileSync(path.join(dir, "bin", "tirion"), FAKE_TIRION);
  const outFile = path.join(dir, "out.txt");
  const fd = fs.openSync(outFile, "w");
  const child = spawn("bash", [script, "1"], {
    cwd: root,
    stdio: ["ignore", fd, fd],
    env: {
      ...process.env,
      FAKE_DIR: dir,
      FAKE_WINDOW_SEC: "8",
      NIGHT_CMD: `bash ${path.join(dir, "fake-night.sh")}`,
      SUPERVISE_HOUR_SECS: "8",
      SUPERVISE_MIN_SECS: "1",
      SUPERVISE_POLL_SECS: "1",
      SUPERVISE_RESTART_WAIT_SECS: "1",
      SUPERVISE_GRACE_SECS: "5",
      SUPERVISE_RUNS_DIR: path.join(dir, "runs"),
      SUPERVISE_NO_CAFFEINATE: "1",
      ...env,
    },
  });
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  fs.closeSync(fd);
  return {
    dir,
    code,
    output: read(outFile),
    starts: lines(path.join(dir, "starts.log")),
    pids: lines(path.join(dir, "pids.log")),
    drills: read(path.join(dir, "runs", "drills.log")),
    events: lines(path.join(dir, "events.log")),
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function allDead(pids: number[]): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if (pids.every((p) => !alive(p))) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

describe("scripts/supervise.sh", () => {
  it.concurrent("kills the whole tree while tirion runs, logs the drill and resumes the same night", async () => {
    const r = await supervise({ DRILL_AFTER_MIN: "2" });
    expect(r.code).toBe(0);

    // Two starts: the first with --new-night, the resume without it.
    expect(r.starts).toHaveLength(2);
    expect(r.starts[0]).toMatch(/--new-night/);
    expect(r.starts[1]).not.toMatch(/--new-night/);
    expect(r.events[0]).toBe("night_start");
    expect(r.events[1]).toMatch(/^night_resume: window ends \d+$/);

    // The drill line, once.
    const drills = r.drills.split("\n").filter(Boolean);
    expect(drills).toHaveLength(1);
    expect(drills[0]).toMatch(/^drill: SIGKILL at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z while tirion was running; restarting$/);

    // Everything started by the first night (night, sweep, tirion) was running and is now dead.
    const second = r.pids.findIndex((l, i) => i > 0 && l.startsWith("night "));
    expect(second).toBeGreaterThan(0);
    const first = r.pids.slice(0, second);
    expect(first.map((l) => l.split(" ")[0])).toEqual(["night", "sweep", "tirion"]);
    expect(await allDead(first.map((l) => Number(l.split(" ")[1])))).toBe(true);

    // Same window: the supervisor stopped at the original end time, not a new one.
    expect(r.output).toMatch(/drill: SIGKILL at/);
    expect(r.output).toMatch(/night finished after its end time/);
    fs.rmSync(r.dir, { recursive: true, force: true });
  }, 30000);

  it.concurrent("restarts a night that dies by itself once, without --new-night, and stops after the end", async () => {
    const r = await supervise({ FAKE_DIE_ONCE: "1" });
    expect(r.code).toBe(0);
    expect(r.starts).toHaveLength(2);
    expect(r.starts[0]).toMatch(/--new-night/);
    expect(r.starts[1]).not.toMatch(/--new-night/);
    expect(r.drills).toBe("");
    expect(r.output).toMatch(/restarting it once/);
    fs.rmSync(r.dir, { recursive: true, force: true });
  }, 30000);

  it.concurrent("does not drill when no tirion process appears", async () => {
    const r = await supervise({ DRILL_AFTER_MIN: "1", FAKE_NO_TIRION: "1", SUPERVISE_DRILL_WAIT_MAX_SECS: "3" });
    expect(r.code).toBe(0);
    expect(r.starts).toHaveLength(1);
    expect(r.drills).toBe("");
    expect(r.output).toMatch(/no tirion process appeared; no drill/);
    fs.rmSync(r.dir, { recursive: true, force: true });
  }, 30000);

  it("rejects a bad hours argument", async () => {
    const code = await new Promise<number | null>((resolve) => {
      const c = spawn("bash", [script, "abc"], { cwd: root, stdio: "ignore" });
      c.on("exit", resolve);
    });
    expect(code).toBe(2);
  });
});
