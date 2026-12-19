import type { GitApi } from "../clients/git.ts";
import type { GitHubApi } from "../clients/github.ts";
import type { SonarApi } from "../clients/sonar.ts";
import type { CodingAgent } from "../clients/tirion.ts";
import type { AgentName, Logger } from "../log.ts";
import type { RiskyRules } from "../rules.ts";
import type { CheckpointStore } from "../state/checkpoints.ts";
import type { CheckResult, IssueRecord, Ledger } from "../state/ledger.ts";
import { retryDelayFor, type CircuitBreaker } from "./breaker.ts";

export interface CrewSettings {
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly sonarProjectKey: string;
  readonly sonarPrAnalysis: boolean;
  readonly maxFixesPerNight: number;
  readonly gateTimeoutMinutes: number;
  /** Do everything except push and open the PR. */
  readonly dryRun: boolean;
  /** First try plus retries: 3 means at most 2 retries. */
  readonly maxAttempts: number;
  readonly gatePollMs: number;
  /** Wait before the 2nd, 3rd... attempt of the same issue. */
  readonly retryDelaysMs: readonly number[];
  /** Rules that go straight to needs_human (config/rules.json). */
  readonly riskyRules: RiskyRules;
}

/** Runs the target repository's own checks for one changed file. */
export interface CheckRunner {
  run(file: string): Promise<CheckResult[]>;
}

/** Everything an agent needs; tests pass fakes for the external parts. */
export interface CrewContext {
  readonly settings: CrewSettings;
  readonly ledger: Ledger;
  readonly checkpoints: CheckpointStore;
  readonly log: Logger;
  readonly git: GitApi;
  readonly github: GitHubApi;
  readonly sonar: SonarApi;
  readonly codingAgent: CodingAgent;
  readonly checks: CheckRunner;
  readonly breaker: CircuitBreaker;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Ends the current attempt. With attempts left the issue goes back to queued with the next attempt number;
 * otherwise it needs a human. Returns the saved record.
 *
 * The circuit breaker sees the failure first: an infrastructure error, or the same error on 3 issues in a row, throws
 * CyclePausedError and nothing is spent. `cause` is the original error, when there is one, for classification.
 */
export function retryOrNeedsHuman(ctx: CrewContext, record: IssueRecord, agent: AgentName, reason: string, durationMs?: number, cause?: unknown): IssueRecord {
  ctx.breaker.check(record.key, cause ?? reason);
  const timing = durationMs === undefined ? {} : { durationMs };
  if (record.attempt < ctx.settings.maxAttempts) {
    const delayMs = retryDelayFor(record.attempt, ctx.settings.retryDelaysMs);
    const retryNotBefore = new Date(ctx.now().getTime() + delayMs).toISOString();
    const next = ctx.ledger.transition(record.key, "queued", {
      agent,
      result: `retry: ${reason}`,
      ...timing,
      patch: { attempt: record.attempt + 1, reason, checks: [], checksPassed: false, retryNotBefore }
    });
    ctx.log.write({ agent, event: "retry", issueKey: record.key, stage: "queued", result: reason, detail: `next attempt not before ${retryNotBefore} (${Math.round(delayMs / 1000)}s)`, ...timing });
    return next;
  }
  return needsHuman(ctx, record, agent, `${reason} (after ${record.attempt} attempts)`, durationMs);
}

export function needsHuman(ctx: CrewContext, record: IssueRecord, agent: AgentName, reason: string, durationMs?: number): IssueRecord {
  const timing = durationMs === undefined ? {} : { durationMs };
  const next = ctx.ledger.transition(record.key, "needs_human", { agent, result: reason, ...timing, patch: { reason } });
  ctx.log.write({ agent, event: "stage", issueKey: record.key, stage: "needs_human", result: reason, ...timing });
  return next;
}
