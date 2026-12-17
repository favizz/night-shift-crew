import type { NightSummary } from "./parse.js";

export interface RenderContext {
  logFile: string;
  integrity: { ok: boolean; lines: number; brokenAt?: number };
  gates: Record<string, string>;
}

export function wib(ts?: string): string {
  const t = Date.parse(ts ?? "");
  return Number.isNaN(t) ? "" : new Date(t + 7 * 3600_000).toISOString().slice(11, 16) + " WIB";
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

export function renderMarkdown(s: NightSummary, ctx: RenderContext): string {
  const date = formatDate(s.startedAt || s.sweeps[0]?.startedAt || "0000-00-00");
  const startTime = formatTime(s.startedAt || s.sweeps[0]?.startedAt || "");
  const endTime = formatTime(s.endedAt || s.sweeps[s.sweeps.length - 1]?.endedAt || "");
  
  const diff = new Date(s.endedAt || "").getTime() - new Date(s.startedAt || "").getTime();
  const hours = Math.floor(diff / 3600000);
  const minutes = Math.floor((diff % 3600000) / 60000);
  const duration = `${hours}h ${minutes}m`;

  const merged = s.issues.filter(i => i.outcome === "merged").length;
  const waiting = s.issues.filter(i => i.outcome === "needs_approval").length;
  const notFixed = s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped").length;
  const targetCount = new Set(s.sweeps.map(sw => sw.target)).size;

  const lines = [
    `# Morning report: night of ${date}`,
    `${startTime} to ${endTime} · ${duration} · log \`${ctx.logFile}\` (${ctx.integrity.lines} lines, ${ctx.integrity.ok ? "hash chain verified" : `hash chain BROKEN at line ${ctx.integrity.brokenAt}`})`,
    "",
    "## TL;DR",
    `- **${merged} merged, ${waiting} waiting for you, ${notFixed} not fixed** across ${targetCount} repos in ${s.sweeps.length} sweeps.`,
    "- Nothing merged without a passing SonarQube quality gate.",
    `- Main branch quality gate now: ${Object.entries(ctx.gates).map(([k, v]) => `${k} ${v}`).join(", ")}.`,
    "",
    "## Waiting for you",
    waiting > 0 
      ? `| Repo | PR | Rule | Severity | Gate |\n|---|---|---|---|---|\n${s.issues.filter(i => i.outcome === "needs_approval").map(i => `| ${i.target} | [#${i.pr?.number}](${i.pr?.url}) | ${i.rule.split("typescript:")[1]} | ${i.severity} | ${i.gate} |`).join("\n")}`
      : "Nothing is waiting for you.",
    "",
    "## Merged",
    merged > 0
      ? `| Repo | PR | Rule | Severity | Confirmed fixed by SonarQube |\n|---|---|---|---|---|\n${s.issues.filter(i => i.outcome === "merged").map(i => `| ${i.target} | [#${i.pr?.number}](${i.pr?.url}) | ${i.rule.split("typescript:")[1]} | ${i.severity} | ${i.verified ? "yes" : i.verified === false ? "no" : "not checked"} |`).join("\n")}`
      : "Nothing was merged tonight.",
    "",
    "## What went wrong",
    (s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped").length > 0 || s.modelEvents.length > 0 || s.restarts.length > 0)
      ? [
          ...s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped").map(i => `- ${i.target} ${i.rule.split("typescript:")[1]} (${i.severity}): ${i.reason}`),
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
    `| Time | Event |\n|---|---|\n| ${startTime} | Night started (window to ${s.windowEndsAt || ""}) |`,
    ...s.sweeps.map(sw => {
      const issues = s.issues.filter(i => i.startedAt && new Date(i.startedAt) >= new Date(sw.startedAt) && new Date(i.startedAt) <= (new Date(sw.endedAt || "9999-12-31")));
      const issueStr = issues.length > 0 ? `: ${issues.map(i => `${i.rule.split("typescript:")[1]} -> ${i.outcome}${i.pr ? `, PR #${i.pr.number}` : ""}`).join("; ")}` : "";
      return `| ${formatTime(sw.startedAt)} | ${sw.target} sweep${issueStr} |`;
    }),
    `| ${endTime} | Idle checks: ${s.idleLines} |`,
    `| ${endTime} | Night ended |`,
    "",
    "## Numbers",
    "| Sweeps | Issues tried | PRs opened | Merged | Waiting | Not fixed | Rejected changes | Idle checks |",
    "|---|---|---|---|---|---|---|---|",
    `| ${s.sweeps.length} | ${s.issues.length} | ${s.issues.filter(i => i.pr).length} | ${merged} | ${waiting} | ${notFixed} | ${s.rejections.length} | ${s.idleLines} |`
  ];
  return lines.join("\n");
}

export function renderHtml(s: NightSummary, ctx: RenderContext): string {
  const md = renderMarkdown(s, ctx);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Morning report ${formatDate(s.startedAt || "")}</title>
  <style>
    body { font-family: sans-serif; max-width: 860px; margin: 0 auto; padding: 16px; }
    table { width: 100%; border-collapse: collapse; }
    table, th, td { border: 1px solid #ccc; padding: 8px; }
    @media (prefers-color-scheme: dark) { body { background: #121212; color: #eee; } }
  </style>
</head>
<body>
  <pre>${escapeHtml(md)}</pre>
</body>
</html>`;
}
