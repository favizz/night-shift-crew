#!/usr/bin/env bash
# Supervises one night: scripts/supervise.sh [HOURS]   (default 6)
#
# Starts `npm run night -- --hours H --new-night` (under caffeinate when available) and
#   - restarts it ONCE, without --new-night, if it dies by itself before the end time;
#   - never restarts it after the end time;
#   - with DRILL_AFTER_MIN=<minutes> set, once, after that many minutes, waits (every 2 s, up to
#     20 minutes) until a `tirion` process runs inside the night's process tree, then SIGKILLs the
#     whole tree (night, sweeps, tirion), appends a line to runs/drills.log, waits 5 s and starts the
#     night again without --new-night, so that it resumes the same night with the same end time.
#     If no tirion process appears, there is no drill.
#
# Bash 3.2 and POSIX tools only. The SUPERVISE_* / NIGHT_CMD / TIRION_PATTERN variables exist for
# tests/supervise.test.ts (a fake night and a fake tirion); leave them alone for a real night.

cd "$(dirname "$0")/.." || exit 1

HOURS="${1:-6}"
HOUR_SECS="${SUPERVISE_HOUR_SECS:-3600}"
MIN_SECS="${SUPERVISE_MIN_SECS:-60}"
POLL_SECS="${SUPERVISE_POLL_SECS:-2}"
RESTART_WAIT_SECS="${SUPERVISE_RESTART_WAIT_SECS:-5}"
DRILL_WAIT_MAX_SECS="${SUPERVISE_DRILL_WAIT_MAX_SECS:-$((20 * MIN_SECS))}"
GRACE_SECS="${SUPERVISE_GRACE_SECS:-1800}"
RUNS_DIR="${SUPERVISE_RUNS_DIR:-runs}"
TIRION_PATTERN="${TIRION_PATTERN:-tirion}"
NIGHT_CMD="${NIGHT_CMD:-npm run night -- --hours $HOURS}"

case "$HOURS" in
  ''|*[!0-9.]*|.|*.*.*) echo "usage: $0 [HOURS]  (a positive number)" >&2; exit 2 ;;
esac

now() { date +%s; }
iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
say() { echo "$(iso) supervise: $*"; }

START=$(now)
WINDOW_SECS=$(awk -v h="$HOURS" -v u="$HOUR_SECS" 'BEGIN { printf "%d", h * u }')
END=$((START + WINDOW_SECS))

DRILL_AT=""
if [ -n "${DRILL_AFTER_MIN:-}" ]; then
  case "$DRILL_AFTER_MIN" in
    ''|*[!0-9]*) echo "DRILL_AFTER_MIN must be a whole number of minutes" >&2; exit 2 ;;
  esac
  DRILL_AT=$((START + DRILL_AFTER_MIN * MIN_SECS))
fi

NIGHT_PID=""

# Prints the pids of all descendants of $1, children before their own children.
descendants() {
  local c
  for c in $(pgrep -P "$1" 2>/dev/null); do
    echo "$c"
    descendants "$c"
  done
}

# SIGKILLs $1 and everything below it. Twice, in case something forked in between.
kill_tree() {
  local pass pids
  for pass in 1 2; do
    pids="$1 $(descendants "$1" | tr '\n' ' ')"
    kill -9 $pids 2>/dev/null
  done
}

# Prints the pid of a process in the night's tree whose command line contains the pattern.
find_tirion() {
  local p cmd
  for p in $(descendants "$NIGHT_PID"); do
    cmd=$(ps -o command= -p "$p" 2>/dev/null)
    case "$cmd" in
      *"$TIRION_PATTERN"*) echo "$p"; return 0 ;;
    esac
  done
  return 1
}

# start_night new|resume
start_night() {
  local extra=""
  [ "$1" = "new" ] && extra="--new-night"
  set -f
  # shellcheck disable=SC2086
  if [ -z "${SUPERVISE_NO_CAFFEINATE:-}" ] && command -v caffeinate >/dev/null 2>&1; then
    caffeinate -i $NIGHT_CMD $extra &
  else
    $NIGHT_CMD $extra &
  fi
  NIGHT_PID=$!
  set +f
  say "night started ($1) pid $NIGHT_PID, ends by $(date -u -r "$END" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$END" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)"
}

night_alive() { kill -0 "$NIGHT_PID" 2>/dev/null; }

reap() { { wait "$NIGHT_PID"; } 2>/dev/null; }

on_signal() {
  say "signal received, stopping the night"
  [ -n "$NIGHT_PID" ] && kill_tree "$NIGHT_PID"
  exit 130
}
trap on_signal INT TERM

# Waits for a tirion process, kills the tree, logs the drill and resumes. Returns 0 when it drilled.
drill() {
  local deadline tirion t
  deadline=$(($(now) + DRILL_WAIT_MAX_SECS))
  say "drill due: waiting for a tirion process (up to ${DRILL_WAIT_MAX_SECS}s)"
  while [ "$(now)" -lt "$deadline" ] && [ "$(now)" -lt "$END" ]; do
    night_alive || return 1
    tirion=$(find_tirion)
    if [ -n "$tirion" ]; then
      t=$(iso)
      kill_tree "$NIGHT_PID"
      reap
      mkdir -p "$RUNS_DIR"
      echo "drill: SIGKILL at $t while tirion was running; restarting" >> "$RUNS_DIR/drills.log"
      say "drill: SIGKILL at $t (tirion pid $tirion); restarting in ${RESTART_WAIT_SECS}s"
      sleep "$RESTART_WAIT_SECS"
      start_night resume
      return 0
    fi
    sleep "$POLL_SECS"
  done
  say "no tirion process appeared; no drill"
  return 1
}

DRILL_DONE=""
SELF_RESTARTS=0
start_night new

while true; do
  if ! night_alive; then
    reap
    if [ "$(now)" -ge "$END" ]; then
      say "night finished after its end time; done"
      exit 0
    fi
    if [ "$SELF_RESTARTS" -ge 1 ]; then
      say "night died again before its end time; giving up"
      exit 1
    fi
    SELF_RESTARTS=$((SELF_RESTARTS + 1))
    say "night died before its end time; restarting it once (resume)"
    start_night resume
    continue
  fi

  if [ "$(now)" -ge $((END + GRACE_SECS)) ]; then
    say "night still running ${GRACE_SECS}s after its end time; stopping it"
    kill_tree "$NIGHT_PID"
    reap
    exit 0
  fi

  if [ -n "$DRILL_AT" ] && [ -z "$DRILL_DONE" ] && [ "$(now)" -ge "$DRILL_AT" ] && [ "$(now)" -lt "$END" ]; then
    DRILL_DONE=1
    drill
    continue
  fi

  sleep 1
done
