import { isAbsolute, resolve } from "node:path";

/** Everything Night Medic reads from the environment (.env). Token values never leave this object except as auth headers. */
export interface Config {
  readonly sonarToken: string;
  readonly githubToken: string;
  readonly sonarProjectKey: string;
  /** `owner/name` of the target GitHub repository. */
  readonly targetRepo: string;
  readonly targetRepoPath: string;
  readonly baseBranch: string;
  readonly sonarPrAnalysis: boolean;
  readonly maxFixesPerNight: number;
  readonly cycleMinutes: number;
  /** Optional: Tirion executable (default `tirion`). */
  readonly tirionBin: string;
  /** Optional: Tirion `--access` value for the headless run (default `auto`). */
  readonly tirionAccess: string;
  /** Optional: extra environment variable names passed through to Tirion. */
  readonly tirionPassEnv: readonly string[];
  /** Optional: how long to wait for the SonarQube quality gate on a draft PR (default 60 minutes). */
  readonly gateTimeoutMinutes: number;
  /** Optional: Discord webhook that gets the report's top line at the end of the night. A secret: never logged. */
  readonly discordWebhookUrl?: string;
  /** Optional: URL the runs/ folder is published under, for the link in the Discord post. */
  readonly reportUrlBase?: string;
  /** Optional: Python interpreter and ruff for the .py fallback checks (default `python`, `ruff`). */
  readonly pythonBin: string;
  readonly ruffBin: string;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

const REQUIRED = [
  "SONAR_TOKEN",
  "GITHUB_TOKEN",
  "SONAR_PROJECT_KEY",
  "TARGET_REPO",
  "TARGET_REPO_PATH",
  "BASE_BRANCH",
  "SONAR_PR_ANALYSIS",
  "MAX_FIXES_PER_NIGHT",
  "CYCLE_MINUTES"
] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** Accepts `owner/name`, `https://github.com/owner/name(.git)` or `git@github.com:owner/name.git`. */
export function parseRepo(value: string): string {
  let trimmed = value.trim();
  if (trimmed.endsWith(".git")) trimmed = trimmed.slice(0, -".git".length);
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  const slash = trimmed.lastIndexOf("/");
  const name = trimmed.slice(slash + 1);
  // The owner is the run of name characters right before the last slash (after `github.com/` or `github.com:`).
  const owner = slash === -1 ? "" : (trimmed.slice(0, slash).split(/[^\w.-]/).at(-1) ?? "");
  if (!REPO_PART.test(owner) || !REPO_PART.test(name)) throw new ConfigError(`TARGET_REPO must look like owner/name, got "${value}"`);
  return `${owner}/${name}`;
}

const REPO_PART = /^[\w.-]+$/;

function positiveInt(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new ConfigError(`${name} must be a positive whole number, got "${value}"`);
  return parsed;
}

function bool(name: string, value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes"].includes(normalized)) return true;
  if (["false", "0", "no"].includes(normalized)) return false;
  throw new ConfigError(`${name} must be true or false, got "${value}"`);
}

const optional = <K extends string>(key: K, value: string | undefined): { [P in K]?: string } =>
  (value?.trim() ? { [key]: value.trim() } : {}) as { [P in K]?: string };

export function loadConfig(env: Env): Config {
  const missing = REQUIRED.filter((key) => !env[key]?.trim());
  if (missing.length > 0) throw new ConfigError(`Missing settings in .env: ${missing.join(", ")} (see .env.example)`);
  const get = (key: (typeof REQUIRED)[number]): string => (env[key] ?? "").trim();
  const repoPath = get("TARGET_REPO_PATH");
  return {
    sonarToken: get("SONAR_TOKEN"),
    githubToken: get("GITHUB_TOKEN"),
    sonarProjectKey: get("SONAR_PROJECT_KEY"),
    targetRepo: parseRepo(get("TARGET_REPO")),
    targetRepoPath: isAbsolute(repoPath) ? repoPath : resolve(repoPath),
    baseBranch: get("BASE_BRANCH"),
    sonarPrAnalysis: bool("SONAR_PR_ANALYSIS", get("SONAR_PR_ANALYSIS")),
    maxFixesPerNight: positiveInt("MAX_FIXES_PER_NIGHT", get("MAX_FIXES_PER_NIGHT")),
    cycleMinutes: positiveInt("CYCLE_MINUTES", get("CYCLE_MINUTES")),
    tirionBin: env.TIRION_BIN?.trim() || "tirion",
    tirionAccess: env.TIRION_ACCESS?.trim() || "auto",
    tirionPassEnv: (env.TIRION_PASS_ENV ?? "").split(",").map((name) => name.trim()).filter(Boolean),
    gateTimeoutMinutes: env.GATE_TIMEOUT_MINUTES ? positiveInt("GATE_TIMEOUT_MINUTES", env.GATE_TIMEOUT_MINUTES) : 60,
    ...optional("discordWebhookUrl", env.DISCORD_WEBHOOK_URL),
    ...optional("reportUrlBase", env.REPORT_URL_BASE),
    pythonBin: env.PYTHON_BIN?.trim() || "python",
    ruffBin: env.RUFF_BIN?.trim() || "ruff"
  };
}

/** Returns a function that replaces every secret value (and its basic-auth encodings) with `***`. */
export function createRedactor(secrets: readonly string[]): (text: string) => string {
  const values = secrets
    .filter((secret) => secret.length >= 4)
    .flatMap((secret) => [
      secret,
      Buffer.from(`${secret}:`).toString("base64"),
      Buffer.from(`x-access-token:${secret}`).toString("base64")
    ])
    .sort((a, b) => b.length - a.length);
  return (text) => values.reduce((out, value) => out.split(value).join("***"), text);
}
