import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "./config.ts";

/** Rules Night Medic never fixes itself: issues with them go straight to needs_human. Kept in config/rules.json. */
export interface RiskyRules {
  readonly reason: string;
  /** A rule starting with one of these (for example `pythonsecurity:`) is risky. */
  readonly prefixes: readonly string[];
  /** Exact rule keys (for example `python:S2068`). */
  readonly rules: readonly string[];
}

export const RULES_FILE = join(import.meta.dirname, "..", "config", "rules.json");

const stringList = (value: unknown, name: string): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new ConfigError(`config/rules.json: ${name} must be a list of strings`);
  return value as string[];
};

export function parseRiskyRules(text: string): RiskyRules {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`config/rules.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const section = (parsed as { needsHuman?: Record<string, unknown> } | null)?.needsHuman;
  if (!section) throw new ConfigError("config/rules.json needs a \"needsHuman\" object");
  const reason = typeof section.reason === "string" && section.reason.trim() ? section.reason.trim() : "security-sensitive, needs review";
  return { reason, prefixes: stringList(section.prefixes ?? [], "needsHuman.prefixes"), rules: stringList(section.rules ?? [], "needsHuman.rules") };
}

export function loadRiskyRules(path: string = RULES_FILE): RiskyRules {
  return parseRiskyRules(readFileSync(path, "utf8"));
}

/** The needs_human reason when `rule` is risky, else undefined. */
export function riskyReason(rule: string, policy: RiskyRules): string | undefined {
  const risky = policy.rules.includes(rule) || policy.prefixes.some((prefix) => rule.startsWith(prefix));
  return risky ? policy.reason : undefined;
}
