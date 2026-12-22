import type { NightSummary } from "./parse.js";
import { renderHtmlPage } from "./html.js";
import { lastNight, nothingCaught, refusedBy } from "./story.js";
import { tally } from "./tally.js";

export { tally };

export interface RenderContext {
  logFile: string;
  integrity: { ok: boolean; lines: number; brokenAt?: number };
  /** The main-branch gate of each repo. A missing, empty or "UNKNOWN" entry is a gate that is not known. */
  gates: Record<string, string | undefined>;
}

export function wib(ts?: string): string {
  const t = Date.parse(ts ?? "");
  return Number.isNaN(t) ? "" : new Date(t + 7 * 3600_000).toISOString().slice(11, 16) + " WIB";
}

export function shortRule(rule: string): string {
  const idx = rule.indexOf(":");
  return idx === -1 ? rule : rule.slice(idx + 1);
}

/** A gate to show: the known value, or a dash. */
export function gateText(gate?: string): string {
  const g = gate?.trim();
  return !g || g.toUpperCase() === "UNKNOWN" ? "-" : g;
}

/** The gates that are known, as `repo OK` entries. */
export function knownGates(gates: Record<string, string | undefined>): string[] {
  return Object.entries(gates).filter(([, g]) => gateText(g) !== "-").map(([repo, g]) => `${repo} ${gateText(g)}`);
}

/** Last line of defence: a report never prints the words undefined or NaN, whatever the log said. */
export function scrub(text: string): string {
  return text.replace(/\b(?:undefined|NaN)\b/g, "-");
}

/** How long the night was, or a dash when the log does not say. */
export function durationText(s: NightSummary): string {
  const start = Date.parse(s.startedAt ?? s.firstTs ?? "");
  const end = Date.parse(s.endedAt ?? s.lastTs ?? "");
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return "-";
  const minutes = Math.round((end - start) / 60000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Lines without the repeats, in order. */
export function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function formatDate(ts: string): string {
  return ts.slice(0, 10);
}

export function renderMarkdown(s: NightSummary, ctx: RenderContext): string {
  const date = formatDate(s.startedAt || s.firstTs || s.sweeps[0]?.startedAt || "0000-00-00");
  const time = (ts?: string) => wib(ts) || "-";
  const startTime = time(s.startedAt || s.firstTs || s.sweeps[0]?.startedAt);
  const endTime = time(s.endedAt || s.lastTs || s.sweeps[s.sweeps.length - 1]?.endedAt);
  const duration = durationText(s);

  const totals = tally(s);
  const merged = totals.merged.length;
  const waiting = totals.waiting.length;
  const prLink = (pr?: { number: number; url?: string }) =>
    !pr || !Number.isSafeInteger(pr.number) ? "-" : pr.url ? `[#${pr.number}](${pr.url})` : `#${pr.number}`;
  const cell = (text: string) => text.replace(/\|/g, "\\|");
  const notFixed = s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped").length;
  const targetCount = new Set(s.sweeps.map(sw => sw.target)).size;
  const gates = knownGates(ctx.gates);

  const lines = [
    `# Morning report: night of ${date}`,
    `${startTime} to ${endTime} · ${duration} · log \`${ctx.logFile}\` (${ctx.integrity.lines} lines, ${ctx.integrity.ok ? "hash chain verified" : `hash chain BROKEN at line ${ctx.integrity.brokenAt ?? "-"}`})`,
    "",
    "## Last night",
    lastNight(s),
    "",
    "## TL;DR",
    `- **${merged} merged, ${waiting} waiting for you, ${notFixed} not fixed** across ${targetCount} repos in ${s.sweeps.length} sweeps.`,
    ...(totals.caught.length > 0 ? [`- **${totals.caught.length} caught before merge** by the reviewer or the proof rule.`] : []),
    ...(totals.reverts.length > 0
      ? [`- **${totals.reverted} reverted** after breaking the base branch${totals.unreverted > 0 ? `; **${totals.unreverted} broken and not reverted, look now**` : ""}.`]
      : []),
    "- Nothing merged without a passing SonarQube quality gate.",
    `- Main branch quality gate now: ${gates.length > 0 ? gates.join(", ") : "not checked"}.`,
    "",
    "## Waiting for you",
    waiting > 0
      ? `| Repo | PR | Rule | Severity | Gate |\n|---|---|---|---|---|\n${totals.waiting.map(i => `| ${i.target} | ${prLink(i.pr)} | ${shortRule(i.rule)} | ${i.severity} | ${gateText(i.gate)} |`).join("\n")}`
      : "Nothing is waiting for you.",
    "",
    "## Caught before merge",
    totals.caught.length > 0
      ? `| Repo | PR | Refused by | Why |\n|---|---|---|---|\n${totals.caught.map(c => `| ${c.target} | ${prLink(c.pr)} | ${refusedBy(c)} | ${cell(c.reason)} |`).join("\n")}`
      : nothingCaught(s),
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
      ? unique([
          ...s.skippedRules.map(sr => `- ${sr.target}: ${sr.rule} x${sr.count}: ${sr.reason}`),
          ...s.skippedIssues.map(si => `- Issue ${si.key}: ${si.reason}`)
        ]).join("\n")
      : "Nothing was skipped.",
    "",
    "## Timeline",
    `| Time | Event |\n|---|---|\n| ${startTime} | Night started (window to ${time(s.windowEndsAt)}) |`,
    ...s.sweeps.map(sw => {
      const issues = s.issues.filter(i => i.target === sw.target && Date.parse(i.startedAt) >= Date.parse(sw.startedAt) && Date.parse(i.startedAt) <= Date.parse(sw.endedAt ?? "9999-12-31"));
      const issueStr = issues.length > 0 ? `: ${issues.map(i => `${shortRule(i.rule)} -> ${i.outcome}${i.pr ? `, PR #${i.pr.number}` : ""}`).join("; ")}` : "";
      return `| ${time(sw.startedAt)} | ${sw.target} sweep${issueStr} |`;
    }),
    `| ${endTime} | Idle checks: ${s.idleLines} |`,
    `| ${endTime} | Night ended |`,
    "",
    "## Numbers",
    "| Sweeps | Issues tried | PRs opened | Merged | Caught before merge | Reverted | Waiting | Not fixed | Rejected changes | Idle checks |",
    "|---|---|---|---|---|---|---|---|---|---|",
    `| ${s.sweeps.length} | ${s.issues.length} | ${s.issues.filter(i => i.pr).length} | ${merged} | ${totals.caught.length} | ${totals.reverted} | ${waiting} | ${notFixed} | ${s.rejections.length} | ${s.idleLines} |`
  ];
  return scrub(lines.join("\n"));
}

export function renderHtml(s: NightSummary, ctx: RenderContext): string {
  return scrub(renderHtmlPage(s, ctx));
}
