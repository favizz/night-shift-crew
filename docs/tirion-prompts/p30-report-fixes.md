Fix two bugs in the morning report of this repo (TypeScript, vitest). Do not run git except nothing; do not commit.

Bug 1: src/report/render.ts uses `i.rule.split("typescript:")[1]` in four places. For rules like `javascript:S2201` this gives `undefined`. Add one small exported helper `shortRule(rule: string): string` in src/report/render.ts that returns the part after the first ":" (or the whole string if there is no ":"), and use it in all four places.

Bug 2: src/report/index.ts asks SonarQube for the project's quality gate without a branch, so it returns UNKNOWN for our repos. Add `&branch=main` to the project_status URL (use the target's base branch from config/targets.json if a field like baseBranch exists, otherwise "main"). In the report text, the label should still say "Main branch quality gate".

Add tests in tests/report-render.test.ts: a javascript:S2201 issue renders as `S2201` and never contains the word undefined; shortRule("typescript:S6841") is "S6841"; shortRule("S1") is "S1". Run `npx vitest run` and `npx tsc --noEmit` and make both pass. Keep the change small.
