import { describe, it, expect } from "vitest";
import { loadConfig, redactSecrets } from "../src/config.js";

describe("Config and Secret Redaction", () => {
  it("loads default config from env", () => {
    const config = loadConfig({
      GEMINI_API_KEY: "secret-gemini-key",
      SONAR_TOKEN: "secret-sonar-token",
      GITHUB_TOKEN: "secret-gh-token",
      SONAR_PROJECT_KEY: "my-project",
    });

    expect(config.geminiApiKey).toBe("secret-gemini-key");
    expect(config.sonarToken).toBe("secret-sonar-token");
    expect(config.githubToken).toBe("secret-gh-token");
    expect(config.sonarProjectKey).toBe("my-project");
    expect(config.testCommand).toBe("npm test");
  });

  it("loads custom test command", () => {
    const config = loadConfig({
      SONAR_PROJECT_KEY: "my-project",
      TEST_COMMAND: "yarn test-only",
    });
    expect(config.testCommand).toBe("yarn test-only");
  });

  it("redacts all secrets from log strings and error messages", () => {
    const config = loadConfig({
      GEMINI_API_KEY: "secret-gemini-12345",
      SONAR_TOKEN: "sonar_token_xyz987",
      GITHUB_TOKEN: "ghp_abcdef1234567890",
      SONAR_PROJECT_KEY: "my-project"
    });

    const rawMessage =
      "Request failed with SONAR_TOKEN=sonar_token_xyz987 and GEMINI_API_KEY=secret-gemini-12345. Push using ghp_abcdef1234567890.";
    const redacted = redactSecrets(rawMessage, config);

    expect(redacted).not.toContain("secret-gemini-12345");
    expect(redacted).not.toContain("sonar_token_xyz987");
    expect(redacted).not.toContain("ghp_abcdef1234567890");
    expect(redacted).toBe(
      "Request failed with SONAR_TOKEN=[REDACTED] and GEMINI_API_KEY=[REDACTED]. Push using [REDACTED]."
    );
  });
});
