import fs from "fs";
import path from "path";
import crypto from "crypto";
import { parseNightLog } from "./parse.js";
import { renderMarkdown, renderHtml } from "./render.js";

// Ensure Node env
if (process.env.NODE_ENV !== "test") {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export function calculateHash(prevHash: string, line: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(prevHash + line);
  return hash.digest("hex");
}

async function main() {
  const args = process.argv.slice(2);
  const logFileArg = args.find((a) => !a.startsWith("--"));
  const post = args.includes("--post");

  let logFile = "";
  const runsDir = path.resolve("runs");

  if (logFileArg) {
    logFile = logFileArg.includes("/") ? logFileArg : path.join(runsDir, logFileArg);
  } else {
    const nightJsonPath = path.resolve("state/night.json");
    if (fs.existsSync(nightJsonPath)) {
      const night = JSON.parse(fs.readFileSync(nightJsonPath, "utf-8"));
      if (night.runLogFile) logFile = night.runLogFile;
    }

    if (!logFile) {
      const files = fs.readdirSync(runsDir)
        .filter((f) => f.endsWith(".log"))
        .map((f) => ({ name: f, time: fs.statSync(path.join(runsDir, f)).mtime.getTime() }))
        .sort((a, b) => b.time - a.time);
      if (files.length > 0) logFile = path.join(runsDir, files[0].name);
    }
  }

  if (!logFile || !fs.existsSync(logFile)) {
    console.error("Log file not found");
    process.exit(1);
  }

  // 1. Integrity check
  const lines = fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean);
  let prevHash = "0".repeat(64);
  let ok = true;
  for (let i = 0; i < lines.length; i++) {
    const obj = JSON.parse(lines[i]);
    const { hash: currentHash, ...content } = obj;
    const sortedContent = JSON.stringify(content, Object.keys(content).sort());
    if (currentHash !== calculateHash(prevHash, sortedContent)) {
      console.error(`Broken at line ${i + 1}`);
      ok = false;
      break;
    }
    prevHash = currentHash;
  }

  // 2. Gates
  const config = JSON.parse(fs.readFileSync("config/targets.json", "utf-8"));
  const sonarHost = process.env.SONAR_HOST_URL || "https://sonarcloud.io";
  const sonarToken = process.env.SONAR_TOKEN;
  const gates: Record<string, string> = {};

  for (const t of config) {
    if (!sonarToken) {
        gates[t.sonarProjectKey] = "UNKNOWN";
        continue;
    }
    try {
        const resp = await fetch(`${sonarHost}/api/qualitygates/project_status?projectKey=${t.sonarProjectKey}`, {
            headers: { Authorization: `Bearer ${sonarToken}` }
        });
        const data = (await resp.json()) as { projectStatus?: { status: string } };
        gates[t.sonarProjectKey] = data.projectStatus?.status || "UNKNOWN";
    } catch {
        gates[t.sonarProjectKey] = "UNKNOWN";
    }
  }

  // 3. Render
  const summary = parseNightLog(fs.readFileSync(logFile, "utf-8"));
  const context = {
      logFile: path.basename(logFile),
      integrity: { ok, lines: lines.length, brokenAt: ok ? undefined : lines.length },
      gates
  };
  const md = renderMarkdown(summary, context);
  const html = renderHtml(summary, context);

  const baseName = path.basename(logFile, ".log");
  fs.writeFileSync(path.join(runsDir, `${baseName}.morning-report.md`), md);
  fs.writeFileSync(path.join(runsDir, `${baseName}.morning-report.html`), html);

  console.log(`Markdown: ${path.join(runsDir, `${baseName}.morning-report.md`)}`);
  console.log(`HTML: ${path.join(runsDir, `${baseName}.morning-report.html`)}`);

  // 4. Post
  if (post) {
      if (!process.env.GITHUB_TOKEN) {
          console.log("GITHUB_TOKEN not set, not posting");
          process.exit(0);
      }
      const repo = process.env.CREW_REPO || "favizz/night-shift-crew";
      const resp = await fetch(`https://api.github.com/repos/${repo}/issues`, {
          method: "POST",
          headers: {
              Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
              Accept: "application/vnd.github+json"
          },
          body: JSON.stringify({
              title: `Morning report ${new Date().toISOString().split("T")[0]}`,
              body: md
          })
      });
      const data = (await resp.json()) as { html_url: string };
      console.log(data.html_url);
  }
}
