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
  type AgentWorkflowRunOutput
} from "@future-agi/omega-core";
import { isUnfinished, type IssueRecord } from "../state/ledger.ts";
import { errorMessage, needsHuman, retryOrNeedsHuman, type CrewContext } from "./context.ts";
import { prepareBranch, runFix, type StepOutcome } from "./fixer.ts";
import { awaitQualityGate, checkChange, publishFix } from "./gatekeeper.ts";

type StepHandler = (ctx: CrewContext, key: string, attempt: number) => Promise<StepOutcome>;

/** The hand-offs, in order: Fixer prepares and fixes, Gatekeeper checks, publishes and waits for the gate. */
const STEPS: readonly { readonly id: string; readonly description: string; readonly handler: StepHandler }[] = [
  { id: "prepare_branch", description: "Fixer: checkout and pull the base branch, then create night-medic/<key>.", handler: prepareBranch },
  { id: "fix", description: "Fixer: run Tirion headless on the issue.", handler: runFix },
  { id: "check", description: "Gatekeeper: diff scope, type check, lint and tests.", handler: checkChange },
  { id: "publish", description: "Gatekeeper: commit, push and open the pull request.", handler: publishFix },
  { id: "await_gate", description: "Gatekeeper: wait for the SonarQube quality gate on a draft PR.", handler: awaitQualityGate }
];

const MAX_ATTEMPT_LOOPS = 10;

/**
 * One Omega workflow per issue attempt (cookbook 39): every hand-off is a tool step, the runner checkpoints after each one,
 * and `CheckpointStore.saver` writes the checkpoint to disk before the next step starts. The ledger is the source of truth for
 * stages; each step reads it first, so a step re-run after a crash continues from what really happened.
 */
export class IssueWorkflow {
  readonly #ctx: CrewContext;
  readonly #runtime: OmegaRuntime;
  readonly #workflow: AgentWorkflow;

  constructor(ctx: CrewContext) {
    this.#ctx = ctx;
    const tools = new ToolRegistry();
    for (const step of STEPS) {
      tools.register(
        tool({
          name: step.id,
          description: step.description,
          inputSchema: { key: "string", attempt: "integer" },
          execute: async ({ key, attempt }: { key: string; attempt: number }) => {
            const result = await step.handler(ctx, key, attempt);
            return { key: result.key, stage: result.stage, skipped: result.skipped ?? false };
          }
        })
      );
    }
    this.#runtime = new OmegaRuntime({ tools });
    const args = { key: "{{input.key}}", attempt: "{{input.attempt}}" };
    this.#workflow = defineWorkflow({
      id: "night-medic-issue",
      name: "Night Medic: fix one SonarQube issue",
      steps: [inputStep(), ...STEPS.map((step) => toolStep(step.id, step.id, { arguments: args })), outputStep("final", { inputFrom: "nodes.await_gate.content" })]
    }).workflow;
  }

  #runner(key: string, attempt: number): AgentWorkflowRunner {
    // journal: false — every step is idempotent against the ledger, git and GitHub, so re-running the interrupted step is safe.
    return new AgentWorkflowRunner({ runtime: this.#runtime, journal: false, onEvent: this.#ctx.checkpoints.saver(key, attempt) });
  }

  /** Runs one attempt, resuming from the saved checkpoint when it belongs to the same attempt. */
  async #runAttempt(record: IssueRecord): Promise<AgentWorkflowRunOutput> {
    const saved = this.#ctx.checkpoints.load(record.key);
    const runner = this.#runner(record.key, record.attempt);
    if (saved && saved.attempt === record.attempt && saved.checkpoint.phase !== "finished") {
      this.#ctx.log.write({
        agent: "crew",
        event: "resume",
        issueKey: record.key,
        stage: record.stage,
        result: `from checkpoint ${saved.checkpoint.phase} at step ${saved.checkpoint.superstep}; next: ${saved.checkpoint.nextNodeIds.join(", ") || "re-run interrupted step"}`
      });
      return runner.resume(this.#workflow, { input: saved.checkpoint.state.input ?? { key: record.key, attempt: record.attempt } }, { checkpoint: saved.checkpoint });
    }
    this.#ctx.checkpoints.clear(record.key);
    return runner.run(this.#workflow, { input: { key: record.key, attempt: record.attempt } });
  }

  /** Works an issue until it is finished for tonight: PR opened, needs human, failed, or (dry run) committed locally. */
  async process(key: string): Promise<IssueRecord> {
    for (let loop = 0; loop < MAX_ATTEMPT_LOOPS; loop += 1) {
      const record = this.#ctx.ledger.get(key);
      if (!isUnfinished(record)) return record;
      const started = Date.now();
      let output: AgentWorkflowRunOutput | undefined;
      let failure: string | undefined;
      try {
        output = await this.#runAttempt(record);
        if (output.status === "failed") {
          const step = output.steps.findLast((candidate) => candidate.status === "failed");
          failure = `${step?.nodeId ?? "workflow"} failed: ${step?.error ?? output.statusReason ?? "unknown error"}`;
        }
      } catch (error) {
        failure = `workflow error: ${errorMessage(error)}`;
      }
      if (failure) this.#endAttemptAfterError(key, failure, Date.now() - started);
      const after = this.#ctx.ledger.get(key);
      this.#ctx.log.write({ agent: "crew", event: "attempt_end", issueKey: key, stage: after.stage, result: failure ?? output?.status ?? "done", durationMs: Date.now() - started });
      if (after.stage !== "queued") return after;
    }
    const record = this.#ctx.ledger.get(key);
    return isUnfinished(record) ? needsHuman(this.#ctx, record, "crew", "too many attempts") : record;
  }

  #endAttemptAfterError(key: string, failure: string, durationMs: number): void {
    const record = this.#ctx.ledger.get(key);
    if (!isUnfinished(record) || record.stage === "queued") return;
    if (record.stage === "pr_opened") needsHuman(this.#ctx, record, "crew", failure, durationMs);
    else retryOrNeedsHuman(this.#ctx, record, "crew", failure, durationMs);
  }
}
