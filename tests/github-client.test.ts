import { describe, it, expect, vi } from "vitest";
import { GitHubClient } from "../src/github.js";
import { Logger } from "../src/logger.js";
import { Config } from "../src/config.js";

describe("GitHubClient", () => {
  const config = { repoFullName: "test/repo" } as Config;
  const logger = { infoLegacy: vi.fn(), warnLegacy: vi.fn(), errorLegacy: vi.fn() } as unknown as Logger;
  const client = new GitHubClient(config, logger);

  it("finds existing PR", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue([{ number: 123, html_url: "url" }]),
    });
    const result = await client.findOrCreatePullRequest({ title: "T", head: "h", base: "b", body: "B" });
    expect(result.number).toBe(123);
  });

  const refused = (status: number) => ({ ok: false, status, text: vi.fn().mockResolvedValue("refused") });
  const found = (prs: unknown[]) => ({ ok: true, json: vi.fn().mockResolvedValue(prs) });
  const params = { title: "T", head: "fix/x", base: "main", body: "B" };

  it("returns the open pull request of the branch when GitHub says one exists", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(refused(422)).mockResolvedValueOnce(found([{ number: 5, html_url: "url" }]));
    global.fetch = fetch;
    expect(await client.createPullRequest(params)).toEqual({ number: 5, url: "url" });
    expect(fetch.mock.calls[1][0]).toContain("/repos/test/repo/pulls?head=test%3Afix%2Fx&state=open");
  });

  it("throws instead of inventing a number when no pull request was made", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(refused(422)).mockResolvedValueOnce(found([]));
    await expect(client.createPullRequest(params)).rejects.toThrow("returned 422");
    global.fetch = vi.fn().mockResolvedValueOnce(refused(403));
    await expect(client.createPullRequest(params)).rejects.toThrow("returned 403");
    global.fetch = vi.fn().mockRejectedValueOnce(new Error("fetch failed"));
    await expect(client.createPullRequest(params)).rejects.toThrow("fetch failed");
  });
});
