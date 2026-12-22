/**
 * Pull-the-plug test: `npm run plug-test`. No accounts, no API keys, no network.
 *
 * The real crew (src/index.ts, what a night runs for each sweep) works against local fakes: a
 * temporary git repository with a bare "origin", an HTTP server on 127.0.0.1 standing in for SonarQube
 * and GitHub, and a fake coding agent. It is SIGKILLed twice and started three times.
 *
 * Everything lives in one temporary directory, which is removed on PASS and kept on FAIL (or with
 * KEEP_PLUG_TEST=1). The crew gets a clean environment, so no real secret can reach it.
 */
import { ChildProcess, execFileSync, spawn } from "child_process";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { nextRunLogPath } from "../src/logger.js";
import { verifyLogDetailed } from "../src/verify-log.js";

const CREW_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO = "plug/target";
const PROJECT = "plug_target";
const RUN_TIMEOUT_MS = 120_000;

/** The product: three tiny files with one smell each. */
const PRODUCTS = [
  {
    key: "PLUG-1",
    rule: "javascript:S7773",
    severity: "CRITICAL",
    file: "src/port.mjs",
    source: "export function readPort(text) {\n  return parseInt(text, 10);\n}\n",
    smell: "parseInt(",
    fix: "Number.parseInt(",
    message: "Prefer `Number.parseInt` over `parseInt`.",
  },
  {
    key: "PLUG-2",
    rule: "javascript:S7765",
    severity: "MAJOR",
    file: "src/tags.mjs",
    source: "export function hasTag(tags, tag) {\n  return tags.indexOf(tag) !== -1;\n}\n",
    smell: "tags.indexOf(tag) !== -1",
    fix: "tags.includes(tag)",
    message: "Use `.includes()`, rather than `.indexOf()`, when checking for existence.",
  },
  {
    key: "PLUG-3",
    rule: "javascript:S7781",
    severity: "MINOR",
    file: "src/slug.mjs",
    source: 'export function slug(name) {\n  return name.replace(/ /g, "-");\n}\n',
    smell: "name.replace(/ /g,",
    fix: 'name.replaceAll(" ",',
    message: "Prefer `String#replaceAll()` over `String#replace()`.",
  },
];

const PRODUCT_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { readPort } from "../src/port.mjs";
import { slug } from "../src/slug.mjs";
import { hasTag } from "../src/tags.mjs";

test("the three products", () => {
  assert.equal(readPort("8080"), 8080);
  assert.equal(hasTag(["a"], "a"), true);
  assert.equal(hasTag(["a"], "b"), false);
  assert.equal(slug("a b c"), "a-b-c");
});
`;

/** COVERAGE_COMMAND of the target: the same test, with Node's own coverage written as lcov. */
const COVERAGE_SCRIPT = `import { execFileSync } from "node:child_process";
const dir = process.argv.find((a) => a.startsWith("--coverage.reportsDirectory=")).split("=")[1];
execFileSync(process.execPath, ["--test", "--experimental-test-coverage", "--test-reporter=lcov",
  "--test-reporter-destination=" + dir + "/lcov.info", "test/products.test.mjs"]);
`;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plug-test-")));
const dirs = {
  origin: path.join(root, "origin.git"),
  target: path.join(root, "target"),
  home: path.join(root, "home"),
  bin: path.join(root, "bin"),
  state: path.join(root, "state"),
  runs: path.join(root, "runs"),
};
for (const dir of [dirs.home, dirs.bin, dirs.state, dirs.runs]) fs.mkdirSync(dir);
const agentCallsFile = path.join(dirs.bin, "calls.jsonl");
const crewOutput = path.join(root, "crew.out");

// The caller's PATH is not passed on: only this Node's directory (the crew and the fake agent run `node`)
// and fixed system directories.
const GIT = "/usr/bin/git";
const SAFE_PATH = [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
const cleanEnv = { PATH: SAFE_PATH, HOME: dirs.home, GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT, args, { cwd, env: cleanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setIdentity(repo: string): void {
  git(repo, "config", "user.name", "Plug Test");
  git(repo, "config", "user.email", "plug-test@localhost");
}

function createRepositories(): void {
  git(root, "init", "--bare", "--initial-branch=main", dirs.origin);
  setIdentity(dirs.origin);
  git(root, "clone", dirs.origin, dirs.target);
  setIdentity(dirs.target);
  for (const product of PRODUCTS) write(path.join(dirs.target, product.file), product.source);
  write(path.join(dirs.target, "test/products.test.mjs"), PRODUCT_TEST);
  write(path.join(dirs.target, "coverage.mjs"), COVERAGE_SCRIPT);
  git(dirs.target, "checkout", "-B", "main");
  git(dirs.target, "add", "-A");
  git(dirs.target, "commit", "-m", "three tiny products, one smell each");
  git(dirs.target, "push", "-u", "origin", "main");
}

function installFakeAgent(): void {
  const agent = path.join(dirs.bin, "tirion");
  fs.copyFileSync(path.join(CREW_DIR, "scripts", "fake-tirion.cjs"), agent);
  fs.chmodSync(agent, 0o700);
  write(path.join(dirs.bin, "fixes.json"), JSON.stringify(Object.fromEntries(PRODUCTS.map((p) => [p.file, [p.smell, p.fix]]))));
}

// ---- The fake SonarQube and GitHub ----

interface FakePr {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  state: "open" | "closed";
  merged: boolean;
  /** The head commit that was merged. */
  mergedSha?: string;
  /** The squash commit on the base branch. */
  mergeCommit?: string;
  labels: string[];
  comments: string[];
}

const prs: FakePr[] = [];
const httpCalls: string[] = [];
/** Called when a pull request exists on the fake GitHub, before the crew is told. True: never answer. */
let onPullRequestCreated: (pr: FakePr) => boolean = () => false;

const headSha = (pr: FakePr) => pr.mergedSha ?? git(dirs.origin, "rev-parse", `refs/heads/${pr.head}`);
const issueOf = (pr: FakePr) => /\*\*Issue Key:\*\* `([^`]+)`/.exec(pr.body)?.[1];
const isFixed = (key: string) => prs.some((pr) => pr.merged && issueOf(pr) === key);

const sonarIssue = (p: (typeof PRODUCTS)[number]) => ({
  key: p.key,
  rule: p.rule,
  severity: p.severity,
  component: `${PROJECT}:${p.file}`,
  line: 2,
  message: p.message,
  type: "CODE_SMELL",
  status: isFixed(p.key) ? "CLOSED" : "OPEN",
});

const githubPr = (pr: FakePr) => ({
  number: pr.number,
  html_url: `http://plug.invalid/${REPO}/pull/${pr.number}`,
  title: pr.title,
  body: pr.body,
  state: pr.state,
  merged: pr.merged,
  merge_commit_sha: pr.mergeCommit ?? null,
  head: { ref: pr.head, sha: headSha(pr), repo: { full_name: REPO } },
  base: { ref: pr.base },
});

/** Squash the branch into the bare origin's base branch, as GitHub would. */
function mergeInOrigin(pr: FakePr, title: string): void {
  const sha = headSha(pr);
  const base = git(dirs.origin, "rev-parse", `refs/heads/${pr.base}`);
  const tree = git(dirs.origin, "merge-tree", "--write-tree", base, sha).split("\n")[0];
  const commit = git(dirs.origin, "commit-tree", tree, "-p", base, "-m", title);
  git(dirs.origin, "update-ref", `refs/heads/${pr.base}`, commit, base);
  Object.assign(pr, { merged: true, state: "closed", mergedSha: sha, mergeCommit: commit });
}

type Reply = [status: number, body: unknown] | "no-reply";

function sonarReply(url: URL): Reply {
  const q = url.searchParams;
  if (url.pathname === "/api/issues/search") {
    let issues = PRODUCTS.map(sonarIssue);
    if (q.has("issues")) issues = issues.filter((i) => i.key === q.get("issues"));
    else if (q.has("pullRequest")) issues = [];
    else issues = issues.filter((i) => i.status === "OPEN");
    return [200, { total: issues.length, issues }];
  }
  if (url.pathname === "/api/project_pull_requests/list") {
    return [200, { pullRequests: prs.map((pr) => ({ key: String(pr.number), branch: pr.head, commit: { sha: headSha(pr) } })) }];
  }
  if (url.pathname === "/api/project_analyses/search") {
    return [200, { analyses: prs.filter((pr) => pr.mergeCommit).map((pr) => ({ key: `A${pr.number}`, revision: pr.mergeCommit })) }];
  }
  if (url.pathname === "/api/qualitygates/project_status") return [200, { projectStatus: { status: "OK", conditions: [] } }];
  return [404, { message: "not faked" }];
}

function githubReply(method: string, url: URL, body: any): Reply {
  const route = url.pathname.replace(`/github/repos/${REPO}`, "");

  if (route === "/pulls" && method === "GET") {
    // GitHub filters by head only when it is written "owner:branch"; otherwise it ignores it.
    const head = url.searchParams.get("head");
    const branch = head?.includes(":") ? head.slice(head.indexOf(":") + 1) : null;
    const state = url.searchParams.get("state") ?? "open";
    return [200, prs.filter((pr) => pr.state === state && (!branch || pr.head === branch)).map(githubPr)];
  }
  if (route === "/pulls" && method === "POST") {
    if (prs.some((pr) => pr.state === "open" && pr.head === body.head)) {
      return [422, { message: "Validation Failed", errors: [{ message: `A pull request already exists for ${body.head}.` }] }];
    }
    const pr: FakePr = { number: prs.length + 1, title: body.title, body: body.body, head: body.head, base: body.base, state: "open", merged: false, labels: [], comments: [] };
    prs.push(pr);
    return onPullRequestCreated(pr) ? "no-reply" : [201, githubPr(pr)];
  }

  const match = /^\/(pulls|issues)\/(\d+)(\/\w+)?$/.exec(route);
  const pr = prs.find((p) => p.number === Number(match?.[2]));
  if (!match || !pr) return [404, { message: "Not Found" }];
  const action = `${method} ${match[1]}${match[3] ?? ""}`;

  if (action === "GET pulls") return [200, githubPr(pr)];
  if (action === "GET pulls/files") {
    return [200, git(dirs.origin, "diff", "--name-only", `${pr.base}...${headSha(pr)}`).split("\n").map((filename) => ({ filename }))];
  }
  if (action === "PATCH pulls") {
    pr.state = body.state;
    return [200, githubPr(pr)];
  }
  if (action === "PUT pulls/merge") {
    if (pr.state !== "open") return [405, { message: "Pull Request is not mergeable" }];
    if (body.sha && body.sha !== headSha(pr)) return [409, { message: "Head branch was modified" }];
    mergeInOrigin(pr, body.commit_title);
    return [200, { merged: true }];
  }
  if (action === "POST issues/labels") {
    pr.labels.push(...body.labels);
    return [200, pr.labels.map((name) => ({ name }))];
  }
  if (action === "POST issues/comments") {
    pr.comments.push(body.body);
    return [201, {}];
  }
  return [404, { message: "Not Found" }];
}

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let reply: Reply;
    try {
      if (method === "HEAD") reply = [200, {}]; // the crew's "am I online" probe
      else if (url.pathname.startsWith("/github/")) reply = githubReply(method, url, raw ? JSON.parse(raw) : {});
      else reply = sonarReply(url);
    } catch (err) {
      reply = [500, { message: String(err) }];
    }
    httpCalls.push(`${method} ${req.url} -> ${reply === "no-reply" ? "plug pulled" : reply[0]}`);
    if (reply === "no-reply") return void res.destroy();
    res.writeHead(reply[0], { "Content-Type": "application/json" });
    res.end(method === "HEAD" ? undefined : JSON.stringify(reply[1]));
  });
});

// ---- The crew process ----

interface AgentCall {
  event: "start" | "done";
  role: "fixer" | "reviewer";
  file: string;
  pid: number;
}

function agentCalls(): AgentCall[] {
  if (!fs.existsSync(agentCallsFile)) return [];
  return fs.readFileSync(agentCallsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** SIGKILL a whole process group; false when there is nothing left to kill. */
function killGroup(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

interface Crew {
  child: ChildProcess;
  running: () => boolean;
  exited: Promise<string>;
}

const crews: Crew[] = [];

function startCrew(env: Record<string, string>): Crew {
  const out = fs.openSync(crewOutput, "a");
  const child = spawn(
    process.execPath,
    [path.join(CREW_DIR, "node_modules/tsx/dist/cli.mjs"), "src/index.ts", "--sweep", "--max-issues", "3"],
    { cwd: CREW_DIR, env, detached: true, stdio: ["ignore", out, out] }
  );
  fs.closeSync(out);
  let running = true;
  const timer = setTimeout(() => killGroup(child.pid), RUN_TIMEOUT_MS);
  const exited = new Promise<string>((resolve) => {
    const settle = (how: string) => {
      running = false;
      clearTimeout(timer);
      resolve(how);
    };
    child.on("exit", (code, signal) => settle(signal ?? `exit ${code}`));
    child.on("error", (err) => settle(err.message));
  });
  const crew = { child, running: () => running, exited };
  crews.push(crew);
  return crew;
}

/** Nothing outlives the test: every crew group and every agent group it started. */
function killEverything(): void {
  for (const crew of crews) if (crew.running()) killGroup(crew.child.pid);
  const calls = agentCalls();
  for (const call of calls) {
    if (call.event === "start" && !calls.some((c) => c.event === "done" && c.pid === call.pid)) killGroup(call.pid);
  }
}

// ---- The test ----

async function main(): Promise<boolean> {
  createRepositories();
  installFakeAgent();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const logFile = nextRunLogPath(dirs.runs);
  const env = {
    ...cleanEnv,
    SONAR_HOST_URL: address,
    GITHUB_API_URL: `${address}/github`,
    SONAR_PROJECT_KEY: PROJECT,
    REPO_FULL_NAME: REPO,
    TARGET_REPO_PATH: dirs.target,
    BASE_BRANCH: "main",
    TEST_COMMAND: "node --test test/products.test.mjs",
    COVERAGE_COMMAND: "node coverage.mjs",
    TIRION_BIN: path.join(dirs.bin, "tirion"),
    STATE_DIR: dirs.state,
    RUNS_DIR: dirs.runs,
    RUN_LOG_FILE: logFile,
    GATE_POLL_MS: "200",
    GATE_TIMEOUT_MS: "30000",
  };

  console.log(`plug-test: working in ${root}`);

  // Run 1: pull the plug while the agent is in the middle of editing the second issue.
  console.log("run 1: starting the crew...");
  const first = startCrew(env);
  let editing: AgentCall | undefined;
  while (!editing && first.running()) {
    editing = agentCalls().filter((c) => c.role === "fixer" && c.event === "start")[1];
    if (!editing) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // The agent runs in a process group of its own; a power cut takes it down too.
  const killedCrew = editing !== undefined && killGroup(first.child.pid);
  const killedAgent = editing !== undefined && killGroup(editing.pid);
  const firstEnd = await first.exited;
  const plug1 = killedCrew && killedAgent && firstEnd === "SIGKILL" && editing?.file === PRODUCTS[1].file;
  console.log(`run 1: ended with ${firstEnd}${plug1 ? ` while the agent was editing ${editing!.file}` : ""}`);

  // Run 2: pull the plug once the second pull request exists, before the crew even hears of it.
  console.log("run 2: starting the crew again...");
  let plug2 = false;
  let second: Crew | undefined;
  onPullRequestCreated = (pr) => {
    if (pr.number !== 2) return false;
    plug2 = !pr.merged && killGroup(second?.child.pid);
    return true;
  };
  second = startCrew(env);
  const secondEnd = await second.exited;
  plug2 = plug2 && secondEnd === "SIGKILL";
  onPullRequestCreated = () => false;
  console.log(`run 2: ended with ${secondEnd}${plug2 ? " right after pull request #2 was created" : ""}`);

  // Run 3: let it finish.
  console.log("run 3: starting the crew a third time...");
  const thirdEnd = await startCrew(env).exited;
  console.log(`run 3: ended with ${thirdEnd}\n`);

  const checks: Array<[name: string, pass: boolean, detail: string]> = [];
  checks.push(["plug pulled while the agent was editing issue 2", plug1, `run 1 ended with ${firstEnd}`]);
  checks.push(["plug pulled after PR 2 was created, before merge", plug2, `run 2 ended with ${secondEnd}`]);
  checks.push(["third run finished by itself", thirdEnd === "exit 0", thirdEnd]);

  const perIssue = PRODUCTS.map((p) => prs.filter((pr) => issueOf(pr) === p.key).length);
  checks.push([
    "exactly one pull request per issue",
    perIssue.every((n) => n === 1) && prs.length === PRODUCTS.length,
    PRODUCTS.map((p, i) => `${p.key}: ${perIssue[i]}`).join(", "),
  ]);

  // Work is finished when the agent reported "done"; it must never be started again after that.
  const calls = agentCalls();
  const runs = (role: string, file: string) => {
    const own = calls.filter((c) => c.role === role && c.file === file);
    const done = own.findIndex((c) => c.event === "done");
    return { starts: own.filter((c) => c.event === "start").length, repeated: done === -1 || own.slice(done + 1).some((c) => c.event === "start") };
  };
  const fixers = PRODUCTS.map((p) => runs("fixer", p.file));
  const reviewers = PRODUCTS.map((p) => runs("reviewer", p.file));
  checks.push([
    "agent not run again for finished work",
    // Issue 2 runs twice: its first run was interrupted, so it had not finished.
    [...fixers, ...reviewers].every((r) => !r.repeated) && fixers.map((r) => r.starts).join() === "1,2,1" && reviewers.every((r) => r.starts === 1),
    `fixer runs ${fixers.map((r) => r.starts).join("/")} (issue 2 was interrupted once), reviews ${reviewers.map((r) => r.starts).join("/")}`,
  ]);

  const inOrigin = PRODUCTS.filter((p) => git(dirs.origin, "show", `main:${p.file}`).includes(p.fix)).length;
  const merged = prs.filter((pr) => pr.merged).length;
  checks.push(["all three merged", merged === 3 && inOrigin === 3, `${merged} merged, ${inOrigin} fixes on origin/main`]);
  const healthy = fs.existsSync(logFile) ? (fs.readFileSync(logFile, "utf8").match(/post_merge_ok: PR #\d+/g) ?? []) : [];
  checks.push(["every merge passed the post-merge check", new Set(healthy).size === 3, `${new Set(healthy).size} of 3`]);

  // The crew's own account must agree: the Shepherd can merge a pull request the fixer lost track of.
  const checkpointFile = path.join(dirs.state, "checkpoint.json");
  const state = fs.existsSync(checkpointFile) ? JSON.parse(fs.readFileSync(checkpointFile, "utf8")) : {};
  const completed: string[] = state.completedIssueKeys ?? [];
  const failed: string[] = state.failedIssueKeys ?? [];
  checks.push([
    "crew recorded every issue as fixed",
    PRODUCTS.every((p) => completed.includes(p.key)) && failed.length === 0,
    `completed ${completed.join(", ") || "none"}; failed ${failed.join(", ") || "none"}`,
  ]);
  const stray = httpCalls.filter((call) => call.includes(" /github/") && call.endsWith("-> 404"));
  checks.push(["no call for a pull request that does not exist", stray.length === 0, stray[0] ?? "none"]);

  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
  const resumes = log.split("\n").filter((line) => line.includes("omega_workflow_resume")).length;
  checks.push(["log contains omega_workflow_resume", resumes > 0, `${resumes} line(s)`]);

  let chain: { ok: boolean; lines: number; brokenAt?: number };
  try {
    chain = verifyLogDetailed(logFile);
  } catch {
    chain = { ok: false, lines: 0 };
  }
  checks.push(["log hash chain verifies", chain.ok && chain.lines > 0, chain.ok ? `${chain.lines} lines` : `broken at line ${chain.brokenAt ?? "?"}`]);

  const width = Math.max(...checks.map(([name]) => name.length));
  console.log(`RESULT  ${"CHECK".padEnd(width)}  DETAIL`);
  for (const [name, pass, detail] of checks) console.log(`${pass ? "PASS  " : "FAIL  "}  ${name.padEnd(width)}  ${detail}`);
  return checks.every(([, pass]) => pass);
}

process.on("exit", killEverything);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

let passed = false;
try {
  passed = await main();
} catch (err) {
  console.error(`FAIL  the plug test itself broke: ${err instanceof Error ? err.stack : String(err)}`);
} finally {
  killEverything();
  server.closeAllConnections();
  server.close();
}

if (passed && !process.env.KEEP_PLUG_TEST) {
  fs.rmSync(root, { recursive: true, force: true });
} else {
  write(path.join(root, "http-calls.log"), httpCalls.join("\n") + "\n");
  console.log(`\nKept for inspection: ${root} (runs/*.log, crew.out, http-calls.log, bin/calls.jsonl)`);
}
console.log(passed ? "\nplug-test: PASS" : "\nplug-test: FAIL");
process.exitCode = passed ? 0 : 1;
