Two small fixes in src/verify-log.ts and its tests (tests/verify-summary.test.ts). Do not touch anything else. Never read or mention any file whose name starts with ".env" in a shell command.

1. The last line of the table says `Overall: FAIL (hash chain intact)` even when the hash chain check PASSED and a different check failed. Make it `Overall: PASS` when no row is FAIL, and `Overall: FAIL (failed: <names of the FAIL rows, comma separated>)` otherwise.

2. The row "kills detected (stale_lock, sweep_resume)" counts one real kill as three (a real run logged `stale_lock: previous night (pid N) did not exit cleanly; resuming`, then `stale_lock: previous run (pid M) did not exit cleanly; resuming`, then `sweep_resume: ...`). Change it: the row "kills of the night process (stale_lock: previous night)" counts only lines that start with `stale_lock: previous night`; add an info row "sweeps resumed after a kill (sweep_resume)" that counts lines starting with `sweep_resume:`. Update the unit tests so a log with exactly those three lines gives 1 and 1.

Run `env -u MODEL_CHAIN npx vitest run tests/verify-summary.test.ts` and `npx tsc --noEmit` and make sure both pass. Do not run git.
