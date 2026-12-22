import path from "path";

export interface Config {
  geminiApiKey: string;
  sonarToken: string;
  githubToken: string;
  sonarHostUrl: string;
  sonarProjectKey: string;
  repoFullName: string;
  targetRepoPath: string;
  runsDir: string;
  stateDir: string;
  gateTimeoutMs: number;
  gatePollMs: number;
  baseBranch: string;
  testCommand: string;
  /** Runs the tests with coverage. Without it coverage is unknown and nothing is merged automatically. */
  coverageCommand?: string;
  /** Type-checks the target. Run before its tests; a type error fails the check. Empty or absent: no type check. */
  typecheckCommand?: string;
  maxDiffLines: number;
}

export function loadConfig(overrideEnv?: Record<string, string>): Config {
  const env = overrideEnv ?? process.env;

  const geminiApiKey = env.GEMINI_API_KEY || "";
  const sonarToken = env.SONAR_TOKEN || "";
  const githubToken = env.GITHUB_TOKEN || "";
  const sonarHostUrl = env.SONAR_HOST_URL || "https://sonarcloud.io";
  const sonarProjectKey = env.SONAR_PROJECT_KEY;
  if (!sonarProjectKey) {
    throw new Error("SONAR_PROJECT_KEY is required but was not provided in the environment.");
  }
  const repoFullName = env.REPO_FULL_NAME || "owner/repo";
  const targetRepoPath = env.TARGET_REPO_PATH || process.cwd();
  const runsDir = env.RUNS_DIR || path.join(process.cwd(), "runs");
  const stateDir = env.STATE_DIR || path.join(process.cwd(), "state");
  const gateTimeoutMs = Number.parseInt(env.GATE_TIMEOUT_MS || "1200000", 10);
  const gatePollMs = Number.parseInt(env.GATE_POLL_MS || "30000", 10);
  const baseBranch = env.BASE_BRANCH || "main";
  const testCommand = env.TEST_COMMAND || "npm test";
  const maxDiffLines = Number.parseInt(env.MAX_DIFF_LINES || "20", 10);
  const coverageCommand = env.COVERAGE_COMMAND || undefined;
  const typecheckCommand = env.TYPECHECK_COMMAND?.trim() || undefined;

  return {
    geminiApiKey,
    sonarToken,
    githubToken,
    sonarHostUrl,
    sonarProjectKey,
    repoFullName,
    targetRepoPath,
    runsDir,
    stateDir,
    gateTimeoutMs,
    gatePollMs,
    baseBranch,
    testCommand,
    coverageCommand,
    typecheckCommand,
    maxDiffLines,
  };
}

export function redactSecrets(text: string, config: Config): string {
  if (!text) return text;
  let redacted = text;

  const secrets = [config.geminiApiKey, config.sonarToken, config.githubToken].filter(
    (s) => s && s.trim().length > 0
  );

  for (const secret of secrets) {
    redacted = redacted.split(secret).join("[REDACTED]");
  }

  return redacted;
}
