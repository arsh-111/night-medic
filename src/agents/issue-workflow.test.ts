import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { join } from "node:path";
import { CheckpointStore } from "../state/checkpoints.ts";
import { Ledger } from "../state/ledger.ts";
import { FakeAgent, testCrew, type TestCrew } from "../test-support/fakes.ts";
import type { CrewContext } from "./context.ts";
import { IssueWorkflow } from "./issue-workflow.ts";
import { DISCARDED_PARTIAL_EDITS } from "./fixer.ts";
import { UNVERIFIED_RESULT, pullRequestBody } from "./gatekeeper.ts";

const ISSUE = { key: "AX-1", rule: "typescript:S1854", message: "Remove this useless assignment.", severity: "MAJOR", file: "frontend/src/app.ts", line: 12 };

function queue(crew: TestCrew) {
  crew.ctx.ledger.create(ISSUE, "2026-12-19");
}

const until = async (condition: () => boolean, ms = 5_000): Promise<void> => {
  for (const started = Date.now(); !condition(); ) {
    if (Date.now() - started > ms) throw new Error("condition not reached");
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
};

/** Runs attempts until the issue leaves `queued` (the crew does this, with backoff, in production). */
async function processUntilSettled(ctx: CrewContext, key: string) {
  const workflow = new IssueWorkflow(ctx);
  let record = await workflow.process(key);
  for (let i = 0; i < 10 && record.stage === "queued"; i += 1) record = await workflow.process(key);
  return record;
}

/** What a restarted process sees: the same disk and the same outside world (git, GitHub), but fresh in-memory objects. */
function restart(crew: TestCrew): CrewContext {
  return {
    ...crew.ctx,
    ledger: new Ledger(join(crew.dir, "issues")),
    checkpoints: new CheckpointStore(join(crew.dir, "checkpoints")),
    codingAgent: Object.assign(new FakeAgent(crew.git), { runs: crew.agent.runs })
  };
}

describe("issue workflow", () => {
  it("fixes, checks, commits, pushes and opens one labelled PR", async () => {
    const crew = testCrew();
    queue(crew);
    const record = await new IssueWorkflow(crew.ctx).process(ISSUE.key);
    assert.equal(record.stage, "pr_opened");
    assert.equal(record.prNumber, 100);
    assert.deepEqual(crew.github.calls, ["create night-medic/AX-1", "label 100 night-shift"]);
    assert.ok(crew.git.calls.includes("push night-medic/AX-1"));
    assert.deepEqual(record.history.map((entry) => entry.stage), ["queued", "fixing", "fixed", "checking", "pr_opened"]);
    assert.ok(crew.ctx.checkpoints.load(ISSUE.key), "checkpoint saved");
    assert.equal(record.verified, true);
    assert.match(pullRequestBody(record, "proj"), /\| Verified \| yes \|/);
    assert.equal(crew.log.events.some((event) => event.event === "discarded_partial_edits"), false, "nothing to discard on a fresh attempt");
  });

  it("marks a fix with no applicable check as unverified, in the record, the log and the PR body", async () => {
    const crew = testCrew();
    queue(crew);
    crew.checks.results = [];
    const record = await new IssueWorkflow(crew.ctx).process(ISSUE.key);
    assert.equal(record.stage, "pr_opened");
    assert.equal(record.verified, false);
    assert.equal(crew.log.events.find((event) => event.event === "checks_passed")?.result, UNVERIFIED_RESULT);
    const body = pullRequestBody(record, "proj");
    assert.match(body, /\*\*Unverified\.\*\* No type check, lint, test or compile check applies/);
    assert.match(body, /\| Verified \| \*\*no \(unverified\)\*\* \|/);
  });

  it("resumes after a crash during Tirion without redoing the branch step", async () => {
    const crew = testCrew();
    queue(crew);
    crew.agent.hangNext = true;
    void new IssueWorkflow(crew.ctx).process(ISSUE.key); // the "process" dies inside Tirion and is abandoned
    await until(() => crew.agent.runs.length === 1);
    const saved = crew.ctx.checkpoints.load(ISSUE.key);
    assert.deepEqual(saved?.checkpoint.nextNodeIds, ["fix"]);
    assert.equal(crew.ctx.ledger.get(ISSUE.key).stage, "fixing");

    crew.git.calls.length = 0;
    const record = await new IssueWorkflow(restart(crew)).process(ISSUE.key);
    assert.equal(record.stage, "pr_opened");
    assert.equal(crew.git.calls.includes("pullBase"), false, "prepare_branch was not run again");
    assert.ok(crew.git.calls.includes("discard"), "half-done edits were thrown away before Tirion ran again");
    const discarded = crew.log.events.find((event) => event.event === "discarded_partial_edits");
    assert.equal(discarded?.result, DISCARDED_PARTIAL_EDITS);
    assert.match(discarded?.detail ?? "", /half-edited\.ts/);
    assert.equal(crew.log.events.find((event) => event.event === "resume")?.step, "fix");
    assert.equal(crew.agent.runs.length, 2);
    assert.equal(crew.github.calls.filter((call) => call.startsWith("create")).length, 1);
  });

  it("resumes after a crash right after the PR was created without opening a second PR or pushing again", async () => {
    const crew = testCrew();
    queue(crew);
    crew.github.hangOnLabel = true;
    void new IssueWorkflow(crew.ctx).process(ISSUE.key);
    await until(() => crew.github.calls.some((call) => call.startsWith("label")));
    assert.equal(crew.ctx.ledger.get(ISSUE.key).stage, "checking", "the crash came before the stage was saved");

    crew.git.calls.length = 0;
    const record = await new IssueWorkflow(restart(crew)).process(ISSUE.key);
    assert.equal(record.stage, "pr_opened");
    assert.equal(record.prNumber, 100);
    assert.equal(crew.github.calls.filter((call) => call.startsWith("create")).length, 1);
    assert.equal(crew.git.calls.some((call) => call.startsWith("push") || call.startsWith("commit")), false);
    assert.equal(crew.agent.runs.length, 1, "Tirion was not run again");
  });

  it("never repeats a finished issue", async () => {
    const crew = testCrew();
    queue(crew);
    const workflow = new IssueWorkflow(crew.ctx);
    await workflow.process(ISSUE.key);
    await workflow.process(ISSUE.key);
    assert.equal(crew.agent.runs.length, 1);
    assert.equal(crew.github.calls.filter((call) => call.startsWith("create")).length, 1);
  });

  it("discards a change that touches other files and marks needs_human", async () => {
    const crew = testCrew();
    queue(crew);
    crew.agent.touch = (request) => [request.file, "package.json"];
    const record = await new IssueWorkflow(crew.ctx).process(ISSUE.key);
    assert.equal(record.stage, "needs_human");
    assert.match(record.reason ?? "", /package\.json/);
    assert.ok(crew.git.calls.includes("discard"));
    assert.equal(crew.github.calls.length, 0);
  });

  it("retries failed checks twice, then needs a human", async () => {
    const crew = testCrew();
    queue(crew);
    crew.checks.results = [{ name: "npm test (frontend)", ok: false, summary: "exit 1" }];
    const record = await processUntilSettled(crew.ctx, ISSUE.key);
    assert.equal(record.stage, "needs_human");
    assert.equal(record.attempt, 3);
    assert.equal(crew.agent.runs.length, 3);
    assert.match(record.reason ?? "", /after 3 attempts/);
    assert.equal(crew.github.calls.length, 0, "no PR when checks fail");
  });

  it("retries when Tirion times out", async () => {
    const crew = testCrew({ maxAttempts: 2 });
    queue(crew);
    crew.agent.result = "timed_out";
    const record = await processUntilSettled(crew.ctx, ISSUE.key);
    assert.equal(record.stage, "needs_human");
    assert.match(record.reason ?? "", /timed out/);
    assert.equal(crew.agent.runs.length, 2);
  });

  it("stops before push and PR in a dry run", async () => {
    const crew = testCrew({ dryRun: true });
    queue(crew);
    const record = await new IssueWorkflow(crew.ctx).process(ISSUE.key);
    assert.equal(record.dryRunComplete, true);
    assert.ok(crew.git.calls.includes("commit frontend/src/app.ts"));
    assert.equal(crew.git.calls.some((call) => call.startsWith("push")), false);
    assert.equal(crew.github.calls.length, 0);
  });

  it("does not overwrite a branch that already exists on the remote", async () => {
    const crew = testCrew();
    queue(crew);
    crew.git.remote.set("night-medic/AX-1", "sha-other");
    const record = await new IssueWorkflow(crew.ctx).process(ISSUE.key);
    assert.equal(record.stage, "needs_human");
    assert.equal(crew.agent.runs.length, 0);
  });

  it("opens a draft, waits for the quality gate and marks it ready (SONAR_PR_ANALYSIS=true)", async () => {
    const crew = testCrew({ sonarPrAnalysis: true });
    queue(crew);
    crew.sonar.gate = ["PENDING", "PENDING", "OK"];
    const record = await new IssueWorkflow(crew.ctx).process(ISSUE.key);
    assert.equal(record.stage, "pr_opened");
    assert.equal(record.gate, "ok");
    assert.ok(crew.github.calls.includes("ready 100"));
  });

  it("leaves the draft for a human when the quality gate fails", async () => {
    const crew = testCrew({ sonarPrAnalysis: true });
    queue(crew);
    crew.sonar.gate = ["ERROR"];
    const record = await new IssueWorkflow(crew.ctx).process(ISSUE.key);
    assert.equal(record.stage, "needs_human");
    assert.equal(crew.github.calls.includes("ready 100"), false);
  });
});
