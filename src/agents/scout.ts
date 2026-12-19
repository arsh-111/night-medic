import { isClosedInSonar, type SonarIssue } from "../clients/sonar.ts";
import { errorMessage, needsHuman, type CrewContext } from "./context.ts";

/** Scout: fetches the open SonarQube issues of the project. */
export async function scoutOpenIssues(ctx: CrewContext): Promise<SonarIssue[]> {
  const started = Date.now();
  const issues = await ctx.sonar.searchOpenIssues();
  ctx.log.write({ agent: "scout", event: "fetch_issues", result: `${issues.length} open`, durationMs: Date.now() - started });
  return issues;
}

export interface ConfirmSummary {
  readonly confirmed: string[];
  readonly waiting: string[];
  readonly closedUnmerged: string[];
}

/**
 * Scout, second job: for every issue whose PR is open (and not waiting on a quality gate), see whether the PR was merged,
 * and if so whether SonarQube now reports the issue closed. Only then is it `confirmed`.
 */
export async function confirmMergedFixes(ctx: CrewContext): Promise<ConfirmSummary> {
  const summary: ConfirmSummary = { confirmed: [], waiting: [], closedUnmerged: [] };
  const candidates = ctx.ledger.list().filter((record) => record.stage === "pr_opened" && record.prNumber !== undefined && record.gate !== "pending");
  for (const record of candidates) {
    const started = Date.now();
    try {
      const pr = await ctx.github.getPullRequest(record.prNumber as number);
      if (!pr.merged) {
        if (pr.state === "closed") {
          needsHuman(ctx, record, "scout", `PR #${pr.number} was closed without merging`, Date.now() - started);
          summary.closedUnmerged.push(record.key);
        }
        continue;
      }
      const issue = await ctx.sonar.getIssue(record.key);
      if (isClosedInSonar(issue)) {
        ctx.ledger.transition(record.key, "confirmed", { agent: "scout", result: `SonarQube status ${issue?.status ?? "CLOSED"}`, durationMs: Date.now() - started });
        ctx.log.write({ agent: "scout", event: "stage", issueKey: record.key, stage: "confirmed", result: "closed in SonarQube", durationMs: Date.now() - started });
        summary.confirmed.push(record.key);
      } else {
        ctx.log.write({ agent: "scout", event: "confirm_check", issueKey: record.key, stage: record.stage, result: `merged; SonarQube still shows ${issue?.status ?? "not found"}` });
        summary.waiting.push(record.key);
      }
    } catch (error) {
      ctx.log.write({ agent: "scout", event: "confirm_check", issueKey: record.key, stage: record.stage, result: "error", detail: errorMessage(error) });
    }
  }
  return summary;
}
