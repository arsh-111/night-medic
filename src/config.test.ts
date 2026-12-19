import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, createRedactor, loadConfig, parseRepo } from "./config.ts";

const ENV = {
  SONAR_TOKEN: "sonar-secret-123",
  GITHUB_TOKEN: "fake-github-value-456",
  SONAR_PROJECT_KEY: "org_janvaani",
  TARGET_REPO: "https://github.com/org/JanVaani.git",
  TARGET_REPO_PATH: "C:\\work\\JanVaani",
  BASE_BRANCH: "main",
  SONAR_PR_ANALYSIS: "false",
  MAX_FIXES_PER_NIGHT: "10",
  CYCLE_MINUTES: "30"
};

describe("config", () => {
  it("parses a complete .env", () => {
    const config = loadConfig(ENV);
    assert.equal(config.targetRepo, "org/JanVaani");
    assert.equal(config.sonarPrAnalysis, false);
    assert.equal(config.maxFixesPerNight, 10);
    assert.equal(config.tirionBin, "tirion");
  });

  it("names every missing key without showing any value", () => {
    assert.throws(() => loadConfig({ ...ENV, SONAR_TOKEN: "", CYCLE_MINUTES: undefined }), (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /SONAR_TOKEN, CYCLE_MINUTES/);
      assert.doesNotMatch(error.message, /fake-github-value-456/);
      return true;
    });
  });

  it("rejects bad numbers and booleans", () => {
    assert.throws(() => loadConfig({ ...ENV, MAX_FIXES_PER_NIGHT: "zero" }), ConfigError);
    assert.throws(() => loadConfig({ ...ENV, SONAR_PR_ANALYSIS: "maybe" }), ConfigError);
  });

  it("accepts the usual repository spellings", () => {
    assert.equal(parseRepo("org/JanVaani"), "org/JanVaani");
    assert.equal(parseRepo("git@github.com:org/JanVaani.git"), "org/JanVaani");
    assert.equal(parseRepo("https://github.com/org/JanVaani//"), "org/JanVaani");
    assert.throws(() => parseRepo("JanVaani"), ConfigError);
  });

  it("redacts tokens and their basic-auth encodings", () => {
    const redact = createRedactor([ENV.SONAR_TOKEN, ENV.GITHUB_TOKEN]);
    const encoded = Buffer.from(`${ENV.SONAR_TOKEN}:`).toString("base64");
    assert.equal(redact(`a ${ENV.GITHUB_TOKEN} b ${encoded}`), "a *** b ***");
  });
});
