import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError } from "./config.ts";
import { loadRiskyRules, parseRiskyRules, riskyReason } from "./rules.ts";

describe("risky rules (config/rules.json)", () => {
  const policy = loadRiskyRules();

  it("sends security rules, hard-coded passwords and docker rules to a human", () => {
    for (const rule of ["pythonsecurity:S3649", "javasecurity:S2076", "jssecurity:S5131", "tssecurity:S5146", "python:S2068", "typescript:S2068", "docker:S6471"]) {
      assert.equal(riskyReason(rule, policy), "security-sensitive, needs review", rule);
    }
  });

  it("leaves ordinary rules alone", () => {
    for (const rule of ["python:S5850", "typescript:S1854", "javascript:S2068", "python:S20681"]) assert.equal(riskyReason(rule, policy), undefined, rule);
  });

  it("reads a custom list and rejects a malformed file", () => {
    const custom = parseRiskyRules(JSON.stringify({ needsHuman: { reason: "ask Asha", prefixes: ["kotlin:"], rules: [] } }));
    assert.equal(riskyReason("kotlin:S100", custom), "ask Asha");
    assert.throws(() => parseRiskyRules("{"), ConfigError);
    assert.throws(() => parseRiskyRules(JSON.stringify({ needsHuman: { prefixes: "docker:" } })), ConfigError);
  });
});
