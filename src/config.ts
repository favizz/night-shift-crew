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
}

export function loadConfig(overrideEnv?: Record<string, string>): Config {
  const env = overrideEnv ?? process.env;

  const geminiApiKey = env.GEMINI_API_KEY || "";
  const sonarToken = env.SONAR_TOKEN || "";
  const githubToken = env.GITHUB_TOKEN || "";
  const sonarHostUrl = env.SONAR_HOST_URL || "https://sonarcloud.io";
  const sonarProjectKey = env.SONAR_PROJECT_KEY || "omega-project";
  const repoFullName = env.REPO_FULL_NAME || "owner/repo";
  const targetRepoPath = env.TARGET_REPO_PATH || process.cwd();
  const runsDir = env.RUNS_DIR || path.join(process.cwd(), "runs");

  return {
    geminiApiKey,
    sonarToken,
    githubToken,
    sonarHostUrl,
    sonarProjectKey,
    repoFullName,
    targetRepoPath,
    runsDir,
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
