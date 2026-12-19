import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "../clients/http.ts";
import { readRunLogs, type Logger } from "../log.ts";
import { analyseNight, buildMorningReport, topLine, type ReportInput } from "../report/morning-report.ts";
import { discordMessage, postToDiscord, reportLink } from "../report/notify.ts";
import type { Ledger } from "../state/ledger.ts";
import { nightIdFor, nightWindow } from "../time.ts";

export interface ReporterOptions {
  readonly ledger: Ledger;
  readonly runsDir: string;
  readonly log?: Logger;
  readonly now?: () => Date;
  readonly dryRun?: boolean;
}

export interface WrittenReport {
  readonly path: string;
  readonly topLine: string;
}

/** Reporter: writes runs/morning-report-<night>.md from saved progress. */
export function writeMorningReport(options: ReporterOptions, nightId?: string): WrittenReport {
  const now = options.now?.() ?? new Date();
  const night = nightId ?? nightIdFor(now);
  const input: ReportInput = {
    nightId: night,
    window: nightWindow(night),
    records: options.ledger.list(),
    events: readRunLogs(options.runsDir),
    generatedAt: now,
    ...(options.dryRun ? { dryRun: true } : {})
  };
  mkdirSync(options.runsDir, { recursive: true });
  const path = join(options.runsDir, `morning-report-${night}${options.dryRun ? "-dry-run" : ""}.md`);
  writeFileSync(path, buildMorningReport(input), "utf8");
  options.log?.write({ agent: "reporter", event: "report_written", result: path });
  return { path, topLine: topLine(analyseNight(input).summary, options.dryRun) };
}

export interface NotifyOptions {
  readonly webhookUrl?: string;
  readonly reportUrlBase?: string;
  readonly log?: Logger;
  readonly fetchImpl?: FetchLike;
}

/** Posts the report's top line and a link to Discord when DISCORD_WEBHOOK_URL is set. Never throws. Returns whether it posted. */
export async function notifyMorningReport(report: WrittenReport, options: NotifyOptions): Promise<boolean> {
  if (!options.webhookUrl) return false;
  try {
    await postToDiscord(options.webhookUrl, discordMessage(report.topLine, reportLink(report.path, options.reportUrlBase)), options.fetchImpl);
    options.log?.write({ agent: "reporter", event: "report_posted", result: "discord" });
    return true;
  } catch (error) {
    options.log?.write({ agent: "reporter", event: "notify_error", result: "error", detail: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
