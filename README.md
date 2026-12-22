# Omega SonarQube Night Shift Crew

Automated SonarQube fixer.

## Configuration

A pull request is merged automatically only when the change is proven:

- the rule is not listed in `config/denylist.json`;
- the change is in one product-code file (not tests, examples, docs, scripts, benchmarks or `*.d.ts`);
- it is at most `MAX_AUTO_MERGE_LINES` lines (default 10);
- coverage is known, the tests run at least one changed executable line and miss none;
- the SonarQube quality gate is OK;
- a second Tirion session in Ask mode, asked to refute the change, answers that it is correct.

Anything else is labeled `needs-approval`, with the reasons in a PR comment. `MERGE_MODE=off` disables merging. `config/allowlist.json` no longer decides what is merged.

Coverage comes from `COVERAGE_COMMAND` (`coverageCommand` in `config/targets.json`), a Vitest command that writes an `lcov` report. A target without one is never merged automatically.

## Safety net after a merge

After every merge by the Fixer or the Shepherd, the crew tests a detached worktree of `origin/<base>` (one retry) and waits up to 5 minutes for SonarQube to analyse the merge commit. The merge is broken when the tests fail twice, or the base branch's quality gate was OK just before the merge and is ERROR for the merge commit. A broken merge is taken back: `git revert` of the squash commit on `revert/pr-<n>`, a pull request `Revert: <title>` with the evidence, merged by the crew. If that cannot be applied or merged, the pull request is labeled `needs-human` and nothing more is merged automatically for that target for the rest of the run (the night window, or the process when started by hand). Auto-merging is also held while a known-broken merge still waits to be reverted.

`state/<target>/learned.json` keeps the lesson: the planner skips the issue, and the rule counts as denylisted. Delete an entry to lift it. A check that a quota or network error interrupted stays in `state/<target>/guard.json` and is done at the start of the next sweep.

## Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment:**
   Copy `.env.example` to `.env` and fill in your credentials. `SONAR_PROJECT_KEY` is required. `BASE_BRANCH` defaults to `main`.
   ```bash
   cp .env.example .env
   ```

3. **Build:**
   ```bash
   npm run build
   ```

4. **Run:**
   The process automatically checkpoints its progress. If interrupted, simply run it again to resume from the last saved state.
   ```bash
   npm start
   ```

   You can override the test command using the `TEST_COMMAND` environment variable (default: `npm test`).

   Use `--max-issues N` to limit the number of issues processed in one run.
   Use `--reset` to clear the current checkpoint and start fresh.

   To verify log integrity and print a PASS/FAIL summary table (default: the newest log in `runs/`; exit 1 if the hash chain is broken):
   ```bash
   npm run verify -- 2026-12-17-run-3.log
   ```
   The table shows the line count, hash chain, first and last timestamp, the longest stretch without a process start/restart marker (`night_start`, `night_resume`, `stale_lock`, `sweep_resume`; PASS at 6 hours or more), kills and resumes, workflow, merge, verdict, gate and issue counts, and any `post_merge_broken` or `auto_revert`. `npm run verify-log` is the same command.

## Supervising a night

```bash
scripts/supervise.sh 6                     # a night of 6 hours
DRILL_AFTER_MIN=90 scripts/supervise.sh 6  # and kill it once, 90 minutes in, while tirion runs
```

The supervisor starts `npm run night -- --hours H --new-night` (under `caffeinate` when available). It restarts the night once, without `--new-night`, if it dies before its end time, and never after it. With `DRILL_AFTER_MIN` it waits (every 2 s, up to 20 minutes) for a `tirion` process in the night's process tree, SIGKILLs the whole tree, appends `drill: SIGKILL at <iso time> while tirion was running; restarting` to `runs/drills.log`, waits 5 seconds and starts the night again without `--new-night`. The night then takes over the stale lock (`stale_lock`), keeps the same run log and window end (`night_resume: window ends <iso>`) and resumes the interrupted sweep (`sweep_resume`). `tests/supervise.test.ts` checks this with a fake night and a fake tirion.

## Pull-the-plug test

```bash
npm install
npm run plug-test
```

No accounts, API keys or network are needed. The real crew (`src/index.ts`) fixes three smells in a temporary repository, against a fake SonarQube, GitHub and coding agent. It is SIGKILLed while the agent is editing, killed again right after a pull request is created, and started a third time. The test prints a PASS/FAIL table and exits 1 on any failure, keeping its temporary directory for inspection.

`GITHUB_API_URL` (default `https://api.github.com`) and `SONAR_HOST_URL` point the crew at other servers.

## Architecture

- **Planner Agent**: Reads open SonarQube code smells, prioritizes them by severity, and queues them.
- **Fixer Agent**: Manages the life cycle of each fix:
  1. Creates an isolated git worktree.
  2. Invokes the `tirion` CLI to fix the code smell.
  3. Verifies with `npm test`.
  4. Commits and pushes the fix to a new branch.
  5. Opens a Pull Request.
  6. Polls the SonarQube Quality Gate status on the PR.
  7. Merges only a proven change (see Configuration), otherwise asks for approval, and cleans up the worktree.
- **Shepherd Agent**: After the Fixer in every `--sweep`, works through the open `fix/sonar-*` pull requests of the target (not those from forks), oldest first and product code first. It merges the current base into the branch in a local worktree, runs the tests and the reviewer, and applies the same merge rule: a proven pull request is merged, anything else gets one comment with the reasons and the `needs-approval` label. It never closes a pull request. Each head commit is judged once (`state/<target>/shepherd.json`). `SHEPHERD_BATCH` (default 3) limits the judgements per sweep, `SHEPHERD=off` disables it, and with `MERGE_MODE=off` it comments but does not merge. A quota or network error ends it until the next sweep.
- **Checkpointing**: Every state change is saved atomically to `checkpoint.json` on disk, allowing crash recovery and resumption.
- **Logs**: Detailed, timestamped logs are written to the `runs/` directory, with secrets automatically redacted.
