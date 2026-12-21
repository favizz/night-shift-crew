import { vi } from "vitest";

/** Worktree mocks under which the merge proof succeeds. */
export const provenChange = () => ({
  getPrChange: vi.fn().mockResolvedValue({
    files: ["src/a.ts"],
    linesChanged: 2,
    unifiedDiff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = window.a;\n+const a = globalThis.a;\n",
  }),
  coverageForFile: vi.fn().mockResolvedValue("SF:src/a.ts\nDA:1,3\nend_of_record\n"),
  runTirionReview: vi.fn().mockResolvedValue("VERDICT: CORRECT"),
});
