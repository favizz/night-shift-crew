Add a "nudge" for lost SonarQube analysis triggers. Real incident: after the crew opened hono PR #76, SonarQube Cloud never started analysing it (the GitHub webhook was lost) and the crew waited 18 minutes; closing and reopening the PR started the analysis within seconds. Do not run git; do not commit.

1. src/github.ts: add `public async reopenPullRequest(pullNumber: number): Promise<void>` that PATCHes the pull request to state "closed", waits 2 seconds, then PATCHes it to state "open", and logs `analysis_nudged: PR #<n> closed and reopened to restart the SonarQube analysis` with the same logger the class already uses (infoLegacy is fine).

2. src/sonarqube.ts: extend pollQualityGate with an optional 5th parameter `nudge?: () => Promise<void>` and an optional 6th `nudgeAfterMs = 180000`. While waiting for the expected commit (the branch that logs "Waiting for PR ... to update to commit"), if the PR still has no commit for the expected sha after nudgeAfterMs since polling started, and the nudge has not been used yet in this call, call `await nudge()` once (catch and log any error, never throw), then keep waiting as before.

3. src/fixer.ts: where pollQualityGate is called (around line 275), pass a nudge that calls the existing GitHub client's reopenPullRequest(prNumber). Use whatever field name fixer.ts already uses for its GitHub client.

4. Tests in a new file tests/analysis-nudge.test.ts: (a) with fake timers or a tiny nudgeAfterMs and a fake listPullRequests that never shows the sha, the nudge is called exactly once; (b) when the sha shows up before nudgeAfterMs, the nudge is never called; (c) if nudge throws, pollQualityGate keeps going and does not throw.

Run `env -u MODEL_CHAIN npx vitest run` and `npx tsc --noEmit`; both must pass. Keep it small.
