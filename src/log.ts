import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { localDate } from "./time.ts";

export type AgentName = "crew" | "scout" | "triage" | "fixer" | "gatekeeper" | "reporter" | "watchdog";

/** One line of runs/run-<date>.jsonl. */
export interface LogEvent {
  readonly ts: string;
  readonly agent: AgentName;
  readonly event: string;
  readonly result?: string;
  readonly issueKey?: string;
  readonly stage?: string;
  /** Workflow step, on resume events (for example `fix`). */
  readonly step?: string;
  readonly durationMs?: number;
  readonly detail?: string;
}

export type LogInput = Omit<LogEvent, "ts">;

export interface Logger {
  write(event: LogInput): void;
}

/** Appends one JSON line per event to runs/run-<local date>.jsonl, with every secret redacted. */
export class RunLog implements Logger {
  readonly #dir: string;
  readonly #redact: (text: string) => string;
  readonly #now: () => Date;
  readonly #echo: boolean;

  constructor(dir: string, redact: (text: string) => string, options: { now?: () => Date; echo?: boolean } = {}) {
    this.#dir = dir;
    this.#redact = redact;
    this.#now = options.now ?? (() => new Date());
    this.#echo = options.echo ?? true;
    mkdirSync(dir, { recursive: true });
  }

  write(event: LogInput): void {
    const now = this.#now();
    const line = this.#redact(JSON.stringify({ ts: now.toISOString(), ...event }));
    appendFileSync(join(this.#dir, `run-${localDate(now)}.jsonl`), `${line}\n`, "utf8");
    if (this.#echo) {
      const parts = [event.agent, event.event, event.issueKey, event.stage, event.result, event.detail].filter(Boolean);
      console.log(this.#redact(`${now.toISOString()} ${parts.join(" | ")}`));
    }
  }
}

/** Reads every event from the run logs in `dir`; a torn last line (the process died mid-write) is skipped. */
export function readRunLogs(dir: string): LogEvent[] {
  if (!existsSync(dir)) return [];
  const events: LogEvent[] = [];
  for (const name of readdirSync(dir).filter((file) => /^run-\d{4}-\d{2}-\d{2}\.jsonl$/.test(file)).sort()) {
    for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as LogEvent);
      } catch {
        // A partial line from a crash mid-write; ignore it.
      }
    }
  }
  return events;
}
