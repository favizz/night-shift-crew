/** `npm run report:all`: regenerate the morning report (md and html) of every runs/*.log with the current code. */
import fs from "fs";
import path from "path";
import { countLogLines, fetchGates, MIN_REPORT_LINES, writeReport } from "./generate.js";

async function main() {
  const runsDir = path.resolve("runs");
  const logs = fs.readdirSync(runsDir).filter((f) => f.endsWith(".log")).sort();
  const targets = JSON.parse(fs.readFileSync("config/targets.json", "utf-8"));
  const gates = await fetchGates(targets);

  let written = 0;
  let skipped = 0;
  for (const name of logs) {
    const file = path.join(runsDir, name);
    const lines = countLogLines(file);
    if (lines < MIN_REPORT_LINES) {
      console.log(`Skipped ${name}: ${lines} lines, fewer than ${MIN_REPORT_LINES}`);
      skipped++;
      continue;
    }
    await writeReport(file, gates);
    console.log(`Wrote ${name.replace(/\.log$/, "")}.morning-report.md and .html (${lines} lines)`);
    written++;
  }
  console.log(`${written} reports written, ${skipped} logs skipped`);
}

if (process.env.NODE_ENV !== "test") {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
