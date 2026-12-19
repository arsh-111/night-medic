import type { SonarIssue } from "../clients/sonar.ts";

export const FIXABLE_SEVERITIES: readonly string[] = ["INFO", "MINOR", "MAJOR"];

export type SkipReason = "severity" | "not_single_file" | "already_processed" | "nightly_limit";

export interface TriageInput {
  readonly issues: readonly SonarIssue[];
  /** Issue keys that already have saved progress, whatever their stage. */
  readonly processedKeys: ReadonlySet<string>;
  /** How many more fixes tonight's MAX_FIXES_PER_NIGHT allows. */
  readonly remainingTonight: number;
  /** The needs_human reason for a rule Night Medic must not fix itself (config/rules.json), else undefined. */
  readonly riskyReason?: (rule: string) => string | undefined;
}

export interface TriageResult {
  readonly queued: SonarIssue[];
  /** Risky issues: recorded and sent straight to needs_human, never fixed. They do not use up the nightly limit. */
  readonly needsHuman: { readonly issue: SonarIssue; readonly reason: string }[];
  readonly skipped: { readonly key: string; readonly reason: SkipReason }[];
}

/** True when the issue and every secondary location sit in one file. */
export function affectsOneFile(issue: SonarIssue): boolean {
  return issue.file !== undefined && issue.flowComponents.every((component) => component === issue.component);
}

/**
 * Triage rules: INFO/MINOR/MAJOR only, never a key seen before, risky rules straight to a human, one file only, at most the
 * nightly limit. Pure.
 */
export function triage(input: TriageInput): TriageResult {
  const queued: SonarIssue[] = [];
  const needsHuman: TriageResult["needsHuman"] = [];
  const skipped: TriageResult["skipped"] = [];
  const seen = new Set<string>();
  for (const issue of input.issues) {
    if (seen.has(issue.key)) continue;
    seen.add(issue.key);
    let reason: SkipReason | undefined;
    const risky = input.riskyReason?.(issue.rule);
    if (!FIXABLE_SEVERITIES.includes(issue.severity)) reason = "severity";
    else if (input.processedKeys.has(issue.key)) reason = "already_processed";
    else if (risky !== undefined) {
      needsHuman.push({ issue, reason: risky });
      continue;
    } else if (!affectsOneFile(issue)) reason = "not_single_file";
    else if (queued.length >= Math.max(0, input.remainingTonight)) reason = "nightly_limit";
    if (reason) skipped.push({ key: issue.key, reason });
    else queued.push(issue);
  }
  return { queued, needsHuman, skipped };
}
