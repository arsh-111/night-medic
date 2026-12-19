import type { LogEvent } from "../log.ts";
import type { IssueRecord } from "../state/ledger.ts";

export interface ReportInput {
  readonly nightId: string;
  readonly window: { readonly start: Date; readonly end: Date };
  readonly records: readonly IssueRecord[];
  readonly events: readonly LogEvent[];
  readonly generatedAt: Date;
  readonly dryRun?: boolean;
}

const within = (iso: string, window: ReportInput["window"]): boolean => {
  const time = Date.parse(iso);
  return time >= window.start.getTime() && time < window.end.getTime();
};

const RECOVERY_EVENTS = new Set(["process_start", "crash", "crash_recovery", "resume", "restart", "shutdown"]);

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

const time = (iso: string): string => iso.replace("T", " ").slice(0, 19);
const prLink = (record: IssueRecord): string => (record.prUrl ? `[#${record.prNumber}](${record.prUrl})` : "no PR");
const issueLine = (record: IssueRecord): string => `\`${record.key}\` ${record.rule} in \`${record.file}\``;

function section(title: string, lines: readonly string[], empty: string): string[] {
  return [`## ${title} (${lines.length})`, ...(lines.length ? lines : [`_${empty}_`]), ""];
}

/** Builds runs/morning-report-<night>.md from saved progress and run logs. Pure: no I/O. */
export function buildMorningReport(input: ReportInput): string {
  const touched = input.records.filter((record) => record.nightId === input.nightId || record.history.some((entry) => within(entry.at, input.window)));
  const events = input.events.filter((event) => within(event.ts, input.window));
  const lastStageTonight = (record: IssueRecord) => record.history.filter((entry) => within(entry.at, input.window)).at(-1)?.stage;

  const opened = touched.filter((record) => record.stage === "pr_opened");
  const confirmed = touched.filter((record) => record.stage === "confirmed" && lastStageTonight(record) === "confirmed");
  const needsHuman = touched.filter((record) => record.stage === "needs_human");
  const failed = touched.filter((record) => record.stage === "failed");
  const dryRuns = touched.filter((record) => record.dryRunComplete);
  const inProgress = touched.filter((record) => ["queued", "fixing", "fixed", "checking"].includes(record.stage) && !record.dryRunComplete);
  const retries = touched.reduce((sum, record) => sum + Math.max(0, record.attempt - 1), 0);

  const recovery = events.filter((event) => RECOVERY_EVENTS.has(event.event));
  const paused = events.filter((event) => event.event === "cycle_paused");
  const warnings = events.filter((event) => event.event === "warning");
  const errors = events.filter((event) => /error$/.test(event.event));
  const starts = events.filter((event) => event.event === "process_start");
  const crashes = events.filter((event) => event.event === "crash" || event.event === "crash_recovery");
  const first = events[0]?.ts;
  const last = events.at(-1)?.ts;

  const lines: string[] = [
    `# Night Medic morning report: night of ${input.nightId}${input.dryRun ? " (dry run)" : ""}`,
    "",
    `Generated ${time(input.generatedAt.toISOString())} UTC.`,
    "",
    `- Pull requests opened and waiting for review: **${opened.length}**`,
    `- Confirmed closed by SonarQube: **${confirmed.length}**`,
    `- Needs a human: **${needsHuman.length}**`,
    `- Failed: **${failed.length}**`,
    ...(dryRuns.length ? [`- Dry run, committed locally only: **${dryRuns.length}**`] : []),
    ...(inProgress.length ? [`- Still in progress when this was written: **${inProgress.length}**`] : []),
    ...(paused.length ? [`- Cycles paused by infrastructure errors: **${paused.length}** (no issue attempts were spent on them)`] : []),
    `- Retries used: ${retries}; process starts: ${starts.length}; crash recoveries: ${crashes.length}`,
    `- Total time: ${first && last ? `${formatDuration(Date.parse(last) - Date.parse(first))} (${time(first)} to ${time(last)} UTC)` : "no activity logged"}`,
    ""
  ];
  lines.push(
    ...section("Fixed, pull request opened", opened.map((record) => `- ${prLink(record)} ${issueLine(record)}${record.gate === "pending" ? " (draft, waiting for quality gate)" : record.draft ? " (draft)" : ""}`), "none")
  );
  lines.push(...section("Confirmed closed by SonarQube", confirmed.map((record) => `- ${prLink(record)} ${issueLine(record)}`), "none yet; SonarQube confirms after a PR is merged"));
  lines.push(...section("Needs a human", needsHuman.map((record) => `- ${issueLine(record)} ${record.prUrl ? `${prLink(record)} ` : ""}: ${record.reason ?? "no reason recorded"}`), "none"));
  lines.push(...section("Failures", [...failed.map((record) => `- ${issueLine(record)}: ${record.reason ?? "no reason recorded"}`), ...errors.map((event) => `- ${time(event.ts)} ${event.agent} ${event.event}${event.issueKey ? ` \`${event.issueKey}\`` : ""}: ${event.detail ?? event.result ?? ""}`)], "none"));
  if (paused.length || warnings.length) {
    lines.push(
      ...section(
        "Paused: infrastructure errors",
        [...paused, ...warnings]
          .sort((a, b) => a.ts.localeCompare(b.ts))
          .map((event) => `- ${time(event.ts)} ${event.event === "warning" ? "warning" : (event.result ?? "paused")}${event.issueKey ? ` \`${event.issueKey}\`` : ""}: ${event.detail ?? ""}`),
        "none"
      )
    );
  }
  if (dryRuns.length) lines.push(...section("Dry run", dryRuns.map((record) => `- ${issueLine(record)} on branch \`${record.branch}\``), "none"));
  if (inProgress.length) lines.push(...section("Still in progress", inProgress.map((record) => `- ${issueLine(record)}: ${record.stage} (attempt ${record.attempt})`), "none"));
  lines.push(...section("Crashes and resumes", recovery.map((event) => `- ${time(event.ts)} ${event.event}${event.issueKey ? ` \`${event.issueKey}\`` : ""}${event.result ? `: ${event.result}` : ""}`), "no restarts"));
  return `${lines.join("\n").trimEnd()}\n`;
}
