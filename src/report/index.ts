import fs from "fs";
import path from "path";
import { fetchGates, writeReport } from "./generate.js";

// Ensure Node env
if (process.env.NODE_ENV !== "test") {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const logFileArg = args.find((a) => !a.startsWith("--"));
  const post = args.includes("--post");
  const audio = args.includes("--audio");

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

  // 1. Gates, 2. parse and write the files
  const config = JSON.parse(fs.readFileSync("config/targets.json", "utf-8"));
  const gates = await fetchGates(config);
  const { summary, markdown: md, messages } = await writeReport(logFile, gates, { audio });
  for (const message of messages) console.log(message);

  // 3. Post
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
              title: `Morning report ${summary.startedAt?.slice(0, 10) ?? new Date().toISOString().slice(0, 10)}`,
              body: md
          })
      });
      if (!resp.ok) { console.error(`Posting failed: HTTP ${resp.status}`); process.exit(1); }
      const data = (await resp.json()) as { number?: unknown };
      const issueNumber = Number(data.number);
      console.log(Number.isSafeInteger(issueNumber) ? `Posted the report as issue #${issueNumber}` : "Posted the report issue");
  }
}
