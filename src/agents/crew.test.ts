import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nightIdFor } from "../time.ts";
import { sonarIssue, testCrew } from "../test-support/fakes.ts";
import { DEFAULT_RETRY_DELAYS_MS, InfrastructureError } from "./breaker.ts";
import { Crew, PAUSED } from "./crew.ts";
import { confirmMergedFixes } from "./scout.ts";

describe("crew cycle", () => {
  it("scouts, triages and works queued issues up to the limit", async () => {
    const crew = testCrew({ maxFixesPerNight: 2 });
    crew.sonar.issues = [
      sonarIssue({ key: "A" }),
      sonarIssue({ key: "B", severity: "CRITICAL" }),
      sonarIssue({ key: "C", file: "frontend/src/c.ts", component: "proj:frontend/src/c.ts" }),
      sonarIssue({ key: "D" })
    ];
    const result = await new Crew(crew.ctx).runCycle();
    assert.equal(result.fetched, 4);
    assert.equal(result.queued, 2);
    assert.deepEqual(crew.ctx.ledger.list().map((record) => [record.key, record.stage]), [["A", "pr_opened"], ["C", "pr_opened"]]);
  });

  it("counts issues already queued tonight against the limit on the next cycle", async () => {
    const crew = testCrew({ maxFixesPerNight: 1 });
    crew.sonar.issues = [sonarIssue({ key: "A" }), sonarIssue({ key: "B" })];
    const team = new Crew(crew.ctx);
    await team.runCycle();
    const second = await team.runCycle();
    assert.equal(second.queued, 0);
    assert.deepEqual(crew.ctx.ledger.list().map((record) => record.key), ["A"]);
    assert.equal(crew.ctx.ledger.list()[0]?.nightId, nightIdFor(new Date()));
  });

  it("once mode works at most one issue", async () => {
    const crew = testCrew();
    crew.sonar.issues = [sonarIssue({ key: "A" }), sonarIssue({ key: "B" })];
    const result = await new Crew(crew.ctx).runCycle(1);
    assert.equal(result.processed, 1);
    assert.equal(crew.ctx.ledger.list().length, 1);
  });

  it("recovers an issue a dead process left mid-stage and logs it", async () => {
    const crew = testCrew();
    crew.ctx.ledger.create({ key: "A", rule: "r", message: "m", severity: "MAJOR", file: "frontend/src/app.ts" }, "n");
    crew.ctx.ledger.transition("A", "fixing", { agent: "fixer", result: "started" });
    const recovered = await new Crew(crew.ctx).recoverUnfinished();
    assert.deepEqual(recovered, { processed: 1 });
    assert.equal(crew.ctx.ledger.get("A").stage, "pr_opened");
    assert.ok(crew.log.events.some((event) => event.event === "crash_recovery" && event.issueKey === "A"));
  });

  it("pauses the cycle when SonarQube cannot be reached, without touching saved progress", async () => {
    const crew = testCrew();
    crew.sonar.searchOpenIssues = async () => {
      throw new Error("SonarQube GET /api/issues/search failed with HTTP 503");
    };
    const result = await new Crew(crew.ctx).runCycle();
    assert.match(result.paused ?? "", /HTTP 503/);
    assert.equal(crew.ctx.ledger.list().length, 0);
    assert.ok(crew.log.events.some((event) => event.event === "cycle_paused" && event.result === PAUSED));
  });

  it("still fails the cycle on an error that is not infrastructure", async () => {
    const crew = testCrew();
    crew.sonar.searchOpenIssues = async () => {
      throw new Error("unexpected answer shape");
    };
    await assert.rejects(new Crew(crew.ctx).runCycle(), /unexpected answer shape/);
  });
});

describe("circuit breaker in the crew", () => {
  const three = () => [sonarIssue({ key: "A" }), sonarIssue({ key: "B" }), sonarIssue({ key: "C" })];

  it("pauses on a session store error without spending attempts or marking needs_human", async () => {
    const crew = testCrew();
    crew.sonar.issues = three();
    crew.agent.throwError = new InfrastructureError("subagent session store: Invalid subagent session record at index 0 in x.json.");
    const result = await new Crew(crew.ctx).runCycle();
    assert.match(result.paused ?? "", /Invalid subagent session record/);
    assert.equal(crew.agent.runs.length, 1, "stopped at the first issue");
    for (const record of crew.ctx.ledger.list()) {
      assert.equal(record.attempt, 1);
      assert.notEqual(record.stage, "needs_human");
    }
    assert.equal(crew.ctx.ledger.get("A").stage, "fixing", "kept its stage, so it resumes next cycle");
    const paused = crew.log.events.find((event) => event.event === "cycle_paused");
    assert.equal(paused?.result, PAUSED);
    assert.equal(paused?.issueKey, "A");
  });

  it("pauses when Tirion cannot run (not signed in) and resumes the same attempt next cycle", async () => {
    const crew = testCrew();
    crew.sonar.issues = [sonarIssue({ key: "A" })];
    crew.agent.infrastructure = "Error: not signed in to any provider";
    const team = new Crew(crew.ctx);
    assert.ok((await team.runCycle()).paused);
    assert.equal(crew.ctx.ledger.get("A").attempt, 1);

    crew.agent.infrastructure = undefined;
    const next = await team.runCycle();
    assert.equal(next.paused, undefined);
    const record = crew.ctx.ledger.get("A");
    assert.equal(record.stage, "pr_opened");
    assert.equal(record.attempt, 1);
  });

  it("pauses when the same fix error hits 3 issues in a row, and gives back the attempts it spent", async () => {
    const crew = testCrew();
    crew.sonar.issues = three();
    crew.agent.result = "failed";
    const result = await new Crew(crew.ctx).runCycle();
    assert.match(result.paused ?? "", /same error on 3 issues in a row/);
    assert.deepEqual(crew.agent.runs, ["A", "B", "C"], "fresh issues are tried before retries");
    for (const record of crew.ctx.ledger.list()) {
      assert.equal(record.attempt, 1, `${record.key} keeps attempt 1`);
      assert.notEqual(record.stage, "needs_human");
    }
    assert.equal(crew.log.events.filter((event) => event.event === "attempt_refunded").length, 2);
  });

  it("does not pause for different errors on different issues", async () => {
    const crew = testCrew();
    crew.sonar.issues = three();
    let n = 0;
    crew.agent.touch = () => (n++ % 2 === 0 ? [] : ["frontend/src/app.ts", "other.ts"]);
    const result = await new Crew(crew.ctx).runCycle();
    assert.equal(result.paused, undefined);
  });
});

describe("retry backoff", () => {
  it("waits 30 s before the 2nd attempt and 2 min before the 3rd", async () => {
    const crew = testCrew({ retryDelaysMs: DEFAULT_RETRY_DELAYS_MS });
    crew.sonar.issues = [sonarIssue({ key: "A" })];
    crew.agent.result = "failed";
    const started = crew.clock.ms;
    await new Crew(crew.ctx).runCycle();
    assert.deepEqual(crew.clock.sleeps, [30_000, 120_000]);
    assert.equal(crew.agent.runs.length, 3);
    assert.equal(crew.ctx.ledger.get("A").stage, "needs_human");
    assert.equal(crew.clock.ms - started, 150_000);
  });

  it("works another issue instead of idling while one waits", async () => {
    const crew = testCrew({ retryDelaysMs: DEFAULT_RETRY_DELAYS_MS });
    crew.sonar.issues = [sonarIssue({ key: "A" }), sonarIssue({ key: "B" })];
    crew.agent.touch = (request) => (request.key === "A" && crew.agent.runs.length === 1 ? [] : [request.file]);
    await new Crew(crew.ctx).runCycle();
    assert.deepEqual(crew.agent.runs, ["A", "B", "A"]);
    assert.equal(crew.ctx.ledger.get("A").stage, "pr_opened");
    assert.equal(crew.ctx.ledger.get("A").attempt, 2);
  });
});

describe("scout: confirm merged fixes", () => {
  it("confirms only when the PR is merged and SonarQube shows the issue closed", async () => {
    const crew = testCrew();
    for (const key of ["MERGED_CLOSED", "MERGED_OPEN", "UNMERGED"]) {
      crew.ctx.ledger.create({ key, rule: "r", message: "m", severity: "MAJOR", file: "a.ts" }, "n");
      const pr = await crew.github.createPullRequest({ title: key, head: `night-medic/${key}`, base: "main", body: "", draft: false });
      for (const stage of ["fixing", "fixed", "checking"] as const) crew.ctx.ledger.transition(key, stage, { agent: "fixer", result: "" });
      crew.ctx.ledger.transition(key, "pr_opened", { agent: "gatekeeper", result: "", patch: { prNumber: pr.number, prUrl: pr.url } });
    }
    Object.assign(crew.github.prs[0]!, { merged: true, state: "closed" });
    Object.assign(crew.github.prs[1]!, { merged: true, state: "closed" });
    crew.sonar.statuses.set("MERGED_CLOSED", "CLOSED");
    crew.sonar.statuses.set("MERGED_OPEN", "OPEN");

    const summary = await confirmMergedFixes(crew.ctx);
    assert.deepEqual(summary.confirmed, ["MERGED_CLOSED"]);
    assert.deepEqual(summary.waiting, ["MERGED_OPEN"]);
    assert.equal(crew.ctx.ledger.get("MERGED_CLOSED").stage, "confirmed");
    assert.equal(crew.ctx.ledger.get("UNMERGED").stage, "pr_opened");
  });
});
