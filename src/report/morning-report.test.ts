import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LogEvent } from "../log.ts";
import type { HistoryEntry, IssueRecord } from "../state/ledger.ts";
import type { Stage } from "../state/stages.ts";
import { nightWindow } from "../time.ts";
import { buildMorningReport, findCrashes, formatDuration } from "./morning-report.ts";

const NIGHT = "2026-12-19";
/** A local time on the night of 2026-12-19: hours before 12 fall on the next morning. */
const at = (hour: number, minute = 0) => new Date(2026, 11, 19 + (hour < 12 ? 1 : 0), hour, minute).toISOString();
const entry = (stage: Stage, when: string): HistoryEntry => ({ at: when, stage, agent: "crew", result: "", attempt: 1 });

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
    history: [entry("queued", at(22))],
    ...overrides
  };
}

const ok = [{ name: "tsc --noEmit -p . (frontend)", ok: true, summary: "exit 0" }];
const RECORDS: IssueRecord[] = [
  record("A", { stage: "pr_opened", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", checks: ok, verified: true, history: [entry("queued", at(22)), entry("fixing", at(22, 1)), entry("pr_opened", at(22, 10))] }),
  record("U", { stage: "pr_opened", prNumber: 8, prUrl: "https://github.com/o/r/pull/8", file: "README.md", verified: false, history: [entry("pr_opened", at(23))] }),
  record("B", { stage: "needs_human", attempt: 3, reason: "checks failed: npm test (frontend) (after 3 attempts)", history: [entry("needs_human", at(1))] }),
  record("R", { stage: "needs_human", rule: "pythonsecurity:S2076", reason: "security-sensitive, needs review", history: [entry("needs_human", at(22, 2))] }),
  record("C", { stage: "failed", reason: "workflow error: boom", history: [entry("failed", at(2))] }),
  record("D", { stage: "confirmed", nightId: "2026-12-18", prNumber: 3, prUrl: "https://github.com/o/r/pull/3", history: [entry("confirmed", at(23))] }),
  record("OLD", { stage: "pr_opened", nightId: "2026-12-01", history: [entry("pr_opened", "2026-12-01T20:00:00.000Z")] })
];

const EVENTS: LogEvent[] = [
  { ts: at(22), agent: "crew", event: "process_start", result: "crew" },
  { ts: at(22, 5), agent: "fixer", event: "tirion_finish", issueKey: "A", durationMs: 60_000 },
  { ts: at(22, 30), agent: "fixer", event: "tirion_finish", issueKey: "U", durationMs: 120_000 },
  { ts: at(3, 12), agent: "crew", event: "cycle_end", result: "fetched 3" },
  { ts: at(3, 13), agent: "crew", event: "process_start", result: "crew" },
  { ts: at(3, 13), agent: "crew", event: "resume", issueKey: "B", stage: "fixing", step: "fix" },
  { ts: at(4), agent: "crew", event: "cycle_paused", result: "paused: infrastructure error", detail: "spawn tirion ENOENT" },
  { ts: at(5), agent: "crew", event: "shutdown", result: "finished" },
  { ts: at(5, 1), agent: "crew", event: "requeued", issueKey: "B" },
  { ts: at(5, 2), agent: "crew", event: "process_start", result: "crew" },
  { ts: at(6), agent: "crew", event: "night_limit", result: "night limit reached", detail: "1 of 1 fixes started tonight; 2 issue(s) wait for the next night" }
];

const report = (records = RECORDS, events = EVENTS, dryRun = false) =>
  buildMorningReport({ nightId: NIGHT, window: nightWindow(NIGHT), generatedAt: new Date(at(7)), records, events, dryRun });

describe("morning report", () => {
  const markdown = report();

  it("opens with the one-line summary", () => {
    assert.match(markdown, /\*\*Good morning\. While you slept: 2 fixed, 2 PRs waiting for you, 2 need a human, 1 crash recovered\.\*\*/);
  });

  it("lists PRs to review with rule, file, checks and verified or unverified", () => {
    assert.match(markdown, /## PRs to review\n- \[#7\]\(https:\/\/github\.com\/o\/r\/pull\/7\) `typescript:S1854` in `src\/A\.ts`: checks ✅ tsc --noEmit -p \. \(frontend\); verified/);
    assert.match(markdown, /- \[#8\].*`README\.md`: checks none; ⚠️ \*\*unverified\*\*/);
    assert.doesNotMatch(markdown, /OLD/);
  });

  it("gives the reason for every issue that needs a human", () => {
    assert.match(markdown, /## Needs a human\n- `B` .*checks failed: npm test/);
    assert.match(markdown, /- `R` `pythonsecurity:S2076`.*security-sensitive, needs review/);
  });

  it("explains what went wrong: needs-human reasons, failures, pauses, crashes and unverified fixes", () => {
    const wrong = markdown.slice(markdown.indexOf("## What went wrong"), markdown.indexOf("## PRs to review"));
    assert.match(wrong, /1 issue needed a human: security-sensitive, needs review/);
    assert.match(wrong, /`C` failed: workflow error: boom/);
    assert.match(wrong, /04:00 cycle paused .*spawn tirion ENOENT/);
    assert.match(wrong, /stopped unexpectedly 1 time/);
    assert.match(wrong, /1 fix could not be verified/);
  });

  it("shows crashes as 'stopped, resumed issue at step', and ignores clean restarts", () => {
    assert.match(markdown, /## Crashes and resumes\n- 03:12 stopped, 03:13 resumed issue `B` at step fix\n\n/);
  });

  it("lists SonarQube confirmations from earlier nights confirmed tonight", () => {
    assert.match(markdown, /## SonarQube confirmations\n- \[#3\].*`D`.*closed after merge/);
  });

  it("reports total runtime, Tirion time per fix and the night limit", () => {
    assert.match(markdown, /Total runtime: 8h 0m \(22:00 to 06:00\)/);
    assert.match(markdown, /Tirion per fix: 2 runs, avg 1m 30s, max 2m/);
    assert.match(markdown, /Night limit reached at 06:00: 1 of 1 fixes started tonight/);
  });

  it("says nothing went wrong only when nothing did", () => {
    const clean = report([RECORDS[0] as IssueRecord], [EVENTS[0] as LogEvent, { ts: at(23), agent: "crew", event: "shutdown" }]);
    assert.match(clean, /## What went wrong\n_Nothing went wrong\._/);
    assert.match(clean, /0 crashes recovered/);
    assert.doesNotMatch(markdown, /Nothing went wrong/);
  });

  it("shows locally committed fixes in a dry run", () => {
    const dry = report([record("X", { stage: "checking", dryRunComplete: true, checks: ok, verified: true, updatedAt: at(23) })], [], true);
    assert.match(dry, /While you slept: 1 fixed.*\(Dry run: nothing was pushed\.\)/);
    assert.match(dry, /## Fixes to review \(dry run: committed locally, not pushed\)\n- branch `night-medic\/X`/);
  });

  it("counts a watchdog restart after a crash, but not a standalone command after a clean shutdown", () => {
    const crashes = findCrashes([
      { ts: at(22), agent: "crew", event: "process_start" },
      { ts: at(22, 30), agent: "fixer", event: "tirion_start", issueKey: "A" },
      { ts: at(22, 31), agent: "watchdog", event: "restart" },
      { ts: at(22, 32), agent: "crew", event: "process_start" },
      { ts: at(23), agent: "crew", event: "shutdown" },
      { ts: at(23, 1), agent: "crew", event: "requeued" },
      { ts: at(23, 2), agent: "crew", event: "process_start" }
    ]);
    assert.equal(crashes.length, 1);
    assert.equal(crashes[0]?.stoppedAt, at(22, 30));
  });

  it("formats durations", () => {
    assert.equal(formatDuration(42_000), "42s");
    assert.equal(formatDuration(45 * 60_000), "45m");
    assert.equal(formatDuration(76_000), "1m 16s");
    assert.equal(formatDuration(125 * 60_000), "2h 5m");
  });
});
