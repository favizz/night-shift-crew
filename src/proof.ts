/**
 * The merge rule: a change is merged without a person only when it is proven.
 * Everything here is pure; the evidence is gathered by the fixer.
 */
import type { AdversarialVerdict } from "@future-agi/omega-core";

const NON_PRODUCT_DIRS = new Set([
  "benchmarks",
  "test",
  "tests",
  "__tests__",
  "examples",
  "docs",
  "scripts",
  "perf-measures",
]);

export function isProductCode(filePath: string): boolean {
  const dirs = filePath.split("/");
  const name = dirs.pop() ?? "";
  if (dirs.some((dir) => NON_PRODUCT_DIRS.has(dir))) return false;
  return !/\.(test|spec)\./.test(name) && !name.endsWith(".d.ts");
}

/** The new-file line numbers that a unified diff of one file adds or modifies. */
export function changedNewLines(unifiedDiff: string): number[] {
  const changed: number[] = [];
  let next = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of unifiedDiff.split("\n")) {
    // Outside a hunk only a header counts, so "+++ b/file" is never taken for an added line.
    if (oldLeft <= 0 && newLeft <= 0) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        oldLeft = Number(hunk[1] ?? 1);
        next = Number(hunk[2]);
        newLeft = Number(hunk[3] ?? 1);
      }
      continue;
    }
    if (line.startsWith("+")) {
      changed.push(next++);
      newLeft--;
    } else if (line.startsWith("-")) {
      oldLeft--;
    } else if (!line.startsWith("\\")) {
      next++;
      oldLeft--;
      newLeft--;
    }
  }
  return changed;
}

export interface LineCoverage {
  /** Changed executable lines the tests never ran. */
  uncovered: number[];
  /** Changed executable lines the tests ran. */
  covered: number[];
  anyHit: boolean;
}

/** An lcov SF path is relative to the project root, or absolute. */
function isSameFile(recordPath: string, filePath: string): boolean {
  if (recordPath.startsWith("/")) return recordPath.endsWith(`/${filePath}`);
  return recordPath.replace(/^\.\//, "") === filePath;
}

/** Lines without a DA record are not executable and are ignored. */
export function uncoveredChangedLines(lcovText: string, filePath: string, lines: readonly number[]): LineCoverage {
  const hits = new Map<number, number>();
  let inFile = false;
  for (const raw of lcovText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      inFile = isSameFile(line.slice(3), filePath);
    } else if (line === "end_of_record") {
      inFile = false;
    } else if (inFile && line.startsWith("DA:")) {
      const [number, count] = line.slice(3).split(",").map(Number);
      hits.set(number, Math.max(hits.get(number) ?? 0, count));
    }
  }
  const executable = lines.filter((n) => hits.has(n));
  const covered = executable.filter((n) => hits.get(n)! > 0);
  const uncovered = executable.filter((n) => !(hits.get(n)! > 0));
  return { uncovered, covered, anyHit: covered.length > 0 };
}

/** Model text made safe for a log line or a list item. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

export interface MergeInput {
  rule: string;
  path: string;
  denylist: readonly string[];
  diffLines: number;
  maxAutoLines: number;
  /** Null when the coverage is unknown. */
  coverage: Pick<LineCoverage, "uncovered" | "anyHit"> | null;
  gate: string;
  review: { verdict: AdversarialVerdict; refutation?: string; couldNotRun?: boolean };
}

export interface MergeDecision {
  merge: boolean;
  reasons: string[];
}

export function decideMerge(input: MergeInput): MergeDecision {
  const { rule, path, denylist, diffLines, maxAutoLines, coverage, gate, review } = input;
  const reasons: string[] = [];

  if (denylist.includes(rule)) reasons.push(`rule ${rule} is on the denylist`);
  if (!isProductCode(path)) reasons.push(`${path} is not product code`);
  // Written this way so that a limit that is not a number refuses the merge.
  if (!(diffLines <= maxAutoLines)) {
    reasons.push(`the change is ${diffLines} lines; the auto-merge limit is ${maxAutoLines}`);
  }
  if (!coverage) {
    reasons.push("test coverage of the change is unknown");
  } else {
    if (!coverage.anyHit) reasons.push("no changed executable line is run by the tests");
    if (coverage.uncovered.length > 0) {
      reasons.push(`the tests do not run changed line(s) ${coverage.uncovered.join(", ")}`);
    }
  }
  if (gate !== "OK") reasons.push(`the SonarQube quality gate is ${gate}, not OK`);
  if (review.couldNotRun) {
    reasons.push("the reviewer could not run");
  } else if (review.verdict === "likely_wrong") {
    reasons.push(`the reviewer found a problem: ${oneLine(review.refutation ?? "no detail given")}`);
  } else if (review.verdict !== "likely_correct") {
    reasons.push("the reviewer could not confirm the change is safe");
  }

  return { merge: reasons.length === 0, reasons };
}
