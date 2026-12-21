#!/usr/bin/env node
// The coding agent of the pull-the-plug test (scripts/plug-test.ts). The test copies this file to a
// temporary directory as `tirion` and points TIRION_BIN at it. It takes the prompt on stdin, edits the
// one file the prompt names, or answers the reviewer, and appends every invocation to calls.jsonl.
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
const role = args[args.indexOf("--mode") + 1] === "ask" ? "reviewer" : "fixer";
const file = / at (\S+?):\d+/.exec(prompt)?.[1];
const record = (event) =>
  fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify({ event, role, file, pid: process.pid }) + "\n");

if (role === "reviewer") {
  record("start");
  console.log("VERDICT: CORRECT");
  record("done");
} else {
  const [smell, fix] = JSON.parse(fs.readFileSync(path.join(__dirname, "fixes.json"), "utf8"))[file];
  const target = path.join(args[args.indexOf("-C") + 1], file);
  const before = fs.readFileSync(target, "utf8");
  if (!before.includes(smell)) {
    console.error(`fake agent error: ${file} does not contain the smell; was the worktree reset?`);
    process.exit(1);
  }
  // Leave the file half written for two seconds, so the plug can be pulled in the middle of an edit.
  fs.writeFileSync(target, before.slice(0, before.length / 2));
  record("start");
  setTimeout(() => {
    fs.writeFileSync(target, before.replace(smell, fix));
    record("done");
  }, 2000);
}
