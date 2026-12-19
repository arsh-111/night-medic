import type { IssueRecord } from "../state/ledger.ts";
import { InfrastructureError } from "./breaker.ts";
import { retryOrNeedsHuman, needsHuman, type CrewContext } from "./context.ts";

export interface StepOutcome {
  readonly key: string;
  readonly stage: string;
  readonly skipped?: boolean;
}

const outcome = (record: IssueRecord, skipped = false): StepOutcome => ({ key: record.key, stage: record.stage, ...(skipped ? { skipped } : {}) });

/** A step runs only for the attempt it was started for, and only from the stages it handles. */
export function shouldRun(record: IssueRecord, attempt: number, stages: readonly string[]): boolean {
  return record.attempt === attempt && stages.includes(record.stage);
}

/** Stops a Tirion a crash left running, then puts the work branch back to a clean state. */
async function recoverWorkTree(ctx: CrewContext, record: IssueRecord): Promise<void> {
  const stopped = await ctx.codingAgent.stopOrphans(record.key);
  if (stopped > 0) ctx.log.write({ agent: "fixer", event: "orphan_stopped", issueKey: record.key, stage: record.stage, result: `${stopped} process(es)` });
}

/**
 * Fixer, step 1: checkout BASE_BRANCH, pull, and (re)create night-medic/<key> from it. Safe to repeat: a local branch from an
 * earlier attempt is reset to the base tip; a branch already on the remote is never overwritten.
 */
export async function prepareBranch(ctx: CrewContext, key: string, attempt: number): Promise<StepOutcome> {
  let record = ctx.ledger.get(key);
  if (!shouldRun(record, attempt, ["queued", "fixing"])) return outcome(record, true);
  const started = Date.now();
  if (record.stage === "queued") {
    record = ctx.ledger.transition(key, "fixing", { agent: "fixer", result: `attempt ${attempt} started` });
    ctx.log.write({ agent: "fixer", event: "stage", issueKey: key, stage: "fixing", result: `attempt ${attempt}` });
  }
  await recoverWorkTree(ctx, record);
  await ctx.git.checkoutBase();
  await ctx.git.pullBase();
  const remote = await ctx.git.remoteBranchSha(record.branch);
  if (remote !== undefined) {
    const pr = await ctx.github.findPullRequestForBranch(record.branch);
    const where = pr ? `PR #${pr.number} (${pr.url})` : "the remote";
    record = needsHuman(ctx, record, "fixer", `branch ${record.branch} already exists on ${where}; not overwriting it`, Date.now() - started);
    return outcome(record);
  }
  const existed = await ctx.git.localBranchExists(record.branch);
  await ctx.git.createBranchFromBase(record.branch);
  ctx.log.write({ agent: "fixer", event: "prepare_branch", issueKey: key, stage: "fixing", result: existed ? "local branch reset to base" : "branch created", durationMs: Date.now() - started });
  return outcome(record);
}

export const DISCARDED_PARTIAL_EDITS = "discarded partial edits from interrupted attempt";

/**
 * Before Tirion runs again on the issue's own branch, throws away what an interrupted attempt left uncommitted (tracked and
 * untracked, inside the target repo only), and logs it when there was anything.
 */
async function discardPartialEdits(ctx: CrewContext, record: IssueRecord): Promise<void> {
  if ((await ctx.git.currentBranch()) !== record.branch) await ctx.git.checkout(record.branch);
  const leftover = await ctx.git.changedFiles();
  if (leftover.length === 0) return;
  await ctx.git.discardChanges();
  ctx.log.write({ agent: "fixer", event: "discarded_partial_edits", issueKey: record.key, stage: record.stage, result: DISCARDED_PARTIAL_EDITS, detail: leftover.slice(0, 10).join(", ") });
}

/** Fixer, step 2: run Tirion headless on the issue (10 minute limit). A rerun after a crash starts from a clean branch. */
export async function runFix(ctx: CrewContext, key: string, attempt: number): Promise<StepOutcome> {
  let record = ctx.ledger.get(key);
  if (!shouldRun(record, attempt, ["fixing"])) return outcome(record, true);
  await recoverWorkTree(ctx, record);
  await discardPartialEdits(ctx, record);
  ctx.log.write({ agent: "fixer", event: "tirion_start", issueKey: key, stage: "fixing", result: `attempt ${attempt}` });
  const result = await ctx.codingAgent.fix({ key, rule: record.rule, message: record.message, file: record.file, ...(record.line !== undefined ? { line: record.line } : {}) });
  ctx.log.write({ agent: "fixer", event: "tirion_finish", issueKey: key, stage: "fixing", result: `${result.status} (exit ${result.exitCode})`, durationMs: result.durationMs });
  if (result.infrastructure !== undefined) throw new InfrastructureError(`Tirion could not run: ${result.infrastructure}`);
  if (result.status !== "succeeded") {
    const reason = result.status === "timed_out" ? "Tirion timed out after 10 minutes" : `Tirion ${result.status} (exit ${result.exitCode})`;
    record = retryOrNeedsHuman(ctx, record, "fixer", reason, result.durationMs);
    return outcome(record);
  }
  record = ctx.ledger.transition(key, "fixed", { agent: "fixer", result: "Tirion finished", durationMs: result.durationMs });
  ctx.log.write({ agent: "fixer", event: "stage", issueKey: key, stage: "fixed", result: "ok", durationMs: result.durationMs });
  return outcome(record);
}
