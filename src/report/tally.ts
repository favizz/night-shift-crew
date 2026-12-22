import type { IssueOutcome, NightSummary, ShepherdVerdict } from "./parse.js";

/** The night's merged and waiting pull requests, counting what the Shepherd merged. */
export function tally(s: NightSummary) {
  const backlog = s.shepherd ?? [];
  const byShepherd = backlog.filter((v) => v.decision === "merged");
  const sameAs = (i: IssueOutcome) => (v: ShepherdVerdict) => v.target === i.target && v.pr.number === i.pr?.number;
  const fixerMerged = s.issues.filter((i) => i.outcome === "merged");
  const waiting = s.issues.filter((i) => i.outcome === "needs_approval" && !byShepherd.some(sameAs(i)));
  const merged = [
    ...fixerMerged.map((i) => ({
      target: i.target,
      pr: i.pr as { number: number; url?: string } | undefined,
      rule: i.rule as string | undefined,
      severity: i.severity as string | undefined,
      verified: i.verified,
    })),
    ...byShepherd
      .filter((v) => !fixerMerged.some((i) => sameAs(i)(v)))
      .map((v) => {
        const issue = s.issues.find((i) => sameAs(i)(v));
        return { target: v.target, pr: v.pr, rule: issue?.rule, severity: issue?.severity, verified: issue?.verified };
      }),
  ];
  // Refused before merge, and still not merged by the end of the night.
  const caught = (s.caught ?? []).filter(
    (c) => !merged.some((m) => m.target === c.target && m.pr?.number === c.pr.number)
  );
  const reverts = s.reverts ?? [];
  const reverted = reverts.filter((r) => r.revertPr).length;
  const revertOf = (target: string, pr?: { number: number }) =>
    reverts.find((r) => r.target === target && r.pr.number === pr?.number);
  return { backlog, merged, waiting, caught, reverts, reverted, unreverted: reverts.length - reverted, revertOf };
}
