import type { CheckResult, IssueRecord } from "../state/ledger.ts";
import { classifyFailure } from "./breaker.ts";
import { errorMessage, needsHuman, retryOrNeedsHuman, type CrewContext } from "./context.ts";
import { shouldRun, type StepOutcome } from "./fixer.ts";

export const PR_LABEL = "night-shift";
const COMMIT_PREFIX = "fix(sonar):";

const outcome = (record: IssueRecord, skipped = false): StepOutcome => ({ key: record.key, stage: record.stage, ...(skipped ? { skipped } : {}) });

const sameFile = (a: string, b: string): boolean => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();

/** One line, at most 72 characters: `fix(sonar): <rule> <short message>`. */
export function commitMessage(rule: string, message: string): string {
  const head = `${COMMIT_PREFIX} ${rule} `;
  const short = message.replace(/\s+/g, " ").trim();
  const room = Math.max(10, 72 - head.length);
  return `${head}${short.length > room ? `${short.slice(0, room - 1).trimEnd()}…` : short}`;
}

export const UNVERIFIED_RESULT = "unverified: no check applies to this file";

/** A fix counts as verified only when at least one check ran and every check passed. */
export const isVerified = (record: IssueRecord): boolean => record.verified ?? (record.checks.length > 0 && record.checks.every((check) => check.ok));

export function pullRequestBody(record: IssueRecord, projectKey: string): string {
  const checks = record.checks.length
    ? record.checks.map((check) => `- ${check.ok ? "✅" : "❌"} \`${check.name}\`${check.ok ? "" : `: ${check.summary.split("\n")[0]}`}`).join("\n")
    : "> [!WARNING]\n> **Unverified.** No type check, lint, test or compile check applies to this file, so nothing was run. Review the change by hand.";
  return [
    "Automated fix by **Night Medic** for one SonarQube issue. Please review before merging.",
    "",
    `| | |`,
    `|---|---|`,
    `| Issue key | [\`${record.key}\`](https://sonarcloud.io/project/issues?id=${encodeURIComponent(projectKey)}&open=${encodeURIComponent(record.key)}) |`,
    `| Rule | \`${record.rule}\` (${record.severity}) |`,
    `| File | \`${record.file}\`${record.line === undefined ? "" : ` line ${record.line}`} |`,
    `| Message | ${record.message.replace(/\|/g, "\\|")} |`,
    `| Attempt | ${record.attempt} |`,
    `| Verified | ${isVerified(record) ? "yes" : "**no (unverified)**"} |`,
    "",
    "### Checks run before this pull request",
    checks,
    "",
    "SonarQube confirms the issue closed after this is merged; Night Medic re-checks it on its next cycle."
  ].join("\n");
}

/** Gatekeeper, step 1: the change must touch only the issue's file, and the target's own checks must pass. */
export async function checkChange(ctx: CrewContext, key: string, attempt: number): Promise<StepOutcome> {
  let record = ctx.ledger.get(key);
  if (!shouldRun(record, attempt, ["fixed", "checking"])) return outcome(record, true);
  const started = Date.now();
  if (record.stage === "fixed") {
    record = ctx.ledger.transition(key, "checking", { agent: "gatekeeper", result: "checking started" });
    ctx.log.write({ agent: "gatekeeper", event: "stage", issueKey: key, stage: "checking" });
  }
  if ((await ctx.git.currentBranch()) !== record.branch) return outcome(retryOrNeedsHuman(ctx, record, "gatekeeper", "work branch was not checked out", Date.now() - started));
  if ((await ctx.git.commitsAheadOfBase()) > 0) {
    await ctx.git.resetBranchToBase(record.branch);
    return outcome(needsHuman(ctx, record, "gatekeeper", "Tirion committed on its own; the commit was discarded", Date.now() - started));
  }
  const changed = await ctx.git.changedFiles();
  if (changed.length === 0) return outcome(retryOrNeedsHuman(ctx, record, "gatekeeper", "Tirion made no change", Date.now() - started));
  const others = changed.filter((file) => !sameFile(file, record.file));
  if (others.length > 0) {
    await ctx.git.discardChanges();
    return outcome(needsHuman(ctx, record, "gatekeeper", `change touched other files (${others.slice(0, 5).join(", ")}); discarded`, Date.now() - started));
  }
  let checks: CheckResult[];
  try {
    checks = await ctx.checks.run(record.file);
  } catch (error) {
    // A check tool that cannot start (python or npm missing) is our setup, not the fix: let the circuit breaker see it.
    if (classifyFailure(error) === "infrastructure") throw error;
    checks = [{ name: "run checks", ok: false, summary: errorMessage(error) }];
  }
  const failed = checks.filter((check) => !check.ok);
  for (const check of checks) {
    ctx.log.write({ agent: "gatekeeper", event: "check", issueKey: key, stage: "checking", result: check.ok ? "pass" : "fail", detail: check.name });
  }
  record = ctx.ledger.update(key, { checks, checksPassed: failed.length === 0, verified: checks.length > 0 && failed.length === 0 });
  if (failed.length > 0) {
    // Decide first: a paused cycle leaves the change in place so the check can resume; a retry starts from a clean branch.
    const next = retryOrNeedsHuman(ctx, record, "gatekeeper", `checks failed: ${failed.map((check) => check.name).join(", ")}`, Date.now() - started);
    await ctx.git.discardChanges();
    return outcome(next);
  }
  const result = checks.length > 0 ? `verified: ${checks.length} check(s) passed` : UNVERIFIED_RESULT;
  ctx.log.write({ agent: "gatekeeper", event: "checks_passed", issueKey: key, stage: "checking", result, durationMs: Date.now() - started });
  return outcome(record);
}

/** Commits once: a fix(sonar) commit already on the branch (from before a crash) is reused. */
async function ensureCommitted(ctx: CrewContext, record: IssueRecord): Promise<string | undefined> {
  const ahead = await ctx.git.commitsAheadOfBase();
  if (ahead === 0) {
    const changed = await ctx.git.changedFiles();
    if (changed.length !== 1 || !sameFile(changed[0] ?? "", record.file)) return `unexpected working tree before commit: ${changed.join(", ") || "no changes"}`;
    await ctx.git.commitFile(record.file, commitMessage(record.rule, record.message));
    return undefined;
  }
  const subject = await ctx.git.lastCommitSubject();
  return ahead === 1 && subject.startsWith(COMMIT_PREFIX) ? undefined : `branch has ${ahead} unexpected commit(s) ("${subject}")`;
}

/** Pushes once: a remote branch already at our commit is fine; a different one is never overwritten. */
async function ensurePushed(ctx: CrewContext, record: IssueRecord): Promise<string | undefined> {
  const [local, remote] = [await ctx.git.headSha(), await ctx.git.remoteBranchSha(record.branch)];
  if (remote === local) return undefined;
  if (remote !== undefined) return `remote ${record.branch} has a different commit; not force-pushing`;
  await ctx.git.push(record.branch);
  return undefined;
}

/**
 * Gatekeeper, step 2: commit, push, and open the pull request (draft when SONAR_PR_ANALYSIS=true) with the night-shift label.
 * Each part checks first whether it already happened, so a resume after a crash never duplicates a commit, push or PR.
 */
export async function publishFix(ctx: CrewContext, key: string, attempt: number): Promise<StepOutcome> {
  let record = ctx.ledger.get(key);
  if (!shouldRun(record, attempt, ["checking"]) || !record.checksPassed || record.dryRunComplete) return outcome(record, true);
  const started = Date.now();
  if ((await ctx.git.currentBranch()) !== record.branch) return outcome(needsHuman(ctx, record, "gatekeeper", "work branch was not checked out before commit", Date.now() - started));
  const commitProblem = await ensureCommitted(ctx, record);
  if (commitProblem) return outcome(needsHuman(ctx, record, "gatekeeper", commitProblem, Date.now() - started));
  ctx.log.write({ agent: "gatekeeper", event: "commit", issueKey: key, stage: "checking", result: "ok" });
  if (ctx.settings.dryRun) {
    record = ctx.ledger.update(key, { dryRunComplete: true, reason: "dry run: committed locally; push and PR skipped" });
    ctx.log.write({ agent: "gatekeeper", event: "dry_run_stop", issueKey: key, stage: "checking", result: "would push and open PR", durationMs: Date.now() - started });
    return outcome(record);
  }
  const pushProblem = await ensurePushed(ctx, record);
  if (pushProblem) return outcome(needsHuman(ctx, record, "gatekeeper", pushProblem, Date.now() - started));
  ctx.log.write({ agent: "gatekeeper", event: "push", issueKey: key, stage: "checking", result: "ok" });

  const existing = await ctx.github.findPullRequestForBranch(record.branch);
  const pr =
    existing ??
    (await ctx.github.createPullRequest({
      title: commitMessage(record.rule, record.message),
      head: record.branch,
      base: ctx.settings.baseBranch,
      body: pullRequestBody(record, ctx.settings.sonarProjectKey),
      draft: ctx.settings.sonarPrAnalysis
    }));
  await ctx.github.addLabels(pr.number, [PR_LABEL]);
  const gate = ctx.settings.sonarPrAnalysis && pr.draft ? { gate: "pending" as const } : {};
  record = ctx.ledger.transition(key, "pr_opened", {
    agent: "gatekeeper",
    result: existing ? `existing PR #${pr.number} reused` : `PR #${pr.number} opened`,
    durationMs: Date.now() - started,
    patch: { prNumber: pr.number, prUrl: pr.url, draft: pr.draft, ...gate }
  });
  ctx.log.write({ agent: "gatekeeper", event: "stage", issueKey: key, stage: "pr_opened", result: pr.url, durationMs: Date.now() - started });
  await ctx.git.checkoutBase();
  return outcome(record);
}

/** When the PR was opened, from saved history, so a resumed wait keeps its original deadline. */
const openedAt = (record: IssueRecord): number => Date.parse(record.history.findLast((entry) => entry.stage === "pr_opened")?.at ?? record.updatedAt);

/** Gatekeeper, step 3 (SONAR_PR_ANALYSIS=true): poll the PR's quality gate until OK or ERROR, then mark ready or needs-human. */
export async function awaitQualityGate(ctx: CrewContext, key: string, attempt: number): Promise<StepOutcome> {
  let record = ctx.ledger.get(key);
  if (!shouldRun(record, attempt, ["pr_opened"]) || record.gate !== "pending" || record.prNumber === undefined) return outcome(record, true);
  const prNumber = record.prNumber;
  const deadline = openedAt(record) + ctx.settings.gateTimeoutMinutes * 60_000;
  ctx.log.write({ agent: "gatekeeper", event: "gate_wait", issueKey: key, stage: "pr_opened", result: `PR #${prNumber}` });
  for (;;) {
    const status = await ctx.sonar.qualityGate(prNumber).catch(() => "PENDING" as const);
    if (status === "OK") {
      await ctx.github.markReadyForReview(await ctx.github.getPullRequest(prNumber));
      record = ctx.ledger.update(key, { gate: "ok", draft: false });
      ctx.log.write({ agent: "gatekeeper", event: "gate", issueKey: key, stage: "pr_opened", result: "OK; marked ready for review" });
      return outcome(record);
    }
    if (status === "ERROR") {
      await ctx.github.comment(prNumber, "Night Medic: the SonarQube quality gate failed for this pull request, so it stays a draft for a human to look at.").catch(() => undefined);
      record = ctx.ledger.update(key, { gate: "error" });
      return outcome(needsHuman(ctx, record, "gatekeeper", "SonarQube quality gate ERROR on the pull request"));
    }
    if (ctx.now().getTime() >= deadline) {
      record = ctx.ledger.update(key, { gate: "error" });
      return outcome(needsHuman(ctx, record, "gatekeeper", `quality gate did not report within ${ctx.settings.gateTimeoutMinutes} minutes`));
    }
    await ctx.sleep(ctx.settings.gatePollMs);
  }
}
