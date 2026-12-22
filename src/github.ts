import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { ServiceUnavailableError } from "./network.js";

/** The GitHub REST API root. The plug test points it at a local fake. */
export function githubApiUrl(): string {
  return process.env.GITHUB_API_URL || "https://api.github.com";
}

export interface PullRequestResult {
  number: number;
  url: string;
  merged?: boolean;
}

export interface OpenPullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  headRef: string;
  headSha: string;
  /** "owner/name" the head branch lives in; differs from the target for a fork. */
  headRepo: string;
  baseRef: string;
}

function isRateLimited(response: Response, body: string): boolean {
  if (response.status === 429) return true;
  return (
    response.status === 403 &&
    (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after") || /rate limit/i.test(body))
  );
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
    return (await this.findOpenPullRequest(params.head)) ?? (await this.createPullRequest(params));
  }

  /** The open pull request of a branch of this repository, or null when there is none to be found. */
  private async findOpenPullRequest(branch: string): Promise<PullRequestResult | null> {
    const { repoFullName } = this.config;
    // GitHub ignores a head filter without "owner:" and would answer with every open pull request.
    const head = `${repoFullName.split("/")[0]}:${branch}`;
    const url = `${githubApiUrl()}/repos/${repoFullName}/pulls?head=${encodeURIComponent(head)}&state=open`;

    const response = await fetch(url, {
      headers: this.getAuthHeaders(),
    });
    if (!response.ok) return null;

    const prs = (await response.json()) as Array<{ number: number; html_url: string }>;
    if (prs.length === 0) return null;
    this.logger.infoLegacy(`Found existing PR: #${prs[0].number}`);
    return { number: prs[0].number, url: prs[0].html_url };
  }

  public async closePullRequest(pullNumber: number): Promise<void> {
    const { repoFullName } = this.config;
    const url = `${githubApiUrl()}/repos/${repoFullName}/pulls/${pullNumber}`;
    await fetch(url, {
      method: "PATCH",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ state: "closed" }),
    });
    this.logger.infoLegacy(`Closed PR #${pullNumber}`);
  }

  public async reopenPullRequest(pullNumber: number): Promise<void> {
    const { repoFullName } = this.config;
    const url = `${githubApiUrl()}/repos/${repoFullName}/pulls/${pullNumber}`;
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
    const url = `${githubApiUrl()}/repos/${repoFullName}/issues/${pullNumber}/labels`;
    await fetch(url, {
      method: "POST",
      headers: this.getAuthHeaders(),
      body: JSON.stringify({ labels: [label] }),
    });
    this.logger.infoLegacy(`Added label '${label}' to PR #${pullNumber}`);
  }

  public async commentOnPullRequest(pullNumber: number, body: string): Promise<boolean> {
    const { repoFullName } = this.config;
    const url = `${githubApiUrl()}/repos/${repoFullName}/issues/${pullNumber}/comments`;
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

  /**
   * Returns the pull request already open for the branch when there is one: a run that died after
   * GitHub made it asks again. Throws when there is no pull request, never inventing a number.
   */
  public async createPullRequest(params: {
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<PullRequestResult> {
    const { repoFullName } = this.config;
    const url = `${githubApiUrl()}/repos/${repoFullName}/pulls`;

    this.logger.infoLegacy(`Opening pull request on ${repoFullName}: ${params.head} -> ${params.base}`);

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
      if (response.status === 422) {
        const existing = await this.findOpenPullRequest(params.head);
        if (existing) return existing;
      }
      const message = `GitHub API PR creation returned ${response.status}`;
      const later = response.status >= 500 || response.status === 429 || /rate limit/i.test(errorText);
      if (later) throw new ServiceUnavailableError(message);
      throw new Error(message);
    }

    const data = (await response.json()) as { number: number; html_url: string };
    this.logger.infoLegacy(`Pull request created successfully: #${data.number} (${data.html_url})`);
    return {
      number: data.number,
      url: data.html_url,
    };
  }

  /** Every page of a list endpoint. Throws, rather than returning a partial list, when a page fails. */
  private async getAllPages<T>(url: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; ; page++) {
      const response = await fetch(`${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`, {
        headers: this.getAuthHeaders(),
      });
      if (!response.ok) {
        const body = await response.text();
        const message = `GitHub API returned ${response.status}: ${body.slice(0, 200)}`;
        if (response.status >= 500 || isRateLimited(response, body)) throw new ServiceUnavailableError(message);
        throw new Error(message);
      }
      const items = (await response.json()) as T[];
      all.push(...items);
      if (items.length < 100) return all;
    }
  }

  /** All open pull requests, oldest first. */
  public async listOpenPullRequests(): Promise<OpenPullRequest[]> {
    const prs = await this.getAllPages<{
      number: number;
      html_url: string;
      title: string;
      body: string | null;
      head: { ref: string; sha: string; repo: { full_name: string } | null };
      base: { ref: string };
    }>(`${githubApiUrl()}/repos/${this.config.repoFullName}/pulls?state=open&sort=created&direction=asc`);
    return prs.map((pr) => ({
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      body: pr.body ?? "",
      headRef: pr.head.ref,
      headSha: pr.head.sha,
      headRepo: pr.head.repo?.full_name ?? "",
      baseRef: pr.base.ref,
    }));
  }

  public async listPullRequestFiles(pullNumber: number): Promise<string[]> {
    const files = await this.getAllPages<{ filename: string }>(
      `${githubApiUrl()}/repos/${this.config.repoFullName}/pulls/${pullNumber}/files`
    );
    return files.map((file) => file.filename);
  }

  /**
   * With `headSha`, GitHub refuses the merge when the pull request has moved past that commit.
   * With `throwOnRateLimit`, a rate limit is thrown instead of being reported as a refused merge.
   */
  public async mergePullRequest(
    pullNumber: number,
    commitMsg?: string,
    headSha?: string,
    options?: { throwOnRateLimit?: boolean }
  ): Promise<boolean> {
    const { repoFullName } = this.config;
    const url = `${githubApiUrl()}/repos/${repoFullName}/pulls/${pullNumber}/merge`;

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
        if (options?.throwOnRateLimit && (response.status >= 500 || isRateLimited(response, errorText))) {
          throw new ServiceUnavailableError(`GitHub API PR merge returned ${response.status}`);
        }
        return false;
      }

      const data = (await response.json()) as { merged?: boolean; message?: string };
      const merged = data.merged === true;
      this.logger.infoLegacy(`Pull request #${pullNumber} merge status: ${merged}`);
      return merged;
    } catch (err: unknown) {
      if (err instanceof ServiceUnavailableError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.errorLegacy(`Error merging pull request #${pullNumber}: ${msg}`);
      return false;
    }
  }

  /** Unlike isPullRequestMerged it throws when GitHub cannot be asked. */
  public async getPullRequest(pullNumber: number): Promise<{ title: string; merged: boolean; mergeCommitSha: string | null }> {
    const url = `${githubApiUrl()}/repos/${this.config.repoFullName}/pulls/${pullNumber}`;
    const response = await fetch(url, { headers: this.getAuthHeaders() });
    if (!response.ok) {
      const body = await response.text();
      const message = `GitHub API returned ${response.status} for PR #${pullNumber}`;
      if (response.status >= 500 || isRateLimited(response, body)) throw new ServiceUnavailableError(message);
      throw new Error(message);
    }
    const data = (await response.json()) as { title: string; merged?: boolean; merge_commit_sha?: string | null };
    return { title: data.title, merged: data.merged === true, mergeCommitSha: data.merge_commit_sha ?? null };
  }

  public async isPullRequestMerged(pullNumber: number): Promise<boolean> {
    const { repoFullName } = this.config;
    const url = `${githubApiUrl()}/repos/${repoFullName}/pulls/${pullNumber}`;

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
