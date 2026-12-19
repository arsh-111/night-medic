import { isVerified } from "../agents/gatekeeper.ts";
import type { LogEvent } from "../log.ts";
import type { IssueRecord } from "../state/ledger.ts";
import type { Stage } from "../state/stages.ts";

export interface ReportInput {
  readonly nightId: string;
  readonly window: { readonly start: Date; readonly end: Date };
  readonly records: readonly IssueRecord[];
  readonly events: readonly LogEvent[];
  readonly generatedAt: Date;
  readonly dryRun?: boolean;
}

/** A process that stopped without shutting down, and what the next one picked up. */
export interface Crash {
  readonly stoppedAt: string;
  readonly restartedAt: string;
  readonly resumes: readonly LogEvent[];
}

export interface NightSummary {
  readonly fixed: number;
  readonly prsWaiting: number;
  readonly needsHuman: number;
  readonly crashes: number;
}

const ERROR_EVENTS = new Set(["issue_error", "cycle_error", "report_error", "crash", "notify_error"]);
/** Events written by a separate command or the watchdog, not by the crew process that stopped. */
const OUTSIDE_EVENTS = new Set(["restart", "requeued", "stop"]);

const within = (iso: string, window: ReportInput["window"]): boolean => {
  const at = Date.parse(iso);
  return at >= window.start.getTime() && at < window.end.getTime();
};

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** Local wall-clock time, HH:MM. */
export const clock = (iso: string): string => {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Finds crashes in the log: a `process_start` whose crew predecessor never logged `shutdown`. The resumes are the issue
 * `resume` events the new process logged before the next start.
 */
export function findCrashes(events: readonly LogEvent[]): Crash[] {
  const sorted = [...events].sort((a, b) => a.ts.localeCompare(b.ts));
  const crashes: Crash[] = [];
  sorted.forEach((event, index) => {
    if (event.event !== "process_start") return;
    const before = sorted.slice(0, index).filter((candidate) => !OUTSIDE_EVENTS.has(candidate.event));
    const lifecycle = before.findLast((candidate) => candidate.event === "process_start" || candidate.event === "shutdown");
    if (lifecycle?.event !== "process_start") return;
    const nextStart = sorted.findIndex((candidate, at) => at > index && candidate.event === "process_start");
    const resumes = sorted.slice(index + 1, nextStart === -1 ? undefined : nextStart).filter((candidate) => candidate.event === "resume" && candidate.issueKey);
    crashes.push({ stoppedAt: before.at(-1)?.ts ?? lifecycle.ts, restartedAt: event.ts, resumes });
  });
  return crashes;
}

/** Whether the issue entered `stage` during the night. */
const reachedTonight = (record: IssueRecord, stage: Stage, window: ReportInput["window"]): boolean =>
  record.history.some((entry) => entry.stage === stage && within(entry.at, window));

export function topLine(summary: NightSummary, dryRun = false): string {
  return (
    `Good morning. While you slept: ${summary.fixed} fixed, ${plural(summary.prsWaiting, "PR")} waiting for you, ` +
    `${summary.needsHuman} need a human, ${plural(summary.crashes, "crash", "crashes")} recovered.${dryRun ? " (Dry run: nothing was pushed.)" : ""}`
  );
}

const checkList = (record: IssueRecord): string => (record.checks.length ? record.checks.map((check) => `${check.ok ? "✅" : "❌"} ${check.name}`).join(", ") : "none");
const verifiedLabel = (record: IssueRecord): string => (isVerified(record) ? "verified" : "⚠️ **unverified** (no check applies)");
const issueLabel = (record: IssueRecord): string => `\`${record.rule}\` in \`${record.file}\``;

function section(title: string, lines: readonly string[], empty: string): string[] {
  return [`## ${title}`, ...(lines.length ? lines : [`_${empty}_`]), ""];
}

/** The night's numbers and every list the report shows. Pure. */
export function analyseNight(input: ReportInput) {
  const { window } = input;
  const events = input.events.filter((event) => within(event.ts, window));
  const prs = input.records.filter((record) => record.stage === "pr_opened" && reachedTonight(record, "pr_opened", window));
  const dryRuns = input.records.filter((record) => record.dryRunComplete && within(record.updatedAt, window));
  const needsHuman = input.records.filter((record) => record.stage === "needs_human" && reachedTonight(record, "needs_human", window));
  const failed = input.records.filter((record) => record.stage === "failed" && reachedTonight(record, "failed", window));
  const confirmed = input.records.filter((record) => record.stage === "confirmed" && reachedTonight(record, "confirmed", window));
  const fixedTonight = input.records.filter((record) => reachedTonight(record, "pr_opened", window)).length + dryRuns.length;
  const crashes = findCrashes(events);
  const tirion = events.filter((event) => event.event === "tirion_finish" && event.durationMs !== undefined).map((event) => event.durationMs as number);
  const summary: NightSummary = { fixed: fixedTonight, prsWaiting: prs.length, needsHuman: needsHuman.length, crashes: crashes.length };
  return { events, prs, dryRuns, needsHuman, failed, confirmed, crashes, tirion, summary };
}

type Night = ReturnType<typeof analyseNight>;

/** "What went wrong": never empty when anything failed, needed a human, paused, crashed or went unverified. */
export function whatWentWrong(night: Night): string[] {
  const lines: string[] = [];
  const reasons = new Map<string, number>();
  for (const record of night.needsHuman) reasons.set(record.reason ?? "no reason recorded", (reasons.get(record.reason ?? "no reason recorded") ?? 0) + 1);
  for (const [reason, count] of [...reasons].sort((a, b) => b[1] - a[1])) lines.push(`- ${plural(count, "issue")} needed a human: ${reason}`);
  for (const record of night.failed) lines.push(`- \`${record.key}\` failed: ${record.reason ?? "no reason recorded"}`);
  for (const event of night.events.filter((candidate) => ERROR_EVENTS.has(candidate.event))) {
    lines.push(`- ${clock(event.ts)} ${event.event}${event.issueKey ? ` \`${event.issueKey}\`` : ""}: ${(event.detail ?? event.result ?? "").split("\n")[0]}`);
  }
  for (const event of night.events.filter((candidate) => candidate.event === "cycle_paused")) {
    lines.push(`- ${clock(event.ts)} cycle paused (infrastructure error, no attempts spent): ${event.detail ?? ""}`);
  }
  for (const event of night.events.filter((candidate) => candidate.event === "warning")) lines.push(`- ${clock(event.ts)} warning: ${event.detail ?? event.result ?? ""}`);
  if (night.crashes.length) lines.push(`- The crew stopped unexpectedly ${plural(night.crashes.length, "time")} and resumed each time.`);
  const unverified = [...night.prs, ...night.dryRuns].filter((record) => !isVerified(record));
  if (unverified.length) lines.push(`- ${plural(unverified.length, "fix", "fixes")} could not be verified (no check applies); review them by hand.`);
  return lines;
}

/** Builds runs/morning-report-<night>.md from saved progress and run logs. Pure: no I/O. */
export function buildMorningReport(input: ReportInput): string {
  const night = analyseNight(input);
  const first = night.events[0]?.ts;
  const last = night.events.at(-1)?.ts;
  const limit = night.events.find((event) => event.event === "night_limit");
  const tirionAvg = night.tirion.length ? night.tirion.reduce((sum, ms) => sum + ms, 0) / night.tirion.length : 0;
  const wrong = whatWentWrong(night);
  const prLine = (record: IssueRecord) =>
    `- ${record.prUrl ? `[#${record.prNumber}](${record.prUrl})` : `branch \`${record.branch}\``} ${issueLabel(record)}: checks ${checkList(record)}; ${verifiedLabel(record)}${record.gate === "pending" ? "; draft, waiting for the quality gate" : ""}`;
  const crashLines = night.crashes.map((crash) => {
    const resumed = crash.resumes.map((event) => `resumed issue \`${event.issueKey}\` at step ${event.step ?? "?"}`);
    return `- ${clock(crash.stoppedAt)} stopped, ${clock(crash.restartedAt)} ${resumed.length ? resumed.join("; ") : "restarted (no issue was mid-fix)"}`;
  });
  const lines = [
    `# Night Medic: night of ${input.nightId}${input.dryRun ? " (dry run)" : ""}`,
    "",
    `**${topLine(night.summary, input.dryRun)}**`,
    "",
    ...section("What went wrong", wrong, "Nothing went wrong."),
    ...section(
      input.dryRun ? "Fixes to review (dry run: committed locally, not pushed)" : "PRs to review",
      (input.dryRun ? night.dryRuns : night.prs).map(prLine),
      "none"
    ),
    ...section("Needs a human", night.needsHuman.map((record) => `- \`${record.key}\` ${issueLabel(record)}: ${record.reason ?? "no reason recorded"}`), "none"),
    ...section("Failures", night.failed.map((record) => `- \`${record.key}\` ${issueLabel(record)}: ${record.reason ?? "no reason recorded"}`), "none"),
    ...section("Crashes and resumes", crashLines, "no crashes"),
    ...section("SonarQube confirmations", night.confirmed.map((record) => `- ${record.prUrl ? `[#${record.prNumber}](${record.prUrl}) ` : ""}\`${record.key}\` ${issueLabel(record)}: closed after merge`), "none yet; SonarQube confirms after a PR is merged"),
    "## Time",
    `- Total runtime: ${first && last ? `${formatDuration(Date.parse(last) - Date.parse(first))} (${clock(first)} to ${clock(last)})` : "no activity logged"}`,
    `- Tirion per fix: ${night.tirion.length ? `${plural(night.tirion.length, "run")}, avg ${formatDuration(tirionAvg)}, max ${formatDuration(Math.max(...night.tirion))}` : "no runs"}`,
    ...(limit ? [`- Night limit reached at ${clock(limit.ts)}: ${limit.detail ?? ""}`] : []),
    "",
    `_Generated ${input.generatedAt.toISOString()}._`
  ];
  return `${lines.join("\n").trimEnd()}\n`;
}
