import { describe, it, expect } from "vitest";
import { renderMarkdown, renderHtml, type RenderContext, wib, shortRule } from "../src/report/render.js";
import type { NightSummary } from "../src/report/parse.js";

describe("report render", () => {
  const summary: NightSummary = {
    lineCount: 100,
    sweeps: [
      { target: "repo1", startedAt: "2026-12-17T00:00:00.000+07:00", endedAt: "2026-12-17T01:00:00.000+07:00", resumed: false },
      { target: "repo2", startedAt: "2026-12-17T01:00:00.000+07:00", endedAt: "2026-12-17T02:00:00.000+07:00", resumed: false }
    ],
    issues: [
      { target: "repo1", key: "i1", rule: "typescript:S6638", severity: "MAJOR", outcome: "merged", gate: "OK", verified: true, startedAt: "2026-12-17T00:30:00.000+07:00", reason: "fixed", pr: { number: 3, url: "https://github.com/repo1/pull/3" } },
      { target: "repo2", key: "i2", rule: "typescript:S1234", severity: "MINOR", outcome: "needs_approval", gate: "OK", startedAt: "2026-12-17T01:30:00.000+07:00", reason: "pending", pr: { number: 7, url: "https://github.com/repo2/pull/7" } },
      { target: "repo1", key: "i3", rule: "typescript:S5678", severity: "INFO", outcome: "failed", gate: "ERROR", startedAt: "2026-12-17T00:45:00.000+07:00", reason: "<b>error</b>" }
    ],
    skippedRules: [{ target: "repo1", rule: "S9999", count: 1, reason: "skip" }],
    skippedIssues: [],
    modelEvents: [],
    restarts: [],
    rejections: [],
    idleLines: 10
  };

  const ctx: RenderContext = {
    logFile: "runs/test.log",
    integrity: { ok: true, lines: 100 },
    gates: { repo1: "OK", repo2: "OK" }
  };

  it("renders markdown correctly", () => {
    expect(wib("2026-12-17T09:00:49.448Z")).toBe("16:00 WIB");
    expect(wib("2026-12-17T15:45:49.452+07:00")).toBe("15:45 WIB");
    const md = renderMarkdown(summary, ctx);
    expect(md).toContain("## Waiting for you");
    expect(md).toContain("[#7](https://github.com/repo2/pull/7)");
    expect(md).toContain("1 merged, 1 waiting for you, 1 not fixed");
    expect(md).toContain("Nothing merged without a passing SonarQube quality gate.");
    expect(md).toContain("00:00 WIB");
  });

  it("renders non-typescript rules without undefined", () => {
    const js: NightSummary = {
      ...summary,
      issues: summary.issues.map((i) => ({ ...i, rule: "javascript:S2201" }))
    };
    const md = renderMarkdown(js, ctx);
    expect(md).toContain("S2201");
    expect(md).not.toContain("undefined");
  });

  it("shortRule strips the language prefix", () => {
    expect(shortRule("typescript:S6841")).toBe("S6841");
    expect(shortRule("S1")).toBe("S1");
  });

  it("renders html correctly and escapes", () => {
    const html = renderHtml(summary, ctx);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("&lt;b&gt;error&lt;/b&gt;");
    expect(html).toContain('class="tiles"');
    expect(html).toContain("https://github.com/repo1/pull/3");
    expect(html).not.toContain("<pre>");
  });
});
