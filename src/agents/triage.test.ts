import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sonarIssue } from "../test-support/fakes.ts";
import { affectsOneFile, triage } from "./triage.ts";

const run = (issues = [sonarIssue()], processed: string[] = [], remaining = 10) => triage({ issues, processedKeys: new Set(processed), remainingTonight: remaining });

describe("triage", () => {
  it("queues INFO, MINOR and MAJOR issues", () => {
    const issues = ["INFO", "MINOR", "MAJOR"].map((severity, index) => sonarIssue({ key: `K${index}`, severity }));
    assert.deepEqual(run(issues).queued.map((issue) => issue.key), ["K0", "K1", "K2"]);
  });

  it("skips CRITICAL and BLOCKER issues", () => {
    const result = run([sonarIssue({ key: "C", severity: "CRITICAL" }), sonarIssue({ key: "B", severity: "BLOCKER" })]);
    assert.equal(result.queued.length, 0);
    assert.deepEqual(result.skipped, [{ key: "C", reason: "severity" }, { key: "B", reason: "severity" }]);
  });

  it("skips issues with secondary locations in another file", () => {
    const multi = sonarIssue({ key: "M", flowComponents: ["proj:frontend/src/app.ts", "proj:frontend/src/other.ts"] });
    assert.equal(affectsOneFile(multi), false);
    assert.deepEqual(run([multi]).skipped, [{ key: "M", reason: "not_single_file" }]);
  });

  it("keeps issues whose secondary locations stay in the same file", () => {
    assert.equal(affectsOneFile(sonarIssue({ flowComponents: ["proj:frontend/src/app.ts"] })), true);
  });

  it("skips project-level issues with no file", () => {
    const { file: _file, ...noFile } = sonarIssue({ key: "P", component: "proj" });
    assert.deepEqual(run([noFile]).skipped, [{ key: "P", reason: "not_single_file" }]);
  });

  it("skips issue keys that were already processed", () => {
    assert.deepEqual(run([sonarIssue({ key: "DONE" })], ["DONE"]).skipped, [{ key: "DONE", reason: "already_processed" }]);
  });

  it("stops at tonight's limit", () => {
    const issues = [1, 2, 3].map((n) => sonarIssue({ key: `K${n}` }));
    const result = run(issues, [], 2);
    assert.deepEqual(result.queued.map((issue) => issue.key), ["K1", "K2"]);
    assert.deepEqual(result.skipped, [{ key: "K3", reason: "nightly_limit" }]);
  });

  it("queues nothing when the limit is used up or negative", () => {
    assert.equal(run([sonarIssue()], [], 0).queued.length, 0);
    assert.equal(run([sonarIssue()], [], -3).queued.length, 0);
  });

  it("sends risky rules to a human, outside the nightly limit", () => {
    const riskyReason = (rule: string) => (rule.startsWith("pythonsecurity:") ? "security-sensitive, needs review" : undefined);
    const issues = [sonarIssue({ key: "S", rule: "pythonsecurity:S2076" }), sonarIssue({ key: "K" })];
    const result = triage({ issues, processedKeys: new Set(), remainingTonight: 1, riskyReason });
    assert.deepEqual(result.needsHuman.map((entry) => [entry.issue.key, entry.reason]), [["S", "security-sensitive, needs review"]]);
    assert.deepEqual(result.queued.map((issue) => issue.key), ["K"]);
    assert.deepEqual(triage({ issues, processedKeys: new Set(["S"]), remainingTonight: 1, riskyReason }).needsHuman, [], "a processed key is not sent twice");
  });

  it("ignores a key listed twice", () => {
    assert.equal(run([sonarIssue(), sonarIssue()]).queued.length, 1);
  });
});
