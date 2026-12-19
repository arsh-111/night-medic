import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nightIdFor } from "../time.ts";
import { sonarIssue, testCrew } from "../test-support/fakes.ts";
import { Crew } from "./crew.ts";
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
    assert.equal(recovered, 1);
    assert.equal(crew.ctx.ledger.get("A").stage, "pr_opened");
    assert.ok(crew.log.events.some((event) => event.event === "crash_recovery" && event.issueKey === "A"));
  });

  it("fails the cycle when SonarQube cannot be reached, without touching saved progress", async () => {
    const crew = testCrew();
    crew.sonar.searchOpenIssues = async () => {
      throw new Error("SonarQube GET /api/issues/search failed with HTTP 503");
    };
    await assert.rejects(new Crew(crew.ctx).runCycle(), /HTTP 503/);
    assert.equal(crew.ctx.ledger.list().length, 0);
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
