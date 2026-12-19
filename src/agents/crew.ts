import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type JsonObject
} from "@future-agi/omega-core";
import type { SonarIssue } from "../clients/sonar.ts";
import { isUnfinished, type IssueRecord } from "../state/ledger.ts";
import type { CycleSchedule } from "../state/schedule.ts";
import { nightIdFor } from "../time.ts";
import { CyclePausedError, classifyFailure } from "./breaker.ts";
import { errorMessage, type CrewContext } from "./context.ts";
import { IssueWorkflow } from "./issue-workflow.ts";
import { confirmMergedFixes, scoutOpenIssues } from "./scout.ts";
import { triage } from "./triage.ts";

export const PAUSED = "paused: infrastructure error";

export interface WorkResult {
  readonly processed: number;
  /** Set when the circuit breaker stopped the work; the reason. */
  readonly paused?: string;
}

export interface CycleResult extends WorkResult {
  readonly fetched: number;
  readonly queued: number;
}

/** How many fixes tonight's limit still allows: every issue queued this night counts, whatever became of it. */
export function remainingTonight(ctx: CrewContext, nightId: string): number {
  return ctx.settings.maxFixesPerNight - ctx.ledger.list().filter((record) => record.nightId === nightId).length;
}

/**
 * The crew. Each cycle is an Omega workflow of three tool steps (Scout re-checks merged PRs, Scout fetches open issues, Triage
 * queues), then every unfinished issue is handed to its own checkpointed IssueWorkflow, one at a time (one working tree).
 */
export class Crew {
  readonly #ctx: CrewContext;
  readonly #issues: IssueWorkflow;
  readonly #cycle: AgentWorkflow;
  readonly #runner: AgentWorkflowRunner;
  #cycleLimit = Number.POSITIVE_INFINITY;
  #signal: AbortSignal | undefined;

  constructor(ctx: CrewContext) {
    this.#ctx = ctx;
    this.#issues = new IssueWorkflow(ctx);
    const tools = new ToolRegistry();
    tools.register(
      tool({
        name: "confirm_merged",
        description: "Scout: re-check merged pull requests against SonarQube.",
        execute: async () => {
          const summary = await confirmMergedFixes(ctx);
          return { confirmed: summary.confirmed, waiting: summary.waiting, closedUnmerged: summary.closedUnmerged };
        }
      })
    );
    tools.register(
      tool({
        name: "scout",
        description: "Scout: fetch open SonarQube issues.",
        execute: async () => ({ issues: JSON.parse(JSON.stringify(await scoutOpenIssues(ctx))) as JsonObject[] })
      })
    );
    tools.register(
      tool({
        name: "triage",
        description: "Triage: keep fixable single-file issues not seen before, up to tonight's limit, and queue them.",
        inputSchema: { issues: [{ type: "object" }] },
        execute: async ({ issues }: { issues: JsonObject[] }) => ({ queued: this.#triage(issues as unknown as SonarIssue[]) })
      })
    );
    // Re-running a cycle is harmless (fetching and triage have no outside effects), so the cycle keeps no checkpoints on disk.
    this.#runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), journal: false });
    this.#cycle = defineWorkflow({
      id: "night-medic-cycle",
      name: "Night Medic: scout and triage",
      steps: [
        inputStep(),
        toolStep("confirm_merged", "confirm_merged"),
        toolStep("scout", "scout"),
        toolStep("triage", "triage", { arguments: { issues: "{{nodes.scout.content.issues}}" } }),
        outputStep("final", { inputFrom: "nodes.triage.content" })
      ]
    }).workflow;
  }

  #triage(issues: readonly SonarIssue[]): string[] {
    const nightId = nightIdFor(this.#ctx.now());
    const processedKeys = new Set(this.#ctx.ledger.list().map((record) => record.key));
    const remaining = Math.min(remainingTonight(this.#ctx, nightId), this.#cycleLimit);
    const result = triage({ issues, processedKeys, remainingTonight: remaining });
    for (const issue of result.queued) {
      this.#ctx.ledger.create({ key: issue.key, rule: issue.rule, message: issue.message, severity: issue.severity, file: issue.file ?? "", ...(issue.line !== undefined ? { line: issue.line } : {}) }, nightId);
      this.#ctx.log.write({ agent: "triage", event: "stage", issueKey: issue.key, stage: "queued", result: `${issue.severity} ${issue.rule}` });
    }
    const counts = result.skipped.reduce<Record<string, number>>((acc, skip) => ({ ...acc, [skip.reason]: (acc[skip.reason] ?? 0) + 1 }), {});
    this.#ctx.log.write({ agent: "triage", event: "triage", result: `queued ${result.queued.length}; skipped ${JSON.stringify(counts)}` });
    return result.queued.map((issue) => issue.key);
  }

  /** Issues with work left (from a crash, or queued but not started), oldest first. */
  unfinished(): string[] {
    return this.#ctx.ledger.list().filter(isUnfinished).map((record) => record.key);
  }

  /** Startup: logs each issue a dead process left mid-stage and works it to the end before anything new. */
  async recoverUnfinished(limit = Number.POSITIVE_INFINITY): Promise<WorkResult> {
    const keys = this.unfinished().slice(0, limit);
    for (const key of keys) {
      const record = this.#ctx.ledger.get(key);
      this.#ctx.log.write({ agent: "crew", event: "crash_recovery", issueKey: key, stage: record.stage, result: `attempt ${record.attempt} was interrupted` });
    }
    if (keys.length === 0) return { processed: 0 };
    this.#ctx.breaker.reset();
    return this.#work(keys);
  }

  /** Logs a paused cycle and gives back the attempts a same-error streak spent. */
  #pause(error: CyclePausedError): string {
    for (const key of error.refundKeys) {
      const before = this.#ctx.ledger.find(key);
      const after = this.#ctx.ledger.refundAttempt(key, "crew", PAUSED);
      if (before && after.attempt !== before.attempt) this.#ctx.log.write({ agent: "crew", event: "attempt_refunded", issueKey: key, stage: after.stage, result: `attempt ${after.attempt}` });
    }
    const stage = error.issueKey ? this.#ctx.ledger.find(error.issueKey)?.stage : undefined;
    const issue = error.issueKey ? { issueKey: error.issueKey, ...(stage ? { stage } : {}) } : {};
    this.#ctx.log.write({ agent: "crew", event: "cycle_paused", ...issue, result: PAUSED, detail: error.reason });
    return error.reason;
  }

  /**
   * Works the given issues one attempt at a time. Fresh issues go before retries, and a retry waits for its backoff
   * (`retryNotBefore`). Stops early, without spending attempts, when the circuit breaker pauses the cycle.
   */
  async #work(keys: readonly string[]): Promise<WorkResult> {
    await this.#ctx.codingAgent.prepare();
    const pending = new Set(keys);
    const runs = new Map<string, number>();
    const maxRuns = this.#ctx.settings.maxAttempts + 2;
    while (pending.size > 0 && !this.#signal?.aborted) {
      const records = [...pending].map((key) => this.#ctx.ledger.get(key)).filter((record) => isUnfinished(record) || !pending.delete(record.key));
      if (records.length === 0) break;
      const now = this.#ctx.now().getTime();
      const notBefore = (record: IssueRecord) => (record.retryNotBefore ? Date.parse(record.retryNotBefore) : 0);
      const next = records.filter((record) => notBefore(record) <= now).sort((a, b) => a.attempt - b.attempt || a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) {
        const waitMs = Math.max(0, Math.min(...records.map(notBefore)) - now);
        this.#ctx.log.write({ agent: "crew", event: "backoff_wait", result: `${Math.round(waitMs / 1000)}s before the next retry` });
        await this.#ctx.sleep(waitMs);
        continue;
      }
      runs.set(next.key, (runs.get(next.key) ?? 0) + 1);
      try {
        const after = await this.#issues.process(next.key);
        if (after.stage === "pr_opened" || after.dryRunComplete) this.#ctx.breaker.reset();
      } catch (error) {
        if (error instanceof CyclePausedError) return { processed: runs.size, paused: this.#pause(error) };
        this.#ctx.log.write({ agent: "crew", event: "issue_error", issueKey: next.key, result: "error", detail: errorMessage(error) });
        pending.delete(next.key);
      } finally {
        await this.#ctx.git.checkoutBase().catch(() => undefined);
      }
      if ((runs.get(next.key) ?? 0) >= maxRuns) pending.delete(next.key);
    }
    return { processed: runs.size };
  }

  /** One cycle: confirm merged fixes, fetch, triage, then work the queue (at most `maxIssues`). */
  async runCycle(maxIssues = Number.POSITIVE_INFINITY): Promise<CycleResult> {
    const started = Date.now();
    this.#cycleLimit = maxIssues;
    this.#ctx.breaker.reset();
    const output = await this.#runner.run(this.#cycle, { input: { at: this.#ctx.now().toISOString() } });
    if (output.status !== "succeeded") {
      const step = output.steps.findLast((candidate) => candidate.status === "failed");
      const message = `cycle step ${step?.nodeId ?? "?"} failed: ${step?.error ?? output.statusReason ?? "unknown"}`;
      if (classifyFailure(message) !== "infrastructure") throw new Error(message);
      const paused = this.#pause(new CyclePausedError(message, ""));
      return { fetched: 0, queued: 0, processed: 0, paused };
    }
    const scout = output.steps.find((step) => step.nodeId === "scout")?.output as { content?: { issues?: unknown[] } } | undefined;
    const queued = (output.output as { queued?: string[] } | undefined)?.queued ?? [];
    const work = await this.#work(this.unfinished().slice(0, maxIssues));
    const result: CycleResult = { fetched: scout?.content?.issues?.length ?? 0, queued: queued.length, ...work };
    this.#ctx.log.write({
      agent: "crew",
      event: "cycle_end",
      result: `fetched ${result.fetched}, queued ${result.queued}, processed ${result.processed}${result.paused ? `; ${PAUSED}` : ""}`,
      durationMs: Date.now() - started
    });
    return result;
  }

  /** `npm run start`: run due cycles until `signal` aborts. A cycle a crash interrupted is run again first; a paused one waits for the next. */
  async runForever(schedule: CycleSchedule, signal: AbortSignal, afterCycle: () => void, tickMs = 30_000): Promise<void> {
    this.#signal = signal;
    while (!signal.aborted) {
      const due = await schedule.due(this.#ctx.now());
      if (due) {
        this.#ctx.log.write({ agent: "crew", event: due.resumed ? "resume" : "cycle_start", result: due.epochId });
        try {
          const result = await this.runCycle();
          if (result.paused) this.#ctx.log.write({ agent: "crew", event: "cycle_retry_scheduled", result: "the paused cycle runs again at the next scheduled time" });
        } catch (error) {
          this.#ctx.log.write({ agent: "crew", event: "cycle_error", result: "error", detail: errorMessage(error) });
        }
        schedule.complete(due);
        afterCycle();
      }
      await this.#ctx.sleep(signal.aborted ? 0 : tickMs);
    }
  }
}
