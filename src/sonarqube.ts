import { Config } from "./config.js";
import { Logger } from "./logger.js";
import { ServiceUnavailableError } from "./network.js";
import fs from "fs";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  component: string;
  line?: number;
  message: string;
  type: string;
}

export interface SonarQualityGateStatus {
  status: "OK" | "WARN" | "ERROR";
  conditions?: Array<{
    metric: string;
    status: string;
    actualValue?: string;
  }>;
}

export class SonarQubeClient {
  private config: Config;
  private logger: Logger;

  constructor(config: Config, logger: Logger) {
    this.config = config;
    this.logger = logger;
  }

  private getAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.config.sonarToken) {
      const auth64 = Buffer.from(`${this.config.sonarToken}:`).toString("base64");
      headers["Authorization"] = `Basic ${auth64}`;
    }
    return headers;
  }

  public async fetchOpenCodeSmells(projectKey?: string): Promise<SonarIssue[]> {
    const key = projectKey || this.config.sonarProjectKey;
    const url = `${this.config.sonarHostUrl}/api/issues/search?componentKeys=${encodeURIComponent(
      key
    )}&types=CODE_SMELL,BUG&statuses=OPEN&ps=500`;

    this.logger.infoLegacy(`Fetching open code smells and bugs for project ${key}...`);

    try {
      const maxPages = 10;
      const all: SonarIssue[] = [];
      let total = 0;

      for (let page = 1; page <= maxPages; page++) {
        const pageUrl = page === 1 ? url : `${url}&p=${page}`;
        const response = await fetch(pageUrl, {
          headers: this.getAuthHeaders(),
        });

        if (!response.ok) {
          this.logger.warnLegacy(
            `SonarQube API returned status ${response.status}.`
          );
          if (page === 1) return [];
          break;
        }

        const data = (await response.json()) as {
          issues?: SonarIssue[];
          total?: number;
          paging?: { total?: number };
        };
        const pageIssues = data.issues || [];
        all.push(...pageIssues);
        total = data.paging?.total ?? data.total ?? all.length;

        if (pageIssues.length === 0 || all.length >= total) break;
      }

      this.logger.infoLegacy(`Fetched ${all.length} of ${total} open issues`);
      const issues = all;

      const skippedRules = JSON.parse(fs.readFileSync("./config/skip-rules.json", "utf-8"));
      const counts: Record<string, number> = {};
      const filteredIssues = issues.filter(issue => {
          if (skippedRules[issue.rule]) {
              counts[issue.rule] = (counts[issue.rule] || 0) + 1;
              return false;
          }
          return true;
      });

      for (const rule of Object.keys(counts)) {
          this.logger.infoLegacy(`skipped_rule: ${rule} x${counts[rule]} - ${skippedRules[rule]}`);
      }

      this.logger.infoLegacy(`Retrieved ${issues.length} total, filtered to ${filteredIssues.length} issues.`);
      return filteredIssues;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.errorLegacy(`Failed to fetch code smells from SonarQube API: ${msg}`);
      return [];
    }
  }

  public async getIssues(projectKey: string, pullRequestKey: string): Promise<SonarIssue[]> {
    const url = `${this.config.sonarHostUrl}/api/issues/search?componentKeys=${encodeURIComponent(
      projectKey
    )}&pullRequest=${encodeURIComponent(pullRequestKey)}&resolved=false`;

    try {
      const response = await fetch(url, { headers: this.getAuthHeaders() });
      if (!response.ok) return [];
      const data = (await response.json()) as { issues?: SonarIssue[] };
      return data.issues || [];
    } catch {
      return [];
    }
  }

  public async getPullRequestFindings(pullRequestKey: string): Promise<string> {
    const issues = await this.getIssues(this.config.sonarProjectKey, pullRequestKey);
    const qg = await this.getQualityGateStatus(this.config.sonarProjectKey, pullRequestKey);
    
    let report = "Failed conditions:\n";
    if (qg.conditions) {
        report += qg.conditions.filter(c => c.status !== "OK").map(c => `- ${c.metric}: ${c.status} (actual: ${c.actualValue})`).join("\n");
    } else {
        report += "None available";
    }
    
    report += "\n\nUnresolved issues:\n";
    report += issues.map((i: SonarIssue) => `- ${i.message} (${i.rule})`).join("\n");
    
    return report;
  }

  public async waitIssueResolved(issueKey: string, branch: string, timeoutMs: number, pollIntervalMs: number): Promise<boolean> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      const url = `${this.config.sonarHostUrl}/api/issues/search?issues=${issueKey}&branch=${encodeURIComponent(branch)}`;
      try {
        const response = await fetch(url, { headers: this.getAuthHeaders() });
        if (response.ok) {
           const data = (await response.json()) as { issues: Array<{ status: string }> };
           if (data.issues && data.issues[0]) {
               const status = data.issues[0].status;
               if (status === "CLOSED" || status === "RESOLVED") return true;
           }
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    return false;
  }

  public async pollQualityGate(
    pullRequestKey: string,
    timeoutMs: number = 10 * 60 * 1000,
    pollIntervalMs: number = 5000,
    expectedSha?: string,
    nudge?: () => Promise<void>,
    nudgeAfterMs: number = 180000
  ): Promise<"OK" | "ERROR" | "TIMEOUT"> {
    let unknownCount = 0;
    let nudged = false;
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      if (expectedSha) {
        const prs = await this.listPullRequests();
        const pr = prs.find((p) => String(p.key) === pullRequestKey);
        if (pr?.commit?.sha !== expectedSha) {
          this.logger.infoLegacy(
            `Waiting for PR #${pullRequestKey} to update to commit ${expectedSha} (current: ${
              pr?.commit?.sha ?? "unknown"
            })...`
          );
          if (nudge && !nudged && Date.now() - startTime >= nudgeAfterMs) {
            nudged = true;
            try {
              await nudge();
            } catch (err) {
              this.logger.errorLegacy(
                `analysis_nudge_failed: PR #${pullRequestKey}: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
          continue;
        }
      }

      const status = await this.getQualityGateStatus(undefined, pullRequestKey);

      if (status.status === "OK") {
        unknownCount = 0;
        return "OK";
      }
      if (status.status === "ERROR") {
        unknownCount = 0;
        return "ERROR";
      }
      if (status.status === "UNKNOWN") {
        unknownCount++;
        if (unknownCount >= 3) {
            this.logger.errorLegacy(`gate_api_error: giving up after 3 failed calls`);
            return "TIMEOUT";
        }
      } else {
        unknownCount = 0;
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    return "TIMEOUT";
  }

  public async listPullRequests(): Promise<Array<{ key: string; branch: string; commit?: { sha: string } }>> {
    const url = `${this.config.sonarHostUrl}/api/project_pull_requests/list?project=${encodeURIComponent(
      this.config.sonarProjectKey
    )}`;
    try {
      const response = await fetch(url, {
        headers: this.getAuthHeaders(),
      });
      const data = (await response.json()) as { pullRequests: Array<{ key: string; branch: string; commit?: { sha: string } }> };
      return data.pullRequests || [];
    } catch {
      return [];
    }
  }

  private async getJson<T>(pathAndQuery: string): Promise<T> {
    const response = await fetch(`${this.config.sonarHostUrl}${pathAndQuery}`, { headers: this.getAuthHeaders() });
    if (!response.ok) {
      const message = `SonarQube API returned ${response.status}`;
      if (response.status === 429 || response.status >= 500) throw new ServiceUnavailableError(message);
      throw new Error(message);
    }
    return (await response.json()) as T;
  }

  /**
   * The gate of a pull request, or "NOT_ANALYSED" when its latest analysis is not of `headSha`.
   * Unlike getQualityGateStatus it throws when SonarQube cannot be asked.
   */
  public async getPullRequestGate(pullRequestKey: string, headSha: string): Promise<string> {
    const project = encodeURIComponent(this.config.sonarProjectKey);
    const { pullRequests } = await this.getJson<{ pullRequests?: Array<{ key: string; commit?: { sha: string } }> }>(
      `/api/project_pull_requests/list?project=${project}`
    );
    const analysed = pullRequests?.find((pr) => String(pr.key) === pullRequestKey);
    if (analysed?.commit?.sha !== headSha) return "NOT_ANALYSED";
    const data = await this.getJson<{ projectStatus?: { status?: string } }>(
      `/api/qualitygates/project_status?projectKey=${project}&pullRequest=${encodeURIComponent(pullRequestKey)}`
    );
    return data.projectStatus?.status ?? "NONE";
  }

  /** The gate of a branch's latest analysis. Throws when SonarQube cannot be asked. */
  public async getBranchGate(branch: string): Promise<string> {
    const data = await this.getJson<{ projectStatus?: { status?: string } }>(
      `/api/qualitygates/project_status?projectKey=${encodeURIComponent(this.config.sonarProjectKey)}&branch=${encodeURIComponent(branch)}`
    );
    return data.projectStatus?.status ?? "NONE";
  }

  /** The gate of the analysis of one commit of a branch, or null while there is no such analysis. */
  public async getCommitGate(branch: string, sha: string): Promise<string | null> {
    const { analyses } = await this.getJson<{ analyses?: Array<{ key: string; revision?: string }> }>(
      `/api/project_analyses/search?project=${encodeURIComponent(this.config.sonarProjectKey)}&branch=${encodeURIComponent(branch)}&ps=100`
    );
    const analysis = analyses?.find((a) => a.revision === sha);
    if (!analysis) return null;
    const data = await this.getJson<{ projectStatus?: { status?: string } }>(
      `/api/qualitygates/project_status?analysisId=${encodeURIComponent(analysis.key)}`
    );
    return data.projectStatus?.status ?? "NONE";
  }

  public async getQualityGateStatus(
    projectKey?: string,
    pullRequestKey?: string
  ): Promise<{ status: "OK" | "WARN" | "ERROR" | "NONE" | "UNKNOWN" | "TIMEOUT"; conditions?: Array<{ metric: string; status: string; actualValue?: string }> }> {
    const key = projectKey || this.config.sonarProjectKey;
    let url = `${this.config.sonarHostUrl}/api/qualitygates/project_status?projectKey=${encodeURIComponent(
      key
    )}`;
    if (pullRequestKey) {
      url += `&pullRequest=${encodeURIComponent(pullRequestKey)}`;
    }

    this.logger.infoLegacy(
      `Checking Quality Gate status for project=${key}, PR=${pullRequestKey || "none"}...`
    );

    try {
      const response = await fetch(url, {
        headers: this.getAuthHeaders(),
      });

      if (!response.ok) {
        const bodyText = await response.text();
        this.logger.warnLegacy(`SonarQube QG check returned status ${response.status}. Body: ${bodyText.substring(0, 300)}`);
        return { status: "UNKNOWN" };
      }

      const data = (await response.json()) as {
        projectStatus?: { status: "OK" | "WARN" | "ERROR" | "NONE"; conditions?: Array<{ metric: string; status: string; actualValue?: string }> };
      };
      const qgStatus = data.projectStatus?.status || "UNKNOWN";
      const conditions = data.projectStatus?.conditions;
      this.logger.infoLegacy(`SonarQube Quality Gate status result: ${qgStatus}`);
      return { status: qgStatus, conditions };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.errorLegacy(`Failed to check Quality Gate status: ${msg}`);
      return { status: "UNKNOWN" };
    }
  }
}
