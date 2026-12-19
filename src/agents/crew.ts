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
import { isUnfinished } from "../state/ledger.ts";
import type { CycleSchedule } from "../state/schedule.ts";
import { nightIdFor } from "../time.ts";
import { errorMessage, type CrewContext } from "./context.ts";
import { IssueWorkflow } from "./issue-workflow.ts";
import { confirmMergedFixes, scoutOpenIssues } from "./scout.ts";
import { triage } from "./triage.ts";

export interface CycleResult {
  readonly fetched: number;
  readonly queued: number;
  readonly processed: number;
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
  async recoverUnfinished(limit = Number.POSITIVE_INFINITY): Promise<number> {
    const keys = this.unfinished().slice(0, limit);
    for (const key of keys) {
      const record = this.#ctx.ledger.get(key);
      this.#ctx.log.write({ agent: "crew", event: "crash_recovery", issueKey: key, stage: record.stage, result: `attempt ${record.attempt} was interrupted` });
      await this.#processSafely(key);
    }
    return keys.length;
  }

  async #processSafely(key: string): Promise<void> {
    try {
      await this.#issues.process(key);
    } catch (error) {
      this.#ctx.log.write({ agent: "crew", event: "issue_error", issueKey: key, result: "error", detail: errorMessage(error) });
    } finally {
      await this.#ctx.git.checkoutBase().catch(() => undefined);
    }
  }

  /** One cycle: confirm merged fixes, fetch, triage, then work the queue (at most `maxIssues`). */
  async runCycle(maxIssues = Number.POSITIVE_INFINITY): Promise<CycleResult> {
    const started = Date.now();
    this.#cycleLimit = maxIssues;
    const output = await this.#runner.run(this.#cycle, { input: { at: this.#ctx.now().toISOString() } });
    if (output.status !== "succeeded") {
      const step = output.steps.findLast((candidate) => candidate.status === "failed");
      throw new Error(`cycle step ${step?.nodeId ?? "?"} failed: ${step?.error ?? output.statusReason ?? "unknown"}`);
    }
    const scout = output.steps.find((step) => step.nodeId === "scout")?.output as { content?: { issues?: unknown[] } } | undefined;
    const queued = (output.output as { queued?: string[] } | undefined)?.queued ?? [];
    const keys = this.unfinished().slice(0, maxIssues);
    for (const key of keys) await this.#processSafely(key);
    const result = { fetched: scout?.content?.issues?.length ?? 0, queued: queued.length, processed: keys.length };
    this.#ctx.log.write({ agent: "crew", event: "cycle_end", result: `fetched ${result.fetched}, queued ${result.queued}, processed ${result.processed}`, durationMs: Date.now() - started });
    return result;
  }

  /** `npm run start`: run due cycles until `signal` aborts. A cycle a crash interrupted is run again first. */
  async runForever(schedule: CycleSchedule, signal: AbortSignal, afterCycle: () => void, tickMs = 30_000): Promise<void> {
    while (!signal.aborted) {
      const due = await schedule.due(this.#ctx.now());
      if (due) {
        this.#ctx.log.write({ agent: "crew", event: due.resumed ? "resume" : "cycle_start", result: due.epochId });
        try {
          await this.runCycle();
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
