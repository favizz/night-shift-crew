import type { IssueOutcome, NightSummary, ShepherdVerdict } from "./parse.js";
import { renderHtmlPage } from "./html.js";

export interface RenderContext {
  logFile: string;
  integrity: { ok: boolean; lines: number; brokenAt?: number };
  gates: Record<string, string>;
}

export function wib(ts?: string): string {
  const t = Date.parse(ts ?? "");
  return Number.isNaN(t) ? "" : new Date(t + 7 * 3600_000).toISOString().slice(11, 16) + " WIB";
}

export function shortRule(rule: string): string {
  const idx = rule.indexOf(":");
  return idx === -1 ? rule : rule.slice(idx + 1);
}

function formatTime(ts: string): string {
  return wib(ts);
}

function formatDate(ts: string): string {
  return ts.slice(0, 10);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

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
  const reverts = s.reverts ?? [];
  const reverted = reverts.filter((r) => r.revertPr).length;
  const revertOf = (target: string, pr?: { number: number }) =>
    reverts.find((r) => r.target === target && r.pr.number === pr?.number);
  return { backlog, merged, waiting, reverts, reverted, unreverted: reverts.length - reverted, revertOf };
}

export function renderMarkdown(s: NightSummary, ctx: RenderContext): string {
  const date = formatDate(s.startedAt || s.sweeps[0]?.startedAt || "0000-00-00");
  const startTime = formatTime(s.startedAt || s.sweeps[0]?.startedAt || "");
  const endTime = formatTime(s.endedAt || s.sweeps[s.sweeps.length - 1]?.endedAt || "");
  
  const diff = new Date(s.endedAt || "").getTime() - new Date(s.startedAt || "").getTime();
  const hours = Math.floor(diff / 3600000);
  const minutes = Math.floor((diff % 3600000) / 60000);
  const duration = `${hours}h ${minutes}m`;

  const totals = tally(s);
  const merged = totals.merged.length;
  const waiting = totals.waiting.length;
  const prLink = (pr?: { number: number; url?: string }) => pr?.url ? `[#${pr.number}](${pr.url})` : `#${pr?.number}`;
  const cell = (text: string) => text.replace(/\|/g, "\\|");
  const notFixed = s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped").length;
  const targetCount = new Set(s.sweeps.map(sw => sw.target)).size;

  const lines = [
    `# Morning report: night of ${date}`,
    `${startTime} to ${endTime} · ${duration} · log \`${ctx.logFile}\` (${ctx.integrity.lines} lines, ${ctx.integrity.ok ? "hash chain verified" : `hash chain BROKEN at line ${ctx.integrity.brokenAt}`})`,
    "",
    "## TL;DR",
    `- **${merged} merged, ${waiting} waiting for you, ${notFixed} not fixed** across ${targetCount} repos in ${s.sweeps.length} sweeps.`,
    ...(totals.reverts.length > 0
      ? [`- **${totals.reverted} reverted** after breaking the base branch${totals.unreverted > 0 ? `; **${totals.unreverted} broken and not reverted, look now**` : ""}.`]
      : []),
    "- Nothing merged without a passing SonarQube quality gate.",
    `- Main branch quality gate now: ${Object.entries(ctx.gates).map(([k, v]) => `${k} ${v}`).join(", ")}.`,
    "",
    "## Waiting for you",
    waiting > 0 
      ? `| Repo | PR | Rule | Severity | Gate |\n|---|---|---|---|---|\n${totals.waiting.map(i => `| ${i.target} | [#${i.pr?.number}](${i.pr?.url}) | ${shortRule(i.rule)} | ${i.severity} | ${i.gate} |`).join("\n")}`
      : "Nothing is waiting for you.",
    "",
    "## Merged",
    merged > 0
      ? `| Repo | PR | Rule | Severity | Confirmed fixed by SonarQube |\n|---|---|---|---|---|\n${totals.merged.map(i => `| ${i.target} | ${prLink(i.pr)} | ${i.rule ? shortRule(i.rule) : "backlog"} | ${i.severity ?? "-"} | ${totals.revertOf(i.target, i.pr)?.revertPr ? "reverted" : i.verified ? "yes" : i.verified === false ? "no" : "not checked"} |`).join("\n")}`
      : "Nothing was merged tonight.",
    "",
    "## Reverted",
    totals.reverts.length > 0
      ? `| Repo | PR | Reverted by | Why |\n|---|---|---|---|\n${totals.reverts.map(r => `| ${r.target} | ${prLink(r.pr)} | ${r.revertPr ? prLink(r.revertPr) : "**not reverted**"} | ${cell(r.reason)} |`).join("\n")}`
      : "Nothing was reverted.",
    "",
    "## Reviewed backlog",
    totals.backlog.length > 0
      ? `| Repo | PR | Decision | Reason |\n|---|---|---|---|\n${totals.backlog.map(v => `| ${v.target} | ${prLink(v.pr)} | ${v.decision} | ${cell(v.reason)} |`).join("\n")}`
      : "No backlog pull request was judged.",
    "",
    "## What went wrong",
    (s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped").length > 0 || s.modelEvents.length > 0 || s.restarts.length > 0)
      ? [
          ...s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped").map(i => `- ${i.target} ${shortRule(i.rule)} (${i.severity}): ${i.reason}`),
          ...s.modelEvents.filter(e => e.kind === "exhausted" || e.kind === "none").map(e => `- Model quota: ${e.text}`),
          ...s.restarts.map(r => `- Restart: ${r.text}`)
        ].join("\n")
      : "Nothing went wrong.",
    "",
    "## Skipped on purpose",
    (s.skippedRules.length > 0 || s.skippedIssues.length > 0)
      ? [
          ...s.skippedRules.map(sr => `- ${sr.target}: ${sr.rule} x${sr.count}: ${sr.reason}`),
          ...s.skippedIssues.map(si => `- Issue ${si.key}: ${si.reason}`)
        ].join("\n")
      : "Nothing was skipped.",
    "",
    "## Timeline",
    `| Time | Event |\n|---|---|\n| ${startTime} | Night started (window to ${wib(s.windowEndsAt)}) |`,
    ...s.sweeps.map(sw => {
      const issues = s.issues.filter(i => i.startedAt && new Date(i.startedAt) >= new Date(sw.startedAt) && new Date(i.startedAt) <= (new Date(sw.endedAt || "9999-12-31")));
      const issueStr = issues.length > 0 ? `: ${issues.map(i => `${shortRule(i.rule)} -> ${i.outcome}${i.pr ? `, PR #${i.pr.number}` : ""}`).join("; ")}` : "";
      return `| ${formatTime(sw.startedAt)} | ${sw.target} sweep${issueStr} |`;
    }),
    `| ${endTime} | Idle checks: ${s.idleLines} |`,
    `| ${endTime} | Night ended |`,
    "",
    "## Numbers",
    "| Sweeps | Issues tried | PRs opened | Merged | Reverted | Waiting | Not fixed | Rejected changes | Idle checks |",
    "|---|---|---|---|---|---|---|---|---|",
    `| ${s.sweeps.length} | ${s.issues.length} | ${s.issues.filter(i => i.pr).length} | ${merged} | ${totals.reverted} | ${waiting} | ${notFixed} | ${s.rejections.length} | ${s.idleLines} |`
  ];
  return lines.join("\n");
}

export function renderHtml(s: NightSummary, ctx: RenderContext): string {
  return renderHtmlPage(s, ctx);
}
