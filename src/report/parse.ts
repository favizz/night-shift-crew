export interface IssueOutcome {
  target: string;
  key: string;
  rule: string;
  severity: string;
  outcome: "merged" | "needs_approval" | "skipped" | "failed";
  reason: string;
  pr?: { number: number; url?: string };
  gate?: "OK" | "ERROR" | "TIMEOUT";
  model?: string;
  verified?: boolean; // true after "verified_resolved", false after "not_resolved"
  startedAt: string; // ts of the "Handling issue" line
  endedAt?: string;
}

export interface ShepherdVerdict {
  target: string;
  pr: { number: number; url?: string };
  decision: "merged" | "kept" | "conflict" | "not_product_code";
  reason: string;
  ts: string;
}

/** A pull request the proof rule or the reviewer refused to merge automatically. */
export interface CaughtPr {
  target: string;
  pr: { number: number; url?: string };
  /** "proof": the fixer's merge_proof merge=false. "shepherd": a Shepherd verdict of kept. */
  source: "proof" | "shepherd";
  reason: string;
  ts: string;
}

/** A merge that broke the base branch. Without `revertPr` it was not reverted. */
export interface Revert {
  target: string;
  pr: { number: number; url?: string };
  revertPr?: { number: number; url?: string };
  reason: string;
}

export interface NightSummary {
  reverts?: Revert[];
  /** Pull requests refused before merge and not merged afterwards, oldest first. */
  caught?: CaughtPr[];
  /** How many merge_proof and shepherd_verdict lines the log has; 0 means it predates them. */
  proofRecords?: number;
  shepherd?: ShepherdVerdict[];
  startedAt?: string;
  endedAt?: string;
  windowEndsAt?: string;
  firstTs?: string;
  lastTs?: string;
  lineCount: number;
  sweeps: { target: string; startedAt: string; endedAt?: string; exit?: number; resumed: boolean }[];
  issues: IssueOutcome[];
  idleLines: number;
  modelEvents: { ts: string; kind: "use" | "exhausted" | "none"; text: string }[];
  rejections: { ts: string; target: string; key?: string; text: string }[]; // "Fix too large", "rejected_no_op", "Tests failed"
  acceptancePassed?: number;
  restarts: { ts: string; text: string }[]; // stale_lock, killed_orphan, sweep_resume, night_resume, already_merged, worktree_reset
  skippedRules: { rule: string; count: number; reason: string; target: string }[];
  skippedIssues: { key: string; reason: string }[];
}

export function parseNightLog(text: string): NightSummary {
  const summary: NightSummary = {
    lineCount: 0,
    sweeps: [],
    issues: [],
    idleLines: 0,
    modelEvents: [],
    rejections: [],
    acceptancePassed: 0,
    restarts: [],
    skippedRules: [],
    skippedIssues: [],
    shepherd: [],
    reverts: [],
    caught: [],
    proofRecords: 0,
  };

  let currentTarget = "unknown";
  let currentIssue: { key: string; rule: string; severity: string } | null = null;
  // The issue the fixer is working on; pull requests and gates in the log belong to it.
  let working: IssueOutcome | null = null;
  const openIssue = () => (working && !working.endedAt ? working : undefined);
  const findOpen = (key: string) =>
    openIssue()?.key === key ? working! : summary.issues.find((i) => i.key === key && i.target === currentTarget && !i.endedAt);
  let currentRepo = "";
  // The Shepherd's test runs and model calls are not part of the fixer's issues.
  let inShepherd = false;
  // Neither are the test runs and the revert pull request of the check after a merge.
  let inGuard = false;
  const pullRequest = (number: number) => ({
    number,
    url: currentRepo ? `https://github.com/${currentRepo}/pull/${number}` : undefined,
  });
  const revertOf = (number: number) => {
    let revert = summary.reverts!.find((r) => r.target === currentTarget && r.pr.number === number);
    if (!revert) {
      revert = { target: currentTarget, pr: pullRequest(number), reason: "found earlier" };
      summary.reverts!.push(revert);
    }
    return revert;
  };

  const setCaught = (entry: CaughtPr) => {
    clearCaught(entry.pr.number);
    summary.caught!.push(entry);
  };
  const clearCaught = (number: number) => {
    summary.caught = summary.caught!.filter((c) => c.target !== currentTarget || c.pr.number !== number);
  };

  const lines = text.split("\n");
  summary.lineCount = lines.length;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const { ts } = entry ?? {};
    const result = entry?.result;
    if (typeof result !== "string") continue;
    if (!summary.firstTs) summary.firstTs = ts;
    summary.lastTs = ts;

    if (result.startsWith("night_start:")) {
      summary.startedAt = ts;
      summary.windowEndsAt = result.split("window ends ")[1];
    } else if (result.startsWith("night_resume:")) {
      summary.restarts.push({ ts, text: result });
      summary.windowEndsAt = result.split("window ends ")[1];
    } else if (result.startsWith("night_end:")) {
      summary.endedAt = ts;
    } else if (result.startsWith("sweep_start:")) {
      currentTarget = result.split("sweep_start: ")[1];
      currentRepo = "";
      working = null;
      inShepherd = false;
      inGuard = false;
      const resumed = lines[index - 1]?.includes("sweep_resume:") ?? false;
      summary.sweeps.push({ target: currentTarget, startedAt: ts, resumed });
    } else if (result.startsWith("sweep_resume:")) {
      summary.restarts.push({ ts, text: result });
    } else if (result.startsWith("sweep_end:")) {
      const match = result.match(/sweep_end: (.*) exit=(.*)/);
      if (match) {
        const target = match[1];
        const exit = Number.parseInt(match[2], 10);
        const lastSweep = summary.sweeps.filter((s) => s.target === target && !s.endedAt).pop();
        if (lastSweep) {
          lastSweep.endedAt = ts;
          lastSweep.exit = exit;
        }
      }
    } else if (result.startsWith("idle:")) {
      summary.idleLines++;
    } else if (result.startsWith("GitHub repository: ")) {
      currentRepo = result.slice("GitHub repository: ".length).trim();
      inShepherd = false;
      inGuard = false;
    } else if (result.startsWith("post_merge_")) {
      if (result.startsWith("post_merge_start:")) inGuard = true;
      else if (/^post_merge_(ok|pending|dropped):/.test(result)) inGuard = false;
      const match = result.match(/post_merge_broken: PR #(\d+) (.*)/);
      if (match) revertOf(Number.parseInt(match[1], 10)).reason = match[2];
    } else if (result.startsWith("auto_revert")) {
      inGuard = false;
      const match = result.match(/auto_revert: PR #(\d+) reverted by PR #(\d+)/);
      if (match) revertOf(Number.parseInt(match[1], 10)).revertPr = pullRequest(Number.parseInt(match[2], 10));
    } else if (result.startsWith("shepherd_start:")) {
      inShepherd = true;
    } else if (result.startsWith("shepherd_verdict:")) {
      const match = result.match(/shepherd_verdict: PR #(\d+) (merged|kept|conflict|not_product_code) ?(.*)/);
      if (match) {
        summary.proofRecords!++;
        const number = Number.parseInt(match[1], 10);
        const url = currentRepo ? `https://github.com/${currentRepo}/pull/${number}` : undefined;
        // A later verdict on the same pull request replaces the earlier one.
        summary.shepherd = summary.shepherd!.filter((v) => v.target !== currentTarget || v.pr.number !== number);
        summary.shepherd.push({ target: currentTarget, pr: { number, url }, decision: match[2] as ShepherdVerdict["decision"], reason: match[3], ts });
        if (match[2] === "kept") {
          setCaught({ target: currentTarget, pr: { number, url }, source: "shepherd", reason: match[3] || "no reason given", ts });
        } else if (match[2] === "merged") {
          clearCaught(number);
        }
      }
    } else if (result.startsWith("merge_proof:")) {
      const match = result.match(/merge_proof: PR #(\d+) merge=(true|false)(?: reasons=(.*))?/);
      if (match) {
        summary.proofRecords!++;
        const number = Number.parseInt(match[1], 10);
        const reason = (match[3] ?? "").trim();
        if (match[2] === "true") clearCaught(number);
        else setCaught({ target: currentTarget, pr: pullRequest(number), source: "proof", reason: reason && reason !== "-" ? reason : "no reason given", ts });
        const issue = openIssue();
        if (issue && !issue.pr) issue.pr = pullRequest(number);
      }
    } else if (result.startsWith("Fixer Agent: Merging PR #")) {
      const number = Number.parseInt(result.match(/Merging PR #(\d+)/)?.[1] ?? "", 10);
      const issue = openIssue();
      if (issue && !issue.pr && Number.isSafeInteger(number)) issue.pr = pullRequest(number);
    } else if (result.startsWith("Fixer Agent: Handling issue")) {
      inShepherd = false;
      const match = result.match(/Handling issue (.*) \[(.*)\] - (.*) at stage/);
      if (match) {
        const [_, key, severity, rule] = match;
        currentIssue = { key, rule, severity };
        let issue = summary.issues.find((i) => i.key === key && i.target === currentTarget && !i.endedAt);
        if (!issue) {
          issue = {
            target: currentTarget,
            key,
            rule,
            severity,
            outcome: "failed",
            reason: "unfinished",
            startedAt: ts,
          };
          summary.issues.push(issue);
        }
        working = issue;
      }
    } else if (result.startsWith("model_use:")) {
      summary.modelEvents.push({ ts, kind: "use", text: result });
      const issue = openIssue();
      if (issue && !inShepherd) issue.model = result.slice("model_use: ".length).split(" for issue ")[0];
    } else if (result.startsWith("model_exhausted:")) {
      summary.modelEvents.push({ ts, kind: "exhausted", text: result });
    } else if (result.startsWith("model_none:")) {
      summary.modelEvents.push({ ts, kind: "none", text: result });
    } else if (!inGuard && result.startsWith("Pull request created successfully:")) {
      const match = result.match(/#(\d+) \((.*)\)/);
      if (match) {
        const issue = openIssue();
        if (issue) issue.pr = { number: Number.parseInt(match[1], 10), url: match[2] };
      }
    } else if (result.startsWith("gate_")) {
      const match = result.match(/^gate_([a-z]+): PR #(\d+)/);
      if (match) {
        const name = match[1].toUpperCase();
        const gate = (name === "FAILED" ? "ERROR" : name) as "OK" | "ERROR" | "TIMEOUT";
        const prNum = Number.parseInt(match[2], 10);
        // Pull request numbers repeat across repositories: only this sweep's repository counts.
        const issue =
          [...summary.issues].reverse().find((i) => i.target === currentTarget && i.pr?.number === prNum) ?? openIssue();
        if (issue) {
          issue.gate = gate;
          if (!issue.pr) issue.pr = pullRequest(prNum);
        }
      }
    } else if (result.startsWith("issue_done:")) {
      const match = result.match(/issue_done: (.*) outcome=(.*) reason=(.*)/);
      if (match) {
        const [_, key, outcome, reason] = match;
        const issue = findOpen(key);
        if (issue) {
          issue.outcome = outcome as any;
          issue.reason = reason;
          issue.endedAt = ts;
        } else {
            summary.issues.push({
                target: currentTarget,
                key,
                rule: "unknown",
                severity: "unknown",
                outcome: outcome as any,
                reason,
                startedAt: ts,
                endedAt: ts
            });
        }
      }
    } else if (result.startsWith("Fixer Agent: Failed processing issue")) {
      const match = result.match(/Failed processing issue (.*): (.*)/);
      if (match) {
        const issue = findOpen(match[1]);
        if (issue) {
          issue.outcome = "failed";
          issue.reason = match[2];
          issue.endedAt = ts;
        }
      }
    } else if (result === "verified_resolved" || result === "not_resolved") {
      const issue = summary.issues.filter((i) => i.outcome === "merged").pop();
      if (issue) issue.verified = result === "verified_resolved";
    } else if (!inShepherd && !inGuard && (result.startsWith("Fix too large:") || result.startsWith("rejected_no_op:") || result.startsWith("Tests failed with exit code"))) {
      summary.rejections.push({ ts, target: currentTarget, key: currentIssue?.key, text: result.substring(0, 200) });
    } else if (result.startsWith("acceptance_rejected:")) {
      const rejectionText = result.substring("acceptance_rejected: ".length);
      const keyMatch = result.match(/issue\s+(\S+)/);
      const key = keyMatch ? keyMatch[1] : currentIssue?.key;
      summary.rejections.push({ ts, target: currentTarget, key, text: rejectionText });
    } else if (result.startsWith("acceptance_passed:")) {
      summary.acceptancePassed = (summary.acceptancePassed || 0) + 1;
    } else if (result.startsWith("stale_lock:") || result.startsWith("killed_orphan:") || result.startsWith("already_merged:") || result.startsWith("worktree_reset:")) {
      summary.restarts.push({ ts, text: result });
    } else if (result.startsWith("skipped_rule:")) {
      const match = result.match(/skipped_rule: (.*) x(\d+) - (.*)/);
      if (match) {
        const [_, rule, countStr, reason] = match;
        const count = Number.parseInt(countStr, 10);
        const existing = summary.skippedRules.find((sr) => sr.rule === rule && sr.target === currentTarget);
        if (existing) {
          existing.count = count;
          existing.reason = reason;
        } else {
          summary.skippedRules.push({ rule, count, reason, target: currentTarget });
        }
      }
    } else if (result.startsWith("skipped_issue:")) {
      const match = result.match(/skipped_issue: (.*) reason=(.*)/);
      if (match && !summary.skippedIssues.some((s) => s.key === match[1] && s.reason === match[2])) {
        summary.skippedIssues.push({ key: match[1], reason: match[2] });
      }
    }
  }

  return summary;
}
