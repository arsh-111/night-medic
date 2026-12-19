import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CircuitBreaker, CyclePausedError, InfrastructureError, classifyFailure, errorSignature, retryDelayFor } from "./breaker.ts";

describe("failure classification", () => {
  it("treats our own setup failures as infrastructure", () => {
    for (const message of [
      "fix failed: Invalid subagent session record at index 0 in D:\\x\\subagent-sessions.json.",
      "StoreKeyError: OMEGA_STORE_PLAIN_REFUSED",
      "spawn tirion ENOENT",
      "'tirion' is not recognized as an internal or external command",
      "Error: not signed in to any provider",
      "prepare_branch failed: git pull failed (exit 1): could not resolve host",
      "TypeError: fetch failed",
      "SonarQube GET /api/issues/search failed with HTTP 503: down",
      "GitHub POST /repos/o/r/pulls failed with HTTP 401: Bad credentials"
    ]) {
      assert.equal(classifyFailure(message), "infrastructure", message);
    }
    assert.equal(classifyFailure(new InfrastructureError("anything")), "infrastructure");
  });

  it("treats failures of the fix itself as fix errors", () => {
    for (const message of ["Tirion timed out after 10 minutes", "Tirion failed (exit 1)", "Tirion made no change", "checks failed: npm test (frontend)", "HTTP 422: Validation Failed"]) {
      assert.equal(classifyFailure(message), "fix", message);
    }
  });

  it("compares errors without issue-specific details", () => {
    assert.equal(errorSignature('Tirion failed (exit 1) on "a.ts"'), errorSignature('Tirion failed (exit 2) on "b.ts"'));
    assert.notEqual(errorSignature("Tirion made no change"), errorSignature("checks failed: npm test"));
  });
});

describe("retry backoff", () => {
  it("waits 30 s, then 2 min, then keeps 2 min", () => {
    assert.equal(retryDelayFor(1), 30_000);
    assert.equal(retryDelayFor(2), 120_000);
    assert.equal(retryDelayFor(5), 120_000);
    assert.equal(retryDelayFor(1, []), 0);
  });
});

describe("circuit breaker", () => {
  it("trips at once on an infrastructure error", () => {
    assert.throws(() => new CircuitBreaker().check("A", "spawn tirion ENOENT"), (error: unknown) => error instanceof CyclePausedError && error.issueKey === "A" && error.refundKeys.length === 0);
  });

  it("trips when the same fix error hits 3 different issues in a row, naming the earlier two for a refund", () => {
    const breaker = new CircuitBreaker();
    breaker.check("A", "Tirion failed (exit 1)");
    breaker.check("B", "Tirion failed (exit 3)");
    assert.throws(() => breaker.check("C", "Tirion failed (exit 1)"), (error: unknown) => error instanceof CyclePausedError && error.refundKeys.join() === "A,B");
  });

  it("does not count retries of the same issue as separate issues", () => {
    const breaker = new CircuitBreaker();
    for (let attempt = 0; attempt < 5; attempt += 1) breaker.check("A", "Tirion made no change");
    breaker.check("B", "Tirion made no change");
  });

  it("restarts the count on a different error or a success", () => {
    const breaker = new CircuitBreaker();
    breaker.check("A", "Tirion made no change");
    breaker.check("B", "Tirion made no change");
    breaker.check("C", "checks failed: npm test");
    breaker.check("D", "Tirion made no change");
    breaker.reset();
    breaker.check("E", "Tirion made no change");
    breaker.check("F", "Tirion made no change");
  });
});
