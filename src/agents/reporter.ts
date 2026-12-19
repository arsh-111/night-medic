import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRunLogs, type Logger } from "../log.ts";
import { buildMorningReport } from "../report/morning-report.ts";
import type { Ledger } from "../state/ledger.ts";
import { nightIdFor, nightWindow } from "../time.ts";

export interface ReporterOptions {
  readonly ledger: Ledger;
  readonly runsDir: string;
  readonly log?: Logger;
  readonly now?: () => Date;
  readonly dryRun?: boolean;
}

/** Reporter: writes runs/morning-report-<night>.md from saved progress. Returns the file path. */
export function writeMorningReport(options: ReporterOptions, nightId?: string): string {
  const now = options.now?.() ?? new Date();
  const night = nightId ?? nightIdFor(now);
  const markdown = buildMorningReport({
    nightId: night,
    window: nightWindow(night),
    records: options.ledger.list(),
    events: readRunLogs(options.runsDir),
    generatedAt: now,
    ...(options.dryRun ? { dryRun: true } : {})
  });
  mkdirSync(options.runsDir, { recursive: true });
  const path = join(options.runsDir, `morning-report-${night}${options.dryRun ? "-dry-run" : ""}.md`);
  writeFileSync(path, markdown, "utf8");
  options.log?.write({ agent: "reporter", event: "report_written", result: path });
  return path;
}
