import { verifyAcceptance, acceptanceFeedback, type AcceptanceConstraint } from "@future-agi/omega-core";
import { isNoOpDiff } from "./noop.js";

/** What Tirion changed in the worktree, measured before anything is committed. */
export interface FixCandidate {
  linesChanged: number;
  filesChanged: number;
  unifiedDiff: string;
}

export interface AcceptanceDeps {
  maxDiffLines: number;
  /** Type-checks (when the target has a command), then runs the tests. */
  runTests: () => Promise<{ ok: boolean; detail?: string }>;
}

export interface AcceptanceVerdict {
  accepted: boolean;
  violations: readonly string[];
  /** Omega's rejection text, handed back to Tirion for one retry. Empty when accepted. */
  feedback: string;
}

/** The checks a fix must pass before the crew may commit it and open a PR. */
export function fixConstraints(c: FixCandidate, d: AcceptanceDeps): AcceptanceConstraint[] {
  return [
    {
      kind: "command",
      label: "small change",
      run: async () => ({
        ok: c.linesChanged >= 1 && c.linesChanged <= d.maxDiffLines && c.filesChanged === 1,
        detail: `${c.linesChanged} lines in ${c.filesChanged} files; the limit is ${d.maxDiffLines} lines in 1 file`,
      }),
    },
    {
      kind: "command",
      label: "real change",
      run: async () => ({ ok: !isNoOpDiff(c.unifiedDiff), detail: "the diff only adds comments, braces or empty conditions" }),
    },
    { kind: "command", label: "type check and tests pass", run: d.runTests },
  ];
}

/** Omega's executed acceptance gate: the fix is accepted only if every check passes. */
export async function acceptFix(c: FixCandidate, d: AcceptanceDeps): Promise<AcceptanceVerdict> {
  const result = await verifyAcceptance(c, fixConstraints(c, d));
  return { accepted: result.accepted, violations: result.violations, feedback: result.accepted ? "" : acceptanceFeedback(result) };
}
