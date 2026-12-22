import type { NightSummary } from "./parse.js";
import { durationText, gateText, tally, unique, type RenderContext } from "./render.js";
import { lastNight, nothingCaught, refusedBy } from "./story.js";

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const wib = (ts?: string) => { const t = Date.parse(ts ?? ""); return Number.isNaN(t) ? "" : new Date(t + 7 * 3600_000).toISOString().slice(11, 16); };
const rule = (r: string) => r.replace(/^typescript:/, "");
const badge = (text: string, kind: "ok" | "bad" | "warn" | "muted") => `<span class="badge ${kind}">${esc(text)}</span>`;
const gateBadge = (g?: string) => badge(gateText(g), g === "OK" ? "ok" : g === "ERROR" ? "bad" : "muted");
const prLink = (i: { pr?: { number: number; url?: string } }) =>
  !i.pr || !Number.isSafeInteger(i.pr.number) ? "-" : i.pr.url ? `<a href="${esc(i.pr.url)}">#${i.pr.number}</a>` : `#${i.pr.number}`;
const table = (head: string[], rows: string[][]) =>
  `<div class="scroll"><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const empty = (t: string) => `<p class="empty">${esc(t)}</p>`;

export function renderHtmlPage(s: NightSummary, ctx: RenderContext): string {
  const start = s.startedAt ?? s.firstTs ?? "";
  const end = s.endedAt ?? s.lastTs ?? "";
  const date = start.slice(0, 10);
  const { merged, waiting, backlog, caught, reverts, reverted, revertOf } = tally(s);
  const notFixed = s.issues.filter(i => i.outcome === "failed" || i.outcome === "skipped");
  const repos = new Set(s.sweeps.map(w => w.target)).size;
  const integrity = ctx.integrity.ok
    ? badge(`hash chain verified · ${ctx.integrity.lines} lines`, "ok")
    : badge(`hash chain BROKEN at line ${ctx.integrity.brokenAt}`, "bad");
  const tile = (n: number, label: string, kind: string) => `<div class="tile ${kind}"><b>${n}</b><span>${esc(label)}</span></div>`;
  const wrong = [
    ...notFixed.map(i => `<li><b>${esc(i.target)}</b> ${esc(rule(i.rule))} <small>${esc(i.severity)}</small>: ${esc(i.reason)}</li>`),
    ...s.rejections.map(r => `<li><b>${esc(r.target)}</b> change rejected: ${esc(r.text)}</li>`),
    ...s.modelEvents.filter(m => m.kind !== "use").map(m => `<li>Model quota: ${esc(m.text)}</li>`),
    ...s.restarts.map(r => `<li>Restart: ${esc(r.text)}</li>`),
  ];
  const skipped = unique([
    ...s.skippedRules.map(r => `<li><b>${esc(r.target)}</b> ${esc(rule(r.rule))} ×${r.count}: ${esc(r.reason)}</li>`),
    ...s.skippedIssues.map(i => `<li>Issue <code>${esc(i.key)}</code>: ${esc(i.reason)}</li>`),
  ]);
  const timeline = [
    `<li><time>${wib(start)}</time>Night started, window until ${wib(s.windowEndsAt)}</li>`,
    ...s.sweeps.map(w => {
      const iss = s.issues.filter(i => Date.parse(i.startedAt) >= Date.parse(w.startedAt) && Date.parse(i.startedAt) <= Date.parse(w.endedAt ?? "9999-12-31") && i.target === w.target);
      const what = iss.length ? iss.map(i => `${esc(rule(i.rule))} → ${esc(i.outcome.replace("_", " "))}${i.pr ? ` ${prLink(i)}` : ""}`).join("; ") : "nothing to do";
      return `<li><time>${wib(w.startedAt)}</time><b>${esc(w.target)}</b> sweep${w.resumed ? " (resumed)" : ""}: ${what}</li>`;
    }),
    `<li><time>${wib(end)}</time>Night ended · ${s.idleLines} idle checks between sweeps</li>`,
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Morning report ${esc(date)}</title>
<style>
:root{--bg:#f7f7f5;--card:#fff;--fg:#1d1d1b;--muted:#6b6b66;--line:#e3e3de;--ok:#1a7f37;--okbg:#e6f4ea;--bad:#c62828;--badbg:#fdecea;--warn:#9a6700;--warnbg:#fff4d6;--accent:#3b5bdb}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--fg:#ececea;--muted:#9a9a94;--line:#33332f;--ok:#57c27a;--okbg:#17301f;--bad:#ff7b72;--badbg:#3a1a19;--warn:#e3b341;--warnbg:#332a10;--accent:#8ea2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 48px}h1{font-size:26px;margin:0 0 4px}h2{font-size:17px;margin:32px 0 10px}
.meta{color:var(--muted);font-size:14px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:20px 0}
.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}.tile b{display:block;font-size:28px}.tile span{color:var(--muted);font-size:13px}
.tile.ok b{color:var(--ok)}.tile.warn b{color:var(--warn)}.tile.bad b{color:var(--bad)}
.promise{background:var(--card);border-left:4px solid var(--accent);padding:10px 14px;border-radius:6px}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}
.ok.badge{background:var(--okbg);color:var(--ok)}.bad.badge{background:var(--badbg);color:var(--bad)}.warn.badge{background:var(--warnbg);color:var(--warn)}.muted.badge{background:var(--line);color:var(--muted)}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:8px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);font-size:14px}th{color:var(--muted);font-weight:600}
ul{padding-left:20px}li{margin:4px 0}.empty{color:var(--muted)}a{color:var(--accent)}small{color:var(--muted)}
ol.tl{list-style:none;padding:0;border-left:2px solid var(--line);margin-left:6px}ol.tl li{padding:4px 0 4px 14px}ol.tl time{display:inline-block;min-width:52px;color:var(--muted);font-variant-numeric:tabular-nums}
code{font-size:13px}
</style></head><body><main>
<h1>Morning report · ${esc(date)}</h1>
<div class="meta"><span>${wib(start) || "-"}–${wib(end) || "-"} WIB · ${durationText(s)} · ${s.sweeps.length} sweeps over ${repos} repos</span>${integrity}<span>log <code>${esc(ctx.logFile)}</code></span></div>
<h2>Last night</h2>
<p class="promise">${esc(lastNight(s))}</p>
<div class="tiles">${tile(merged.length, "merged", "ok")}${tile(caught.length, "caught before merge", "")}${tile(reverted, "reverted", reverts.length ? "bad" : "")}${tile(waiting.length, "waiting for you", "warn")}${tile(notFixed.length, "not fixed", notFixed.length ? "bad" : "")}${tile(s.rejections.length, "changes rejected", "")}</div>
<p class="promise">Nothing merged without a passing SonarQube quality gate. Main branch gate now: ${Object.entries(ctx.gates).filter(([, g]) => gateText(g) !== "-").map(([n, g]) => `${esc(n)} ${gateBadge(g)}`).join(" · ") || "not checked"}</p>
<h2>Waiting for you</h2>
${waiting.length ? table(["Repo", "PR", "Rule", "Severity", "Gate"], waiting.map(i => [esc(i.target), prLink(i), esc(rule(i.rule)), esc(i.severity), gateBadge(i.gate)])) : empty("Nothing is waiting for you.")}
<h2>Caught before merge</h2>
${caught.length ? table(["Repo", "PR", "Refused by", "Why"], caught.map(c => [esc(c.target), prLink(c), esc(refusedBy(c)), esc(c.reason)])) : empty(nothingCaught(s))}
<h2>Merged</h2>
${merged.length ? table(["Repo", "PR", "Rule", "Severity", "SonarQube confirms fixed"], merged.map(i => [esc(i.target), prLink(i), esc(rule(i.rule ?? "backlog")), esc(i.severity ?? "-"), revertOf(i.target, i.pr)?.revertPr ? badge("reverted", "bad") : i.verified === true ? badge("yes", "ok") : i.verified === false ? badge("no", "bad") : badge("not checked", "muted")])) : empty("Nothing was merged tonight.")}
<h2>Reverted</h2>
${reverts.length ? table(["Repo", "PR", "Reverted by", "Why"], reverts.map(r => [esc(r.target), prLink(r), r.revertPr ? prLink({ pr: r.revertPr }) : badge("not reverted", "bad"), esc(r.reason)])) : empty("Nothing was reverted.")}
<h2>Reviewed backlog</h2>
${backlog.length ? table(["Repo", "PR", "Decision", "Reason"], backlog.map(v => [esc(v.target), prLink(v), badge(v.decision.replace(/_/g, " "), v.decision === "merged" ? "ok" : v.decision === "conflict" ? "bad" : "warn"), esc(v.reason)])) : empty("No backlog pull request was judged.")}
<h2>What went wrong</h2>
${wrong.length ? `<ul>${wrong.join("")}</ul>` : empty("Nothing went wrong.")}
<h2>Skipped on purpose</h2>
${skipped.length ? `<ul>${skipped.join("")}</ul>` : empty("Nothing was skipped.")}
<h2>Timeline</h2>
<ol class="tl">${timeline.join("")}</ol>
</main></body></html>`;
}
