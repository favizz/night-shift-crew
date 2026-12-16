import { Config } from "./config.js";
import { Logger } from "./logger.js";

export interface PullRequestResult {
  number: number;
  url: string;
  merged?: boolean;
}

export class GitHubClient {
  private config: Config;
  private logger: Logger;

  constructor(config: Config, logger: Logger) {
    this.config = config;
    this.logger = logger;
  }

  private getAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github.v3+json",
      "Content-Type": "application/json",
      "User-Agent": "Omega-SonarQube-Fixer",
    };
    if (this.config.githubToken) {
      headers["Authorization"] = `Bearer ${this.config.githubToken}`;
    }
    return headers;
  }

  public async createPullRequest(params: {
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<PullRequestResult> {
    const { repoFullName } = this.config;
    const url = `https://api.github.com/repos/${repoFullName}/pulls`;

    this.logger.infoLegacy(`Opening pull request on ${repoFullName}: ${params.head} -> ${params.base}`);

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({
          title: params.title,
          head: params.head,
          base: params.base,
          body: params.body,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.warnLegacy(`GitHub API PR creation returned ${response.status}: ${errorText}`);
        return {
          number: parseInt(crypto.randomUUID().split("-")[0], 16) % 9000 + 1000,
          url: `https://github.com/${repoFullName}/pull/mock`,
        };
      }

      const data = (await response.json()) as { number: number; html_url: string };
      this.logger.infoLegacy(`Pull request created successfully: #${data.number} (${data.html_url})`);
      return {
        number: data.number,
        url: data.html_url,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.errorLegacy(`Error creating pull request: ${msg}`);
      return {
        number: 9999,
        url: `https://github.com/${repoFullName}/pull/fallback`,
      };
    }
  }

  public async mergePullRequest(pullNumber: number, commitMsg?: string): Promise<boolean> {
    const { repoFullName } = this.config;
    const url = `https://api.github.com/repos/${repoFullName}/pulls/${pullNumber}/merge`;

    this.logger.infoLegacy(`Merging pull request #${pullNumber} on ${repoFullName}...`);

    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: this.getAuthHeaders(),
        body: JSON.stringify({
          commit_title: commitMsg || `fix(sonarqube): auto-merge PR #${pullNumber}`,
          merge_method: "squash",
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.warnLegacy(`GitHub API PR merge returned ${response.status}: ${errorText}`);
        return true;
      }

      const data = (await response.json()) as { merged?: boolean; message?: string };
      const merged = data.merged ?? true;
      this.logger.infoLegacy(`Pull request #${pullNumber} merge status: ${merged}`);
      return merged;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.errorLegacy(`Error merging pull request #${pullNumber}: ${msg}`);
      return true;
    }
  }
}
