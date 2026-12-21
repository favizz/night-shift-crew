import { describe, it, expect } from "vitest";
import {
  MergeInput,
  changedNewLines,
  decideMerge,
  isProductCode,
  uncoveredChangedLines,
} from "../src/proof.js";

describe("isProductCode", () => {
  it.each(["benchmarks", "test", "tests", "__tests__", "examples", "docs", "scripts", "perf-measures"])(
    "is false for anything under %s/, at any depth",
    (dir) => {
      expect(isProductCode(`${dir}/a.ts`)).toBe(false);
      expect(isProductCode(`packages/x/${dir}/deep/a.ts`)).toBe(false);
    }
  );

  it.each(["src/a.test.ts", "src/a.test.tsx", "src/a.spec.js", "src/types.d.ts", "global.d.ts"])(
    "is false for %s",
    (file) => expect(isProductCode(file)).toBe(false)
  );

  it.each([
    "src/hono.ts",
    "index.ts",
    "src/test-utils/x.ts",
    "src/testing.ts",
    "src/docs.ts",
    "src/spec.ts",
    "src/latest.ts",
    "src/d.ts",
  ])("is true for %s", (file) => expect(isProductCode(file)).toBe(true));
});

describe("changedNewLines", () => {
  const header = "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n";

  it("numbers added and modified lines in the new file, skipping context", () => {
    const diff = `${header}@@ -10,4 +10,5 @@ function f() {\n a\n-b\n+B\n+B2\n c\n d\n`;
    expect(changedNewLines(diff)).toEqual([11, 12]);
  });

  it("handles several hunks, omitted counts and new files", () => {
    expect(changedNewLines(`${header}@@ -3 +3 @@\n-a\n+A\n@@ -20,0 +21,2 @@\n+x\n+y\n`)).toEqual([3, 21, 22]);
    expect(changedNewLines("--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n")).toEqual([1, 2]);
  });

  it("returns nothing for a pure deletion or an empty diff", () => {
    expect(changedNewLines(`${header}@@ -5,2 +4,0 @@\n-a\n-b\n`)).toEqual([]);
    expect(changedNewLines("")).toEqual([]);
  });

  it("takes content that looks like a header for content inside a hunk", () => {
    expect(changedNewLines(`${header}@@ -1 +1,2 @@\n--- old\n+++ i;\n+@@ -9 +9 @@\n`)).toEqual([1, 2]);
  });

  it("ignores the no-newline marker", () => {
    const diff = `${header}@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n`;
    expect(changedNewLines(diff)).toEqual([1]);
  });

  it("starts again at the next file's header", () => {
    const diff = `${header}@@ -1 +1 @@\n-a\n+A\n${header}@@ -7 +7 @@\n-b\n+B\n`;
    expect(changedNewLines(diff)).toEqual([1, 7]);
  });
});

describe("uncoveredChangedLines", () => {
  const lcov = "TN:\nSF:src/a.ts\nDA:1,4\nDA:2,0\nDA:3,1\nLF:3\nend_of_record\nSF:src/b.ts\nDA:5,9\nend_of_record\n";

  it("separates hit and unhit changed lines and ignores lines without a record", () => {
    expect(uncoveredChangedLines(lcov, "src/a.ts", [1, 2, 4])).toEqual({ uncovered: [2], covered: [1], anyHit: true });
  });

  it("has no hit when every changed executable line is unhit, or none is executable", () => {
    expect(uncoveredChangedLines(lcov, "src/a.ts", [2])).toEqual({ uncovered: [2], covered: [], anyHit: false });
    expect(uncoveredChangedLines(lcov, "src/a.ts", [4, 5])).toEqual({ uncovered: [], covered: [], anyHit: false });
  });

  it("reads only the records of the file", () => {
    expect(uncoveredChangedLines(lcov, "a.ts", [1, 2]).anyHit).toBe(false);
    expect(uncoveredChangedLines(lcov, "src/c.ts", [1])).toEqual({ uncovered: [], covered: [], anyHit: false });
  });

  it("accepts absolute and ./ paths, and CRLF", () => {
    const absolute = "SF:/w/t/src/a.ts\r\nDA:1,1\r\nend_of_record\r\n";
    expect(uncoveredChangedLines(absolute, "src/a.ts", [1]).anyHit).toBe(true);
    expect(uncoveredChangedLines("SF:./src/a.ts\nDA:1,1\nend_of_record", "src/a.ts", [1]).anyHit).toBe(true);
  });

  it("counts a line as hit when any record of the file hit it", () => {
    const twice = "SF:src/a.ts\nDA:1,0\nend_of_record\nSF:src/a.ts\nDA:1,2\nend_of_record\n";
    expect(uncoveredChangedLines(twice, "src/a.ts", [1])).toEqual({ uncovered: [], covered: [1], anyHit: true });
  });
});

describe("decideMerge", () => {
  const proven: MergeInput = {
    rule: "typescript:S7764",
    path: "src/a.ts",
    denylist: ["typescript:S6544"],
    diffLines: 10,
    maxAutoLines: 10,
    coverage: { uncovered: [], anyHit: true },
    gate: "OK",
    review: { verdict: "likely_correct" },
  };

  it("merges a proven change", () => {
    expect(decideMerge(proven)).toEqual({ merge: true, reasons: [] });
  });

  it.each<[string, Partial<MergeInput>, string]>([
    ["a denied rule", { rule: "typescript:S6544" }, "rule typescript:S6544 is on the denylist"],
    ["a test file", { path: "tests/a.ts" }, "tests/a.ts is not product code"],
    ["a large change", { diffLines: 11 }, "the change is 11 lines; the auto-merge limit is 10"],
    ["a limit that is not a number", { maxAutoLines: NaN }, "the change is 10 lines; the auto-merge limit is NaN"],
    ["unknown coverage", { coverage: null }, "test coverage of the change is unknown"],
    ["no hit line", { coverage: { uncovered: [], anyHit: false } }, "no changed executable line is run by the tests"],
    ["an unhit line", { coverage: { uncovered: [3, 4], anyHit: true } }, "the tests do not run changed line(s) 3, 4"],
    ["a failed gate", { gate: "ERROR" }, "the SonarQube quality gate is ERROR, not OK"],
    [
      "a refuted change",
      { review: { verdict: "likely_wrong", refutation: "it now throws\non null" } },
      "the reviewer found a problem: it now throws on null",
    ],
    [
      "a refutation without detail",
      { review: { verdict: "likely_wrong" } },
      "the reviewer found a problem: no detail given",
    ],
    ["an unsure reviewer", { review: { verdict: "uncertain" } }, "the reviewer could not confirm the change is safe"],
    ["a reviewer that did not run", { review: { verdict: "uncertain", couldNotRun: true } }, "the reviewer could not run"],
  ])("refuses %s", (_name, override, reason) => {
    expect(decideMerge({ ...proven, ...override })).toEqual({ merge: false, reasons: [reason] });
  });

  it("gives one reason for every failed condition", () => {
    const { merge, reasons } = decideMerge({
      ...proven,
      rule: "typescript:S6544",
      path: "docs/a.ts",
      diffLines: 50,
      coverage: { uncovered: [1], anyHit: false },
      gate: "TIMEOUT",
      review: { verdict: "uncertain" },
    });
    expect(merge).toBe(false);
    expect(reasons).toHaveLength(7);
  });
});
