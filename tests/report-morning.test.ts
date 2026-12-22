import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { parseNightLog } from "../src/report/parse.js";
import { renderHtml, renderMarkdown, type RenderContext } from "../src/report/render.js";
import { lastNight, spokenReport, topReason } from "../src/report/story.js";
import { countLogLines, fetchGates, writeAudio, writeReport } from "../src/report/generate.js";

let n = 0;
const entry = (result: string) => JSON.stringify({ agent: "x", result, step: "s", task: "-", ts: `2026-12-20T0${Math.min(n++, 9)}:00:00.000+07:00` });
const logOf = (...results: string[]) => results.map(entry).join("\n");

const ctx: RenderContext = { logFile: "x.log", integrity: { ok: true, lines: 10 }, gates: {} };
const BANNED = /\bundefined\b|\bNaN\b/;

/** Two repos whose pull request numbers collide, one refusal by the proof rule, one by the reviewer, one Shepherd keep. */
const night = () =>
  logOf(
    "night_start: window ends 2026-12-20T05:00:00.000Z",
    "sweep_start: js-sdk",
    "GitHub repository: favizz/js-sdk",
    "Fixer Agent: Handling issue K1 [MAJOR] - typescript:S100 at stage queued...",
    "Pull request created successfully: #5 (https://github.com/favizz/js-sdk/pull/5)",
    "gate_error: PR #5 durationMs=10",
    "merge_proof: PR #5 merge=false reasons=the tests do not run changed line(s) 4",
    "issue_done: K1 outcome=needs_approval reason=the tests do not run changed line(s) 4",
    "sweep_end: js-sdk exit=0",
    "sweep_start: hono",
    "GitHub repository: favizz/hono",
    "Fixer Agent: Handling issue K2 [MINOR] - typescript:S200 at stage queued...",
    "Pull request created successfully: #5 (https://github.com/favizz/hono/pull/5)",
    "gate_ok: PR #5 durationMs=10",
    "merge_proof: PR #5 merge=false reasons=the reviewer found a problem: it changes timing; the tests do not run changed line(s) 9",
    "issue_done: K2 outcome=needs_approval reason=the reviewer found a problem: it changes timing",
    "Fixer Agent: Handling issue K3 [MINOR] - typescript:S300 at stage queued...",
    "Pull request created successfully: #6 (https://github.com/favizz/hono/pull/6)",
    "gate_ok: PR #6 durationMs=10",
    "merge_proof: PR #6 merge=true reasons=-",
    "issue_done: K3 outcome=merged reason=successfully merged",
    "Fixer Agent: Handling issue K4 [MINOR] - typescript:S400 at stage pr_opened...",
    "gate_ok: PR #7 durationMs=10",
    "issue_done: K4 outcome=needs_approval reason=merge_mode off",
    "shepherd_start: 3 open, 2 to judge",
    "shepherd_verdict: PR #9 kept the tests do not run changed line(s) 3",
    "shepherd_verdict: PR #10 merged proven",
    "sweep_end: hono exit=0",
    "skipped_issue: K9 reason=do not retry",
    "skipped_issue: K9 reason=do not retry",
    "night_end: 2 sweeps done, 0 failed"
  );

describe("morning report parsing", () => {
  it("gives each gate and pull request to the repository of its sweep", () => {
    const s = parseNightLog(night());
    const by = (key: string) => s.issues.find((i) => i.key === key)!;
    expect(by("K1").gate).toBe("ERROR");
    expect(by("K2").gate).toBe("OK");
    expect(by("K2").pr).toEqual({ number: 5, url: "https://github.com/favizz/hono/pull/5" });
  });

  it("takes the pull request of a resumed issue from its gate line", () => {
    const k4 = parseNightLog(night()).issues.find((i) => i.key === "K4")!;
    expect(k4.pr).toEqual({ number: 7, url: "https://github.com/favizz/hono/pull/7" });
    expect(k4.gate).toBe("OK");
  });

  it("counts merge_proof merge=false and Shepherd kept verdicts, not what was merged", () => {
    const s = parseNightLog(night());
    expect(s.caught!.map((c) => `${c.target}#${c.pr.number}:${c.source}`)).toEqual(["js-sdk#5:proof", "hono#5:proof", "hono#9:shepherd"]);
    expect(s.caught![0].pr.url).toBe("https://github.com/favizz/js-sdk/pull/5");
    expect(s.proofRecords).toBe(5);
  });

  it("drops a refusal once the pull request is merged", () => {
    const s = parseNightLog(
      logOf(
        "sweep_start: hono",
        "GitHub repository: favizz/hono",
        "shepherd_verdict: PR #9 kept the tests do not run changed line(s) 3",
        "shepherd_verdict: PR #9 merged proven"
      )
    );
    expect(s.caught).toEqual([]);
  });

  it("keeps a skipped issue once", () => {
    expect(parseNightLog(night()).skippedIssues).toHaveLength(1);
  });

  it("counts sweeps from the sweep_start lines", () => {
    const text = logOf("sweep_start: a", "sweep_resume: k", "sweep_start: a", "sweep_start: b");
    expect(parseNightLog(text).sweeps).toHaveLength(3);
  });
});

describe("morning report rendering", () => {
  it("opens with Last night, and lists what was caught with links", () => {
    const s = parseNightLog(night());
    const md = renderMarkdown(s, ctx);
    expect(md.indexOf("## Last night")).toBeLessThan(md.indexOf("## TL;DR"));
    expect(md).toContain("## Caught before merge");
    expect(md).toContain("| js-sdk | [#5](https://github.com/favizz/js-sdk/pull/5) | proof rule |");
    expect(md).toContain("| hono | [#5](https://github.com/favizz/hono/pull/5) | reviewer + proof rule |");
    expect(md).toContain("[#9](https://github.com/favizz/hono/pull/9)");
    const html = renderHtml(s, ctx);
    expect(html).toContain("<h2>Caught before merge</h2>");
    expect(html).toContain("https://github.com/favizz/hono/pull/9");
  });

  it("writes Last night from the log numbers alone", () => {
    const text = lastNight(parseNightLog(night()));
    expect(text).toContain("2 sweeps over 2 repos");
    // The fixer merged K3; the Shepherd merged PR #10.
    expect(text).toContain("merged 2");
    expect(text).toContain("refused 3 before merge, most often because the tests do not run changed line(s) 4 (2 of 3)");
    expect(text).not.toMatch(BANNED);
    expect(text.split("\n")).toHaveLength(1);
  });

  it("names the broken merge that needs a person first, and makes no joke about it", () => {
    const text = lastNight({
      ...parseNightLog(night()),
      reverts: [{ target: "hono", pr: { number: 6 }, reason: "tests fail" }],
    });
    expect(text).toContain("1 merge broke the base branch and is not reverted");
    expect(text).toContain("the broken merges first");
    expect(text).not.toContain("history books");
  });

  it("says so when the log predates merge-proof records, and when the night is empty", () => {
    expect(lastNight(parseNightLog(logOf("sweep_start: a", "sweep_end: a exit=0")))).toContain("no merge-proof records");
    expect(lastNight(parseNightLog(""))).toContain("did not run a sweep");
  });

  it("lists a repeated skipped line once, in both formats", () => {
    const s = parseNightLog(night());
    s.skippedIssues.push({ ...s.skippedIssues[0] });
    expect(renderMarkdown(s, ctx).match(/- Issue K9: do not retry/g)).toHaveLength(1);
    expect(renderHtml(s, ctx).match(/<code>K9<\/code>/g)).toHaveLength(1);
  });

  it("shows an unknown pull request, gate and main-branch gate as dashes", () => {
    const s = parseNightLog(night());
    s.issues[0] = { ...s.issues[0], pr: undefined, gate: undefined, outcome: "needs_approval" };
    const md = renderMarkdown(s, { ...ctx, gates: { "js-sdk": "UNKNOWN", hono: undefined } });
    expect(md).toContain("| js-sdk | - | S100 | MAJOR | - |");
    expect(md).toContain("Main branch quality gate now: not checked.");
    expect(md).not.toContain("UNKNOWN");
    expect(renderMarkdown(s, { ...ctx, gates: { "js-sdk": "OK", hono: "UNKNOWN" } })).toContain("now: js-sdk OK.");
    const html = renderHtml(s, ctx);
    expect(html).not.toMatch(BANNED);
    expect(html).not.toContain("UNKNOWN");
  });

  it("never prints undefined or NaN, even for a log that has no dates or odd lines", () => {
    const s = parseNightLog(`{"result":"x"}\n{"ts":"1"}\nnot json\n${logOf("sweep_start: a", "shepherd_verdict: PR #3 kept")}`);
    for (const out of [renderMarkdown(s, ctx), renderHtml(s, ctx), lastNight(s), spokenReport(s)]) expect(out).not.toMatch(BANNED);
    const dirty = parseNightLog(logOf("sweep_start: a", "issue_done: K outcome=failed reason=TypeError: x is undefined"));
    expect(renderMarkdown(dirty, ctx)).not.toMatch(BANNED);
  });

  it("picks the most frequent reason, first on a tie", () => {
    expect(topReason(["a 1", "b", "a 2"])).toMatchObject({ text: "a 1", count: 2 });
    expect(topReason(["x", "y"])).toMatchObject({ text: "x", count: 1 });
    expect(topReason([])).toBeNull();
  });
});

describe("the real logs", () => {
  const dir = path.join(__dirname, "..", "runs");
  const logs = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith(".log")).map((f) => path.join(dir, f)).filter((f) => countLogLines(f) >= 20)
    : [];

  it.skipIf(logs.length === 0)("count the sweep_start lines, print no undefined or NaN, and no PR without a number", () => {
    for (const file of logs) {
      const text = fs.readFileSync(file, "utf-8");
      const s = parseNightLog(text);
      const starts = text.split("\n").filter((l) => /"result":"sweep_start: /.test(l)).length;
      expect(s.sweeps.length, file).toBe(starts);
      const c = { ...ctx, logFile: path.basename(file), integrity: { ok: true, lines: s.lineCount } };
      const md = renderMarkdown(s, c);
      expect(md, file).not.toMatch(BANNED);
      expect(md, file).not.toMatch(/#undefined|\(undefined\)/);
      expect(md, file).toContain(`in ${starts} sweeps`);
      expect(renderHtml(s, c), file).not.toMatch(BANNED);
      const skipped = md.split("## Skipped on purpose")[1]?.split("## Timeline")[0].split("\n").filter((l) => l.startsWith("- ")) ?? [];
      expect(new Set(skipped).size, file).toBe(skipped.length);
    }
  });

  it.skipIf(!fs.existsSync(path.join(dir, "2026-12-19-run-2.log")))("2026-12-19-run-2 has its gates and pull requests, and a Last night paragraph", () => {
    const text = fs.readFileSync(path.join(dir, "2026-12-19-run-2.log"), "utf-8");
    const s = parseNightLog(text);
    const md = renderMarkdown(s, ctx);
    expect(md).toMatch(/\| hono \| \[#13\]\(https:\/\/github.com\/favizz\/hono\/pull\/13\) \| S9383 \| MAJOR \| OK \|/);
    expect(md).toMatch(/\| hono \| \[#19\]\([^)]+\) \| S3796 \| BLOCKER \| OK \|/);
    expect(md).toContain("## Last night");
    expect(md).toContain("Main branch quality gate now: not checked.");
  });
});

describe("report files", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "report-files-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps the spoken report under 120 words, in plain sentences", () => {
    const spoken = spokenReport(parseNightLog(night()));
    expect(spoken.split(/\s+/).length).toBeLessThan(120);
    expect(spoken).toMatch(/^Good morning\./);
    expect(spoken).not.toMatch(/[#`*|]|https?:/);
    const long = parseNightLog(night());
    long.caught![0].reason = "word ".repeat(300);
    expect(spokenReport(long).split(/\s+/).length).toBeLessThan(120);
  });

  it("writes the text and runs say through execFile only on macOS", async () => {
    const say = vi.fn().mockResolvedValue(undefined);
    const txt = path.join(dir, "r.morning-report.txt");
    const m4a = path.join(dir, "r.morning-report.m4a");

    expect(await writeAudio("Hello there.", txt, m4a, { platform: "darwin", say })).toBe(`Audio: ${m4a}`);
    expect(say).toHaveBeenCalledWith("say", ["-o", m4a, "--data-format=aac", "-f", txt]);
    expect(fs.readFileSync(txt, "utf-8")).toBe("Hello there.\n");

    say.mockClear();
    expect(await writeAudio("Hello there.", txt, m4a, { platform: "linux", say })).toContain("skipped");
    expect(say).not.toHaveBeenCalled();
    expect(fs.existsSync(txt)).toBe(true);

    say.mockRejectedValue(new Error("say: not found\nmore"));
    expect(await writeAudio("Hello.", txt, m4a, { platform: "darwin", say })).toContain("`say` failed: say: not found");
  });

  it("writes md and html beside the log, and the audio files only with audio", async () => {
    const log = path.join(dir, "night-1.log");
    fs.writeFileSync(log, night() + "\n");
    const say = vi.fn().mockResolvedValue(undefined);

    await writeReport(log, {});
    expect(fs.existsSync(path.join(dir, "night-1.morning-report.md"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "night-1.morning-report.html"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "night-1.morning-report.txt"))).toBe(false);

    const out = await writeReport(log, {}, { audio: true, platform: "darwin", say });
    expect(fs.readFileSync(path.join(dir, "night-1.morning-report.txt"), "utf-8").trim()).toBe(out.spoken);
    expect(say).toHaveBeenCalledOnce();
    expect(say.mock.calls[0][1]).toContain(path.join(dir, "night-1.morning-report.m4a"));
  });

  it("counts the lines that hold something", () => {
    const log = path.join(dir, "a.log");
    fs.writeFileSync(log, "a\n\nb\n  \nc\n");
    expect(countLogLines(log)).toBe(3);
  });
});

describe("fetchGates", () => {
  const targets = [
    { name: "a", sonarProjectKey: "ka", baseBranch: "main" },
    { name: "b", sonarProjectKey: "kb" },
    { name: "c", sonarProjectKey: "kc" },
  ];

  it("asks without a token too, and leaves a gate it cannot read unknown", async () => {
    const calls: { url: string; headers: any }[] = [];
    const fake = (async (url: string, init: any) => {
      calls.push({ url, headers: init.headers });
      if (url.includes("kb")) return { ok: false } as Response;
      if (url.includes("kc")) throw new Error("offline");
      return { ok: true, json: async () => ({ projectStatus: { status: "OK" } }) } as Response;
    }) as unknown as typeof fetch;

    const gates = await fetchGates(targets, {}, fake);
    expect(gates).toEqual({ a: "OK", b: undefined, c: undefined });
    expect(calls[0].headers).toEqual({});
    expect(calls[0].url).toContain("branch=main");

    await fetchGates(targets.slice(0, 1), { SONAR_TOKEN: "t" }, fake);
    expect(calls.at(-1)!.headers).toEqual({ Authorization: "Bearer t" });
  });
});
