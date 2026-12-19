import type { Exec, ExecResult } from "./exec.ts";

export class GitError extends Error {
  override readonly name = "GitError";
}

export class UnsafeBranchError extends Error {
  override readonly name = "UnsafeBranchError";
}

export const BRANCH_PREFIX = "night-medic/";

export interface GitApi {
  currentBranch(): Promise<string>;
  /** Paths with uncommitted changes (tracked or untracked), with forward slashes. */
  changedFiles(): Promise<string[]>;
  checkoutBase(): Promise<void>;
  pullBase(): Promise<void>;
  /** Creates (or resets, if only local) a work branch at the tip of the base branch and checks it out. */
  createBranchFromBase(branch: string): Promise<void>;
  checkout(branch: string): Promise<void>;
  /** Throws away uncommitted changes. Refuses unless a night-medic/ branch is checked out. */
  discardChanges(): Promise<void>;
  /** Moves a work branch back to the base branch tip, dropping any commits on it. */
  resetBranchToBase(branch: string): Promise<void>;
  localBranchExists(branch: string): Promise<boolean>;
  remoteBranchSha(branch: string): Promise<string | undefined>;
  headSha(): Promise<string>;
  commitsAheadOfBase(): Promise<number>;
  lastCommitSubject(): Promise<string>;
  commitFile(file: string, message: string): Promise<void>;
  push(branch: string): Promise<void>;
}

/** Git CLI wrapper for the target checkout. The GitHub token reaches git through environment config, never through arguments. */
export class GitClient implements GitApi {
  readonly #exec: Exec;
  readonly #cwd: string;
  readonly #base: string;
  readonly #authEnv: Readonly<Record<string, string>>;

  constructor(exec: Exec, repoPath: string, baseBranch: string, githubToken: string) {
    this.#exec = exec;
    this.#cwd = repoPath;
    this.#base = baseBranch;
    const basic = Buffer.from(`x-access-token:${githubToken}`).toString("base64");
    this.#authEnv = {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`
    };
  }

  async #git(args: readonly string[], options: { auth?: boolean; allowFail?: boolean } = {}): Promise<ExecResult> {
    const result = await this.#exec("git", args, {
      cwd: this.#cwd,
      timeoutMs: 5 * 60_000,
      env: options.auth ? this.#authEnv : { GIT_TERMINAL_PROMPT: "0" }
    });
    if (result.code !== 0 && !options.allowFail) {
      throw new GitError(`git ${args[0]} failed (exit ${result.code}${result.timedOut ? ", timed out" : ""}): ${result.stderr.trim().slice(0, 500)}`);
    }
    return result;
  }

  #assertWorkBranch(branch: string): void {
    if (!branch.startsWith(BRANCH_PREFIX) || branch === this.#base) throw new UnsafeBranchError(`Refusing to change branch "${branch}"`);
  }

  async currentBranch(): Promise<string> {
    return (await this.#git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  }

  async changedFiles(): Promise<string[]> {
    const { stdout } = await this.#git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    return parsePorcelainZ(stdout);
  }

  async checkoutBase(): Promise<void> {
    await this.#git(["checkout", "-f", this.#base]);
  }

  async pullBase(): Promise<void> {
    await this.#git(["pull", "--ff-only", "origin", this.#base], { auth: true });
  }

  async createBranchFromBase(branch: string): Promise<void> {
    this.#assertWorkBranch(branch);
    await this.#git(["checkout", "-f", "-B", branch, this.#base]);
  }

  async checkout(branch: string): Promise<void> {
    this.#assertWorkBranch(branch);
    await this.#git(["checkout", "-f", branch]);
  }

  async discardChanges(): Promise<void> {
    this.#assertWorkBranch(await this.currentBranch());
    // Unstage first, so `checkout -- .` also restores files Tirion staged; then drop untracked files. All inside the target repo.
    await this.#git(["reset", "-q"]);
    await this.#git(["checkout", "--", "."]);
    await this.#git(["clean", "-fd"]);
  }

  async resetBranchToBase(branch: string): Promise<void> {
    this.#assertWorkBranch(branch);
    await this.#git(["checkout", "-f", "-B", branch, this.#base]);
    await this.#git(["clean", "-fd"]);
  }

  async localBranchExists(branch: string): Promise<boolean> {
    return (await this.#git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true })).code === 0;
  }

  async remoteBranchSha(branch: string): Promise<string | undefined> {
    const { stdout } = await this.#git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`], { auth: true });
    return stdout.trim().split(/\s+/)[0] || undefined;
  }

  async headSha(): Promise<string> {
    return (await this.#git(["rev-parse", "HEAD"])).stdout.trim();
  }

  async commitsAheadOfBase(): Promise<number> {
    return Number((await this.#git(["rev-list", "--count", `${this.#base}..HEAD`])).stdout.trim());
  }

  async lastCommitSubject(): Promise<string> {
    return (await this.#git(["log", "-1", "--format=%s"])).stdout.trim();
  }

  async commitFile(file: string, message: string): Promise<void> {
    this.#assertWorkBranch(await this.currentBranch());
    await this.#git(["add", "--", file]);
    await this.#git(["commit", "-m", message]);
  }

  async push(branch: string): Promise<void> {
    this.#assertWorkBranch(branch);
    await this.#git(["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`], { auth: true });
  }
}

/** Parses `git status --porcelain=v1 -z`; renames list both paths. */
export function parsePorcelainZ(output: string): string[] {
  const entries = output.split("\0").filter(Boolean);
  const files: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? "";
    const status = entry.slice(0, 2);
    files.push(entry.slice(3));
    if (status.includes("R") || status.includes("C")) {
      const from = entries[index + 1];
      if (from) files.push(from);
      index += 1;
    }
  }
  return [...new Set(files.map((file) => file.replace(/\\/g, "/")))];
}
