import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LogEvent } from "../log.ts";
import type { IssueRecord } from "../state/ledger.ts";
import { nightWindow } from "../time.ts";
import { buildMorningReport, formatDuration } from "./morning-report.ts";

const NIGHT = "2026-12-19";
const at = (hour: number, minute = 0) => new Date(2026, 11, 19 + (hour < 12 ? 1 : 0), hour, minute).toISOString();

function record(key: string, overrides: Partial<IssueRecord>): IssueRecord {
  return {
    key,
    rule: "typescript:S1854",
    message: "m",
    severity: "MAJOR",
    file: `src/${key}.ts`,
    nightId: NIGHT,
    stage: "queued",
    attempt: 1,
    branch: `night-medic/${key}`,
    checks: [],
    createdAt: at(22),
    updatedAt: at(23),
    history: [{ at: at(22), stage: "queued", agent: "triage", result: "queued", attempt: 1 }],
    ...overrides
  };
}

const events: LogEvent[] = [
  { ts: at(22), agent: "crew", event: "process_start", result: "crew" },
  { ts: at(1, 30), agent: "crew", event: "crash_recovery", issueKey: "B", stage: "fixing", result: "attempt 1 was interrupted" },
  { ts: at(1, 31), agent: "crew", event: "resume", issueKey: "B", result: "from checkpoint after_superstep" },
  { ts: at(4), agent: "crew", event: "cycle_error", result: "error", detail: "SonarQube HTTP 503" },
  { ts: at(5), agent: "crew", event: "shutdown", result: "SIGINT" }
];

describe("morning report", () => {
  const markdown = buildMorningReport({
    nightId: NIGHT,
    window: nightWindow(NIGHT),
    generatedAt: new Date(at(6)),
    events,
    records: [
      record("A", { stage: "pr_opened", prNumber: 7, prUrl: "https://github.com/o/r/pull/7" }),
      record("B", { stage: "needs_human", attempt: 3, reason: "checks failed: npm test (frontend) (after 3 attempts)" }),
      record("C", { stage: "failed", reason: "workflow error: boom" }),
      record("D", { stage: "confirmed", nightId: "2026-12-18", prNumber: 3, prUrl: "https://github.com/o/r/pull/3", history: [{ at: at(23), stage: "confirmed", agent: "scout", result: "CLOSED", attempt: 1 }] }),
      record("OLD", { stage: "pr_opened", nightId: "2026-12-01", createdAt: "2026-12-01T20:00:00.000Z", history: [{ at: "2026-12-01T20:00:00.000Z", stage: "queued", agent: "triage", result: "", attempt: 1 }] })
    ]
  });

  it("lists opened PRs with links", () => {
    assert.match(markdown, /## Fixed, pull request opened \(1\)\n- \[#7\]\(https:\/\/github\.com\/o\/r\/pull\/7\) `A`/);
  });

  it("lists confirmed issues from earlier nights confirmed tonight", () => {
    assert.match(markdown, /## Confirmed closed by SonarQube \(1\)\n- \[#3\]/);
  });

  it("gives the reason for every issue that needs a human", () => {
    assert.match(markdown, /## Needs a human \(1\)\n- `B`.*checks failed: npm test/);
  });

  it("reports failures, including cycle errors from the log", () => {
    assert.match(markdown, /## Failures \(2\)/);
    assert.match(markdown, /workflow error: boom/);
    assert.match(markdown, /SonarQube HTTP 503/);
  });

  it("lists crashes and resumes with timestamps, and the total time", () => {
    assert.match(markdown, /crash_recovery `B`: attempt 1 was interrupted/);
    assert.match(markdown, /resume `B`/);
    assert.match(markdown, /Total time: 7h 0m/);
    assert.match(markdown, /Retries used: 2; process starts: 1; crash recoveries: 1/);
  });

  it("leaves out issues from other nights that saw no activity", () => {
    assert.doesNotMatch(markdown, /OLD/);
  });

  it("says so when there was no activity", () => {
    const empty = buildMorningReport({ nightId: NIGHT, window: nightWindow(NIGHT), generatedAt: new Date(at(6)), events: [], records: [] });
    assert.match(empty, /no activity logged/);
    assert.match(empty, /## Needs a human \(0\)\n_none_/);
  });

  it("lists paused cycles and session store warnings, and says no attempts were spent", () => {
    const paused = buildMorningReport({
      nightId: NIGHT,
      window: nightWindow(NIGHT),
      generatedAt: new Date(at(6)),
      records: [],
      events: [
        { ts: at(23), agent: "crew", event: "warning", result: "session store", detail: "backed up to x.bak-1 and starting fresh" },
        { ts: at(23, 5), agent: "crew", event: "cycle_paused", issueKey: "A", result: "paused: infrastructure error", detail: "spawn tirion ENOENT" }
      ]
    });
    assert.match(paused, /Cycles paused by infrastructure errors: \*\*1\*\* \(no issue attempts were spent on them\)/);
    assert.match(paused, /## Paused: infrastructure errors \(2\)/);
    assert.match(paused, /warning: backed up to x\.bak-1/);
    assert.match(paused, /paused: infrastructure error `A`: spawn tirion ENOENT/);
    assert.doesNotMatch(markdown, /Paused: infrastructure errors/);
  });

  it("formats durations", () => {
    assert.equal(formatDuration(45 * 60_000), "45m");
    assert.equal(formatDuration(125 * 60_000), "2h 5m");
  });
});
