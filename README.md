# Omega SonarQube Night Shift Crew

This project provides an automated Omega agent team to plan and fix SonarQube code smells overnight in a target TypeScript repository.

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

## Architecture

- **Planner Agent**: Reads open SonarQube code smells, prioritizes them by severity, and queues them.
- **Fixer Agent**: Manages the life cycle of each fix:
  1. Creates an isolated git worktree.
  2. Invokes the `tirion` CLI to fix the code smell.
  3. Verifies with `npm test`.
  4. Commits and pushes the fix to a new branch.
  5. Opens a Pull Request.
  6. Polls the SonarQube Quality Gate status on the PR.
  7. Merges upon success and cleans up the worktree.
- **Checkpointing**: Every state change is saved atomically to `checkpoint.json` on disk, allowing crash recovery and resumption.
- **Logs**: Detailed, timestamped logs are written to the `runs/` directory, with secrets automatically redacted.
