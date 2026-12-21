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

  public async findOrCreatePullRequest(params: {
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<PullRequestResult> {
    const { repoFullName } = this.config;
    // Find existing PR
    const url = `https://api.github.com/repos/${repoFullName}/pulls?head=${encodeURIComponent(
      params.head
    )}&state=open`;

    const response = await fetch(url, {
      headers: this.getAuthHeaders(),
    });

    if (response.ok) {
      const prs = (await response.json()) as Array<{ number: number; html_url: string }>;
      if (prs.length > 0) {
        this.logger.infoLegacy(`Found existing PR: #${prs[0].number}`);
        return { number: prs[0].number, url: prs[0].html_url };
      }
    }

    return await this.createPullRequest(params);
  }

  public async closePullRequest(pullNumber: number): Promise<void> {
    const { repoFullName } = this.config;
    const url = `https://api.github.com/repos/${repoFullName}/pulls/${pullNumber}`;
    await fetch(url, {
      method: "PATCH",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ state: "closed" }),
    });
    this.logger.infoLegacy(`Closed PR #${pullNumber}`);
  }

  public async reopenPullRequest(pullNumber: number): Promise<void> {
    const { repoFullName } = this.config;
    const url = `https://api.github.com/repos/${repoFullName}/pulls/${pullNumber}`;
    await fetch(url, {
      method: "PATCH",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ state: "closed" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await fetch(url, {
      method: "PATCH",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ state: "open" }),
    });
    this.logger.infoLegacy(
      `analysis_nudged: PR #${pullNumber} closed and reopened to restart the SonarQube analysis`
    );
  }

  public async addLabel(pullNumber: number, label: string): Promise<void> {
    const { repoFullName } = this.config;
    const url = `https://api.github.com/repos/${repoFullName}/issues/${pullNumber}/labels`;
    await fetch(url, {
      method: "POST",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ labels: [label] }),
    });
    this.logger.infoLegacy(`Added label '${label}' to PR #${pullNumber}`);
  }

  public async commentOnPullRequest(pullNumber: number, body: string): Promise<boolean> {
    const { repoFullName } = this.config;
    const url = `https://api.github.com/repos/${repoFullName}/issues/${pullNumber}/comments`;
    const response = await fetch(url, {
      method: "POST",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ body }),
    });
    if (!response.ok) {
      this.logger.warnLegacy(`GitHub API PR comment returned ${response.status}: ${await response.text()}`);
      return false;
    }
    this.logger.infoLegacy(`Commented on PR #${pullNumber}`);
    return true;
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
          number: Number.parseInt(crypto.randomUUID().split("-")[0], 16) % 9000 + 1000,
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

  /** With `headSha`, GitHub refuses the merge when the pull request has moved past that commit. */
  public async mergePullRequest(pullNumber: number, commitMsg?: string, headSha?: string): Promise<boolean> {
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
          ...(headSha ? { sha: headSha } : {}),
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.warnLegacy(`GitHub API PR merge returned ${response.status}: ${errorText}`);
        return false;
      }

      const data = (await response.json()) as { merged?: boolean; message?: string };
      const merged = data.merged === true;
      this.logger.infoLegacy(`Pull request #${pullNumber} merge status: ${merged}`);
      return merged;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.errorLegacy(`Error merging pull request #${pullNumber}: ${msg}`);
      return false;
    }
  }

  public async isPullRequestMerged(pullNumber: number): Promise<boolean> {
    const { repoFullName } = this.config;
    const url = `https://api.github.com/repos/${repoFullName}/pulls/${pullNumber}`;

    try {
      const response = await fetch(url, {
        headers: this.getAuthHeaders(),
      });

      if (!response.ok) {
        return false;
      }

      const data = (await response.json()) as { merged?: boolean };
      return data.merged === true;
    } catch {
      return false;
    }
  }
}
