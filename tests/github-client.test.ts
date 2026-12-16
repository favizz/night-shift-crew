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
});
