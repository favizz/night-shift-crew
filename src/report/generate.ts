import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { verifyLogDetailed } from "../verify-log.js";
import { parseNightLog, type NightSummary } from "./parse.js";
import { renderHtml, renderMarkdown, scrub } from "./render.js";
import { spokenReport } from "./story.js";

const execFileAsync = promisify(execFile);

export interface ReportTarget {
  name: string;
  sonarProjectKey: string;
  baseBranch?: string;
}

/** Logs with fewer lines than this are smoke tests and aborted starts; `report:all` skips them. */
export const MIN_REPORT_LINES = 20;

/** The main-branch quality gate of each target. A gate that could not be read is left undefined. */
export async function fetchGates(
  targets: ReportTarget[],
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch
): Promise<Record<string, string | undefined>> {
  const host = env.SONAR_HOST_URL || "https://sonarcloud.io";
  const token = env.SONAR_TOKEN;
  const gates: Record<string, string | undefined> = {};
  for (const t of targets) {
    gates[t.name] = undefined;
    try {
      // Without a token the request is still made: a public project answers it.
      const resp = await fetchFn(
        `${host}/api/qualitygates/project_status?projectKey=${encodeURIComponent(t.sonarProjectKey)}&branch=${encodeURIComponent(t.baseBranch || "main")}`,
        { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(10_000) }
      );
      if (!resp.ok) continue;
      const data = (await resp.json()) as { projectStatus?: { status?: unknown } };
      const status = data.projectStatus?.status;
      if (typeof status === "string" && status && status !== "UNKNOWN") gates[t.name] = status;
    } catch {
      // Unknown stays unknown.
    }
  }
  return gates;
}

export type Say = (command: string, args: string[]) => Promise<void>;

const runSay: Say = async (command, args) => {
  await execFileAsync(command, args);
};

/**
 * Write <textFile> with the spoken report and, on macOS only, <audioFile> made by `say`. `say` runs
 * through execFile, so no shell sees the text. Returns a line to print.
 */
export async function writeAudio(
  spoken: string,
  textFile: string,
  audioFile: string,
  options: { platform?: NodeJS.Platform; say?: Say } = {}
): Promise<string> {
  fs.writeFileSync(textFile, `${spoken}\n`);
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return `Audio: skipped, \`say\` exists on macOS only (text written to ${textFile})`;
  try {
    await (options.say ?? runSay)("say", ["-o", audioFile, "--data-format=aac", "-f", textFile]);
    return `Audio: ${audioFile}`;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return `Audio: skipped, \`say\` failed: ${message} (text written to ${textFile})`;
  }
}

export interface ReportFiles {
  summary: NightSummary;
  markdown: string;
  html: string;
  spoken: string;
  messages: string[];
}

/** Parse one log and write its morning report beside it: .md and .html, and with `audio` .txt and .m4a. */
export async function writeReport(
  logFile: string,
  gates: Record<string, string | undefined>,
  options: { audio?: boolean; platform?: NodeJS.Platform; say?: Say } = {}
): Promise<ReportFiles> {
  const integrity = verifyLogDetailed(logFile);
  const summary = parseNightLog(fs.readFileSync(logFile, "utf-8"));
  const context = { logFile: path.basename(logFile), integrity, gates };
  const markdown = renderMarkdown(summary, context);
  const html = renderHtml(summary, context);
  const spoken = scrub(spokenReport(summary));

  const base = path.join(path.dirname(logFile), path.basename(logFile, ".log"));
  const messages: string[] = [];
  if (!integrity.ok) messages.push(`Hash chain broken at line ${integrity.brokenAt ?? "-"}`);
  fs.writeFileSync(`${base}.morning-report.md`, markdown);
  fs.writeFileSync(`${base}.morning-report.html`, html);
  messages.push(`Markdown: ${base}.morning-report.md`, `HTML: ${base}.morning-report.html`);
  if (options.audio) {
    messages.push(await writeAudio(spoken, `${base}.morning-report.txt`, `${base}.morning-report.m4a`, options));
  }
  return { summary, markdown, html, spoken, messages };
}

/** Lines of a log that hold something. */
export function countLogLines(logFile: string): number {
  return fs.readFileSync(logFile, "utf-8").split("\n").filter((l) => l.trim()).length;
}
