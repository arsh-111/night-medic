import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CircuitBreaker } from "../agents/breaker.ts";
import type { CheckRunner, CrewContext, CrewSettings } from "../agents/context.ts";
import type { GitApi } from "../clients/git.ts";
import type { GitHubApi, NewPullRequest, PullRequest } from "../clients/github.ts";
import type { QualityGateStatus, SonarApi, SonarIssue } from "../clients/sonar.ts";
import type { CodingAgent, FixRequest, FixResult } from "../clients/tirion.ts";
import type { LogEvent, LogInput, Logger } from "../log.ts";
import { loadRiskyRules } from "../rules.ts";
import { CheckpointStore } from "../state/checkpoints.ts";
import type { CheckResult } from "../state/ledger.ts";
import { Ledger } from "../state/ledger.ts";

export const tempDir = (prefix = "night-medic-test-"): string => mkdtempSync(join(tmpdir(), prefix));

export function sonarIssue(overrides: Partial<SonarIssue> = {}): SonarIssue {
  return {
    key: "AX-1",
    rule: "typescript:S1854",
    severity: "MAJOR",
    message: "Remove this useless assignment to variable \"x\".",
    file: "frontend/src/app.ts",
    line: 12,
    component: "proj:frontend/src/app.ts",
    flowComponents: [],
    ...overrides
  };
}

/** An in-memory git checkout that records every call. */
export class FakeGit implements GitApi {
  branch = "main";
  changed: string[] = [];
  ahead = 0;
  subject = "";
  head = "sha-base";
  readonly local = new Set<string>();
  readonly remote = new Map<string, string>();
  readonly calls: string[] = [];

  async currentBranch() { return this.branch; }
  async changedFiles() { return [...this.changed]; }
  async checkoutBase() { this.calls.push("checkoutBase"); this.branch = "main"; this.changed = []; }
  async pullBase() { this.calls.push("pullBase"); }
  async createBranchFromBase(branch: string) { this.calls.push(`createBranch ${branch}`); this.local.add(branch); this.branch = branch; this.changed = []; this.ahead = 0; }
  async checkout(branch: string) { this.calls.push(`checkout ${branch}`); this.branch = branch; this.changed = []; }
  async discardChanges() { this.calls.push("discard"); this.changed = []; }
  async resetBranchToBase(branch: string) { this.calls.push(`reset ${branch}`); this.ahead = 0; this.changed = []; }
  async localBranchExists(branch: string) { return this.local.has(branch); }
  async remoteBranchSha(branch: string) { return this.remote.get(branch); }
  async headSha() { return this.head; }
  async commitsAheadOfBase() { return this.ahead; }
  async lastCommitSubject() { return this.subject; }
  async commitFile(file: string, message: string) { this.calls.push(`commit ${file}`); this.ahead += 1; this.subject = message; this.head = `sha-${this.ahead}`; this.changed = []; }
  async push(branch: string) { this.calls.push(`push ${branch}`); this.remote.set(branch, this.head); }
}

export class FakeGitHub implements GitHubApi {
  readonly prs: (PullRequest & { head: string; labels: string[] })[] = [];
  readonly calls: string[] = [];

  async findPullRequestForBranch(branch: string) { return this.prs.find((pr) => pr.head === branch); }
  async createPullRequest(input: NewPullRequest) {
    this.calls.push(`create ${input.head}`);
    const pr = { number: 100 + this.prs.length, url: `https://github.com/o/r/pull/${100 + this.prs.length}`, nodeId: "PR_x", state: "open" as const, draft: input.draft, merged: false, headSha: "sha", head: input.head, labels: [] as string[] };
    this.prs.push(pr);
    return pr;
  }
  async getPullRequest(number: number) {
    const pr = this.prs.find((candidate) => candidate.number === number);
    if (!pr) throw new Error(`no PR ${number}`);
    return pr;
  }
  /** Never return from the next addLabels(), to simulate dying right after the PR was created. */
  hangOnLabel = false;
  async addLabels(number: number, labels: readonly string[]) {
    this.calls.push(`label ${number} ${labels.join(",")}`);
    if (this.hangOnLabel) {
      this.hangOnLabel = false;
      await new Promise(() => undefined);
    }
  }
  async markReadyForReview(pr: PullRequest) { this.calls.push(`ready ${pr.number}`); }
  async comment(number: number) { this.calls.push(`comment ${number}`); }
}

export class FakeSonar implements SonarApi {
  issues: SonarIssue[] = [];
  readonly statuses = new Map<string, string>();
  gate: QualityGateStatus[] = ["OK"];
  async searchOpenIssues() { return this.issues; }
  async getIssue(key: string) { const status = this.statuses.get(key); return status ? sonarIssue({ key, status }) : undefined; }
  async qualityGate() { return this.gate.length > 1 ? (this.gate.shift() as QualityGateStatus) : (this.gate[0] ?? "PENDING"); }
}

/** A coding agent that edits the files it is told to (default: the issue's file). */
export class FakeAgent implements CodingAgent {
  result: FixResult["status"] = "succeeded";
  touch?: (request: FixRequest) => string[];
  readonly runs: string[] = [];
  /** Never return from the next fix(): the test abandons the run, which leaves on disk exactly what a killed process leaves. */
  hangNext = false;
  /** Report this setup problem from every fix() (Tirion missing, not signed in). */
  infrastructure?: string;
  /** Throw this from every fix() (for example the session store error). */
  throwError?: Error;
  prepared = 0;
  readonly git: FakeGit;
  constructor(git: FakeGit) {
    this.git = git;
  }
  async fix(request: FixRequest): Promise<FixResult> {
    this.runs.push(request.key);
    if (this.hangNext) {
      this.hangNext = false;
      this.git.changed = [request.file, "half-edited.ts"];
      return new Promise<FixResult>(() => undefined);
    }
    if (this.throwError) throw this.throwError;
    if (this.infrastructure) return { status: "failed", exitCode: 1, durationMs: 5, summary: this.infrastructure, infrastructure: this.infrastructure };
    if (this.result === "succeeded") this.git.changed = this.touch ? this.touch(request) : [request.file];
    return { status: this.result, exitCode: this.result === "succeeded" ? 0 : 1, durationMs: 5, summary: this.result };
  }
  async prepare() { this.prepared += 1; }
  async stopOrphans() { return 0; }
  async sweepStale() { return 0; }
}

export class FakeChecks implements CheckRunner {
  results: CheckResult[] = [{ name: "tsc --noEmit -p . (frontend)", ok: true, summary: "exit 0" }];
  async run() { return this.results; }
}

export class MemoryLog implements Logger {
  readonly events: LogEvent[] = [];
  write(event: LogInput) { this.events.push({ ts: new Date().toISOString(), ...event }); }
}

export interface TestCrew {
  ctx: CrewContext;
  git: FakeGit;
  github: FakeGitHub;
  sonar: FakeSonar;
  agent: FakeAgent;
  checks: FakeChecks;
  log: MemoryLog;
  dir: string;
  /** The crew's clock: `sleep(ms)` moves it forward and records `ms`. */
  clock: { ms: number; sleeps: number[] };
}

export function testCrew(settings: Partial<CrewSettings> = {}, dir = tempDir()): TestCrew {
  const git = new FakeGit();
  const github = new FakeGitHub();
  const sonar = new FakeSonar();
  const agent = new FakeAgent(git);
  const checks = new FakeChecks();
  const log = new MemoryLog();
  const clock = { ms: Date.now(), sleeps: [] as number[] };
  const ctx: CrewContext = {
    settings: { repoPath: dir, baseBranch: "main", sonarProjectKey: "proj", sonarPrAnalysis: false, maxFixesPerNight: 5, gateTimeoutMinutes: 60, dryRun: false, maxAttempts: 3, gatePollMs: 0, retryDelaysMs: [0, 0], riskyRules: loadRiskyRules(), ...settings },
    ledger: new Ledger(join(dir, "issues")),
    checkpoints: new CheckpointStore(join(dir, "checkpoints")),
    log,
    git,
    github,
    sonar,
    codingAgent: agent,
    checks,
    breaker: new CircuitBreaker(),
    now: () => new Date(clock.ms),
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.ms += ms;
    }
  };
  return { ctx, git, github, sonar, agent, checks, log, dir, clock };
}
