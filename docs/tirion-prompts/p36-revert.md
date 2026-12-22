Add a safety net: if a merge made by the crew breaks the base branch, the crew reverts it on its own. Do not run git commands yourself (the code you write runs git through the existing worktree manager); do not commit. Read src/fixer.ts, src/shepherd.ts, src/worktree.ts, src/github.ts, src/sonarqube.ts, src/planner.ts.

src/guard.ts, used by both the fixer and the Shepherd right after a successful merge:
1. Fetch origin/<base>, create a detached worktree at it, run the target's tests (one retry on failure).
2. Read the base branch's SonarQube quality gate once the analysis of the merge commit is there (poll up to 5 minutes; if it never appears, treat the gate as unknown, which is not a reason to revert).
3. The merge is broken if the tests fail twice, or the gate was OK immediately before the merge and is ERROR for the merge commit.
4. If broken: create branch revert/pr-<n> with `git revert` of exactly the squash merge commit, push, open a pull request titled "Revert: <title>" with the evidence, and merge it. If the revert cannot be applied or merged, add label needs-human and stop auto-merging for this target for the rest of the run.
5. Remember the lesson in <stateDir>/learned.json (issue key and rule, with the reason). The planner must skip learned issue keys, and the merge proof must treat a rule with a recorded revert as denylisted.
Log `post_merge_ok: PR #<n>`, `post_merge_broken: PR #<n> <reason>`, `auto_revert: PR #<n> reverted by PR #<m>`. A network or quota error here must not lose the check: record the pending check in state and do it at the start of the next sweep. Count reverts in the morning report ("Reverted" section).

Tests in tests/guard.test.ts with fakes: healthy merge, failing tests -> revert and lesson, gate OK->ERROR -> revert, gate already ERROR before -> no revert, revert fails -> needs-human and auto-merge stopped. `env -u MODEL_CHAIN npx vitest run`, `npx tsc --noEmit` and `npm run plug-test` must pass.
