/** The evidence behind a merge decision, gathered the same way by the fixer and the Shepherd. */
import fs from "fs";
import { loadLearned } from "./guard.js";
import type { Logger } from "./logger.js";
import { LineCoverage, changedNewLines, decideMerge, uncoveredChangedLines } from "./proof.js";
import { Review, reviewChange } from "./reviewer.js";
import type { GitWorktreeManager, PrChange } from "./worktree.js";

/** Null when config/denylist.json cannot be read; then nothing is merged automatically. */
export function loadDenylist(): string[] | null {
  try {
    const { rules } = JSON.parse(fs.readFileSync("./config/denylist.json", "utf-8"));
    return Array.isArray(rules) ? rules : null;
  } catch {
    return null;
  }
}

export interface ChangeProof {
  /** Empty when the change may be merged. */
  reasons: string[];
  path: string;
  coverage: LineCoverage | null;
  review: Review;
}

/** Collect coverage, run the reviewer, and decide. */
export async function proveMerge(input: {
  worktreeManager: Pick<GitWorktreeManager, "coverageForFile">;
  worktreePath: string;
  prNumber: number;
  change: PrChange;
  rule: string;
  /** The file to name when the change is not in exactly one file. */
  fallbackPath: string;
  /** What the reviewer is told the change was meant to do. */
  task: (path: string) => string;
  gate: string;
  denylist: string[] | null;
  /** Where learned.json is: a rule whose merge was reverted counts as denylisted. */
  stateDir?: string;
  ask: (prompt: string) => Promise<string | null>;
  logger: Logger;
}): Promise<ChangeProof> {
  const { change, worktreePath, prNumber, denylist, logger } = input;
  const oneFile = change.files.length === 1;
  const path = oneFile ? change.files[0] : input.fallbackPath;

  let coverage: LineCoverage | null = null;
  if (oneFile) {
    try {
      const lcov = await input.worktreeManager.coverageForFile(worktreePath, path);
      if (lcov !== null) coverage = uncoveredChangedLines(lcov, path, changedNewLines(change.unifiedDiff));
    } catch (err: unknown) {
      logger.warnLegacy(`coverage_failed: PR #${prNumber} ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const review = await reviewChange({
    prNumber,
    request: {
      task: input.task(path),
      claimedSolution: "The workspace diff fixes this issue and changes nothing else.",
      diff: change.unifiedDiff,
    },
    ask: input.ask,
    logger,
  });

  const learned = loadLearned(input.stateDir);
  const { reasons } = decideMerge({
    rule: input.rule,
    path,
    denylist: [...(denylist ?? []), ...(learned ?? []).flatMap((lesson) => (lesson.rule ? [lesson.rule] : []))],
    diffLines: change.linesChanged,
    maxAutoLines: Number(process.env.MAX_AUTO_MERGE_LINES || "10"),
    coverage,
    gate: input.gate,
    review,
  });
  if (!oneFile) reasons.unshift(`the pull request changes ${change.files.length} files, not exactly one`);
  if (!denylist) reasons.unshift("config/denylist.json could not be read");
  if (!learned) reasons.unshift("learned.json could not be read");

  return { reasons, path, coverage, review };
}
