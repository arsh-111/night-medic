/** A failure in Night Medic's own setup (session store, Tirion missing, sign-in, git, network), not in the fix itself. */
export class InfrastructureError extends Error {
  override readonly name = "InfrastructureError";
}

/** Thrown to stop the current cycle without spending an issue attempt. The cycle is retried at the next scheduled time. */
export class CyclePausedError extends Error {
  override readonly name = "CyclePausedError";
  readonly reason: string;
  readonly issueKey: string;
  /** Earlier issues in a same-error streak whose spent attempt should be given back. */
  readonly refundKeys: readonly string[];

  constructor(reason: string, issueKey: string, refundKeys: readonly string[] = []) {
    super(`paused: infrastructure error: ${reason}`);
    this.reason = reason;
    this.issueKey = issueKey;
    this.refundKeys = refundKeys;
  }
}

export type FailureKind = "infrastructure" | "fix";

/** Patterns that point at our own setup rather than the fix. Each is a plain alternation, so none can backtrack badly. */
const INFRASTRUCTURE_PATTERNS: readonly RegExp[] = [
  /subagent session|session store|OMEGA_STORE_|StoreKeyError/i,
  /ENOENT|is not recognized as|cannot find the file|command not found/i,
  /not signed in|please sign in|sign in to|no api key|api key is (missing|not set|invalid)|unauthorized|authentication failed|no provider/i,
  /\bgit \w+ failed\b|GitError|not a git repository/i,
  /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|network error/i,
  /HTTP (401|403|5\d\d)\b/
];

const messageOf = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/** Whether a failure comes from our setup (infrastructure) or from the fix. */
export function classifyFailure(error: unknown): FailureKind {
  if (error instanceof InfrastructureError) return "infrastructure";
  const message = messageOf(error);
  return INFRASTRUCTURE_PATTERNS.some((pattern) => pattern.test(message)) ? "infrastructure" : "fix";
}

/** The error with issue-specific parts (quoted text, paths, numbers) removed, so the same fault on two issues compares equal. */
export function errorSignature(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/"[^"]*"/g, '""')
    .replace(/\(([^()]*)\)/g, "()")
    .replace(/[A-Za-z]:\\\S*/g, "<path>")
    .replace(/\d+/g, "#")
    .trim()
    .slice(0, 200);
}

/** Wait before retry n of an issue: 30 s before the 2nd attempt, 2 min before the 3rd (and after). */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000];

export function retryDelayFor(failedAttempt: number, delays: readonly number[] = DEFAULT_RETRY_DELAYS_MS): number {
  if (delays.length === 0) return 0;
  return delays[Math.min(Math.max(failedAttempt, 1), delays.length) - 1] ?? 0;
}

/**
 * Circuit breaker for one cycle. It trips at once on an infrastructure failure, and when the same fix error hits
 * `threshold` different issues in a row. A tripped breaker throws CyclePausedError before any attempt is spent.
 */
export class CircuitBreaker {
  readonly #threshold: number;
  #signature: string | undefined;
  #streak: string[] = [];

  constructor(threshold = 3) {
    this.#threshold = threshold;
  }

  /** Called for every failed attempt before it is counted. Throws CyclePausedError when the cycle must stop. */
  check(issueKey: string, error: unknown): void {
    if (classifyFailure(error) === "infrastructure") {
      throw new CyclePausedError(error instanceof Error ? error.message : String(error), issueKey);
    }
    const signature = errorSignature(error);
    if (signature !== this.#signature) {
      this.#signature = signature;
      this.#streak = [];
    }
    if (!this.#streak.includes(issueKey)) this.#streak.push(issueKey);
    if (this.#streak.length >= this.#threshold) {
      const refundKeys = this.#streak.filter((key) => key !== issueKey);
      this.reset();
      throw new CyclePausedError(`same error on ${this.#threshold} issues in a row: ${signature}`, issueKey, refundKeys);
    }
  }

  /** Only infrastructure failures stop the cycle (used where a same-error streak does not apply). */
  checkInfrastructure(issueKey: string, error: unknown): void {
    if (classifyFailure(error) === "infrastructure") throw new CyclePausedError(error instanceof Error ? error.message : String(error), issueKey);
  }

  /** An issue made it through: the streak is broken. */
  reset(): void {
    this.#signature = undefined;
    this.#streak = [];
  }
}
