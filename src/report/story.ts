/** The plain-English parts of the morning report, built only from numbers in the log. No model call. */
import type { CaughtPr, NightSummary } from "./parse.js";
import { tally } from "./tally.js";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** First reason of a refusal, shortened, with the part that changes from one pull request to the next left out. */
export function gist(reason: string, max = 110): string {
  const first = reason
    .split("; ")[0]
    .replace(/ for issue \S+/, "")
    .replace(/\s*\(see the line above\)/, "")
    .trim();
  const text = /^the reviewer found a problem/.test(first) ? "the reviewer found a problem" : first;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The reason that occurs most often (the first one on a tie), with how many of the reasons it covers. */
export function topReason(reasons: string[]): { text: string; count: number; total: number } | null {
  const groups = new Map<string, { text: string; count: number }>();
  for (const reason of reasons) {
    const text = gist(reason);
    if (!text) continue;
    const key = text.toLowerCase().replace(/[a-z]+:s\d+|\bs\d{2,5}\b/g, "<rule>").replace(/[0-9a-f]{7,40}/g, "<sha>").replace(/\d+/g, "#");
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { text, count: 1 });
  }
  let best: { text: string; count: number } | null = null;
  for (const group of groups.values()) if (!best || group.count > best.count) best = group;
  return best ? { ...best, total: [...groups.values()].reduce((sum, g) => sum + g.count, 0) } : null;
}

/** Who refused a pull request: the proof rule, the reviewer, or both. */
export function refusedBy(c: Pick<CaughtPr, "reason">): string {
  const parts = c.reason.split("; ");
  const labels = new Set(parts.map((p) => (/^the reviewer\b/.test(p) ? "reviewer" : "proof rule")));
  return [...labels].join(" + ");
}

/** The numbers both the written and the spoken summary draw on. */
export function nightFacts(s: NightSummary) {
  const t = tally(s);
  const failed = s.issues.filter((i) => i.outcome === "failed" || i.outcome === "skipped");
  return {
    sweeps: s.sweeps.length,
    repos: new Set(s.sweeps.map((w) => w.target)).size,
    opened: s.issues.filter((i) => i.pr).length,
    merged: t.merged.length,
    waiting: t.waiting.length,
    caught: t.caught,
    caughtTop: topReason(t.caught.map((c) => c.reason)),
    notFixed: failed.length,
    notFixedTop: topReason(failed.map((i) => i.reason)),
    reverted: t.reverted,
    unreverted: t.unreverted,
    quota: s.modelEvents.filter((e) => e.kind === "exhausted" || e.kind === "none").length,
    badSweeps: s.sweeps.filter((w) => w.exit !== undefined && w.exit !== 0).length,
  };
}

type Facts = ReturnType<typeof nightFacts>;

/** The line under "Caught before merge" when there is nothing to list. */
export const nothingCaught = (s: NightSummary) =>
  s.proofRecords === 0 ? "This log has no merge-proof records, so refusals are not counted." : "Nothing was refused before merge.";

/** What needs a person: waiting pull requests, and merges that broke the base branch and stayed broken. */
const needsYou = (f: Facts) => f.waiting + f.unreverted;

function lightTouch(f: Facts): string | null {
  if (f.unreverted > 0) return null;
  if (f.sweeps > 0 && f.merged === 0) return "Not one for the history books.";
  if (f.merged > 0 && f.caught.length > 0 && f.reverted === 0) return "The safety net earned its keep.";
  return null;
}

/** The short "Last night" paragraph of the report. */
export function lastNight(s: NightSummary): string {
  const f = nightFacts(s);
  if (f.sweeps === 0) return "The crew did not run a sweep, so there is nothing to report.";

  const out: string[] = [];
  out.push(
    `The crew ran ${plural(f.sweeps, "sweep")} over ${plural(f.repos, "repo")}, opened ${plural(f.opened, "pull request")} and merged ${f.merged}.`
  );

  if (f.caught.length > 0) {
    const why = f.caughtTop ? `, most often because ${f.caughtTop.text} (${f.caughtTop.count} of ${f.caught.length})` : "";
    out.push(`The reviewer or the proof rule refused ${f.caught.length} before merge${why}.`);
  } else if (s.proofRecords === 0) {
    out.push("This log has no merge-proof records, so refusals are not counted.");
  } else {
    out.push("The reviewer and the proof rule refused none.");
  }

  const broke: string[] = [];
  if (f.notFixed > 0) {
    const why = f.notFixedTop ? `, mostly because ${f.notFixedTop.text}` : "";
    broke.push(`${plural(f.notFixed, "issue")} could not be fixed${why}`);
  }
  if (f.reverted > 0) broke.push(`${plural(f.reverted, "merge")} broke the base branch and ${f.reverted === 1 ? "was" : "were"} reverted`);
  if (f.unreverted > 0) broke.push(`${plural(f.unreverted, "merge")} broke the base branch and ${f.unreverted === 1 ? "is" : "are"} not reverted`);
  if (f.quota > 0) broke.push(`the models ran out of quota ${plural(f.quota, "time")}`);
  if (f.badSweeps > 0) broke.push(`${plural(f.badSweeps, "sweep")} ended with an error`);
  out.push(broke.length > 0 ? `What broke: ${broke.join("; ")}.` : "Nothing broke.");

  const n = needsYou(f);
  out.push(
    n === 0
      ? "Nothing needs you."
      : `${plural(n, "item")} ${n === 1 ? "needs" : "need"} you${f.unreverted > 0 ? ", the broken merges first" : ""}.`
  );

  const joke = lightTouch(f);
  if (joke) out.push(joke);
  return out.join(" ");
}

const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** The same night as something to listen to: plain sentences, under 120 words. */
export function spokenReport(s: NightSummary): string {
  const f = nightFacts(s);
  if (f.sweeps === 0) return "Good morning. The crew did not run a sweep last night, so there is nothing to report.";

  const short = (text: string) => words(text.replace(/[`#*_]|https?:\/\/\S+/g, "")).slice(0, 12).join(" ");
  const sentences = [
    "Good morning.",
    `Last night the crew opened ${plural(f.opened, "pull request")} and merged ${f.merged}.`,
    f.caught.length > 0
      ? `${f.caught.length} ${f.caught.length === 1 ? "was" : "were"} refused before merge${f.caughtTop ? `, mostly because ${short(f.caughtTop.text)}` : ""}.`
      : s.proofRecords === 0
        ? ""
        : "Nothing was refused before merge.",
    f.notFixed > 0 ? `${plural(f.notFixed, "issue")} could not be fixed.` : "",
    f.reverted > 0 ? `${plural(f.reverted, "merge")} broke the base branch and ${f.reverted === 1 ? "was" : "were"} reverted.` : "",
    f.unreverted > 0 ? `${plural(f.unreverted, "merge")} broke the base branch and ${f.unreverted === 1 ? "is" : "are"} still broken. Look at that first.` : "",
    needsYou(f) === 0 ? "Nothing needs you." : `${needsYou(f)} ${needsYou(f) === 1 ? "item needs" : "items need"} you.`,
  ].filter(Boolean);

  let text = sentences.join(" ");
  // Over the limit: shorten the reason, then keep whole sentences from the top.
  while (words(text).length >= 120 && sentences.length > 2) {
    sentences.splice(sentences.length - 2, 1);
    text = sentences.join(" ");
  }
  return words(text).slice(0, 119).join(" ");
}
