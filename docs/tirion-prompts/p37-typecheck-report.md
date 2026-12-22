Two changes. Do not run git commands yourself; do not commit. Read src/worktree.ts, src/fixer.ts, src/shepherd.ts, src/night.ts, src/acceptance.ts, config/targets.json, src/report/*.ts.

A. Type check. Real finding: a fix passed the tests and the SonarQube gate but broke type-checking (TS2741), because the crew only runs the test runner. Add an optional "typecheckCommand" per target in config/targets.json (hono: "npx tsc --noEmit -p tsconfig.build.json"), passed by night.ts as TYPECHECK_COMMAND (always set, empty when a target has none). Wherever the crew runs a target's tests (acceptance gate, Shepherd, guard), run the type check first; a type error fails the check with the first error lines as detail. Tell Tirion about the command in the fixer task. Log `typecheck_failed: <first error line>`.

B. Morning report, to be read by a person with coffee. In src/report:
- Open with a short plain-English "Last night" paragraph built only from the log numbers (no model call): how many fixed and merged, how many the reviewer or the proof rule refused and the single most telling reason, what broke, and what needs you. Honest tone, no boasting, one light touch of humour at most.
- Add a "Caught before merge" section: each pull request refused by the proof rule or reviewer with its reason and link. Count merge_proof merge=false and shepherd kept verdicts.
- The "Skipped on purpose" list must not repeat identical lines.
- Add `--audio`: also write <log>.morning-report.txt with a spoken version (under 120 words) and, on macOS only, create <log>.morning-report.m4a with `say -o` (use execFile, no shell); elsewhere skip with a message. 

Add tests for the new parsing and rendering. `env -u MODEL_CHAIN npx vitest run`, `npx tsc --noEmit` and `npm run plug-test` must pass.

C. Report bugs found by an outside audit of runs/2026-12-19-run-2.morning-report.md: it prints the word "undefined" eight times ("#undefined" in PR links, Gate "undefined", rule "undefined"), says 234 sweeps where the log has 240 sweep_start lines, and shows the main-branch gate as UNKNOWN. Make the parser and renderer correct for those logs (the log files are in runs/; test against them; never print the literal word undefined or NaN; a PR number or gate that is not known is shown as a dash). Count sweeps from the sweep_start lines.
D. Add npm script "report:all" that regenerates every runs/*.log morning report (md and html) using the current code, skipping logs with fewer than 20 lines.
