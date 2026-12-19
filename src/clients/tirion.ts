import { execFile } from "node:child_process";
import {
  FileSubagentSessionStore,
  InMemorySubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentSessionStore
} from "@future-agi/omega-core";
import { InfrastructureError, classifyFailure } from "../agents/breaker.ts";
import { checkSessionStore } from "../state/session-store.ts";
import { killTree, windowsSystemTool } from "./exec.ts";

export const FIX_TIMEOUT_MS = 10 * 60_000;

export interface FixRequest {
  readonly key: string;
  readonly rule: string;
  readonly message: string;
  readonly file: string;
  readonly line?: number;
}

export interface FixResult {
  readonly status: "succeeded" | "failed" | "timed_out" | "cancelled";
  readonly exitCode: number;
  readonly durationMs: number;
  readonly summary: string;
  /** Set when the run failed because of our setup (Tirion missing, not signed in...), not because of the fix. */
  readonly infrastructure?: string;
}

export interface CodingAgent {
  /** Checks (and repairs) what the agent needs before a cycle, such as its session store. Never throws. */
  prepare(): Promise<void>;
  fix(request: FixRequest): Promise<FixResult>;
  /** Stops a coding-agent process a crashed run left behind for this issue. Returns how many were stopped. */
  stopOrphans(issueKey: string): Promise<number>;
  /** Marks sessions a dead process left `running` as failed. */
  sweepStale(): Promise<number>;
}

/** The marker in every prompt; it lets a restarted crew find a Tirion process a crash left running. */
export const issueMarker = (key: string): string => `[night-medic:${key}]`;

export function buildFixPrompt(request: FixRequest): string {
  const where = request.line === undefined ? request.file : `${request.file} line ${request.line}`;
  return [
    `${issueMarker(request.key)} Fix one SonarQube issue in this repository.`,
    `Rule: ${request.rule}`,
    `Message: ${request.message}`,
    `Location: ${where}`,
    "Rules for this change:",
    `- Change only what is needed to resolve this issue, and only in ${request.file}.`,
    "- Do not modify, create or delete any other file.",
    "- Keep behaviour exactly the same.",
    "- Do not commit, push, or create branches; leave the change uncommitted in the working tree.",
    "- Do not run package installs."
  ].join("\n");
}

/** Variables Tirion needs to find its own settings and sign-in on Windows; the sandbox passes nothing else from the parent. */
const DEFAULT_PASS_ENV = ["APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ComSpec", "PATHEXT", "SystemRoot"];

export interface TirionOptions {
  readonly repoPath: string;
  readonly sessionStorePath: string;
  readonly bin: string;
  readonly access: string;
  readonly passEnv: readonly string[];
  readonly timeoutMs?: number;
  /** Where warnings about the session store go (the run log). */
  readonly onWarning?: (message: string) => void;
}

const SUPERVISOR_ID = "night-medic";

/** The one-line task Omega records for a session. It must not be empty: Omega refuses to load a record with an empty task. */
export const sessionTask = (request: FixRequest): string => `Night Medic: fix SonarQube issue ${request.key} (${request.rule}) in ${request.file}`;

/**
 * Runs Tirion headless as an Omega CLI subagent (cookbook 52): a shell profile, a LocalSandbox rooted at the target repo
 * that does not inherit the parent environment (so SONAR_TOKEN and GITHUB_TOKEN never reach it), and a SubagentSupervisor
 * that records each run in a file session store under a fixed supervisorId, so a restarted crew can sweep stale sessions.
 */
export class TirionAgent implements CodingAgent {
  readonly #options: TirionOptions;
  #supervisor: SubagentSupervisor;
  #inMemory = false;

  constructor(options: TirionOptions) {
    this.#options = options;
    this.#supervisor = this.#createSupervisor(new FileSubagentSessionStore(options.sessionStorePath));
  }

  #createSupervisor(store: SubagentSessionStore): SubagentSupervisor {
    return new SubagentSupervisor({ store, supervisorId: SUPERVISOR_ID });
  }

  #warn(message: string): void {
    (this.#options.onWarning ?? console.warn)(message);
  }

  /** Backs up an unreadable session store and starts fresh; if even that fails, keeps sessions in memory for this process. */
  async prepare(): Promise<void> {
    if (this.#inMemory) return;
    const check = await checkSessionStore(this.#options.sessionStorePath, (message) => this.#warn(message));
    if (check.status !== "unusable") return;
    this.#supervisor.dispose();
    this.#supervisor = this.#createSupervisor(new InMemorySubagentSessionStore());
    this.#inMemory = true;
    this.#warn("subagent sessions are kept in memory for this process");
  }

  #env(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of [...DEFAULT_PASS_ENV, ...this.#options.passEnv]) {
      const value = process.env[name];
      if (value !== undefined && !/^(SONAR_TOKEN|GITHUB_TOKEN)$/.test(name)) env[name] = value;
    }
    return env;
  }

  async fix(request: FixRequest): Promise<FixResult> {
    const timeoutMs = this.#options.timeoutMs ?? FIX_TIMEOUT_MS;
    const profile = createShellSubagentProfile({
      id: "tirion-fixer",
      name: "Tirion headless fixer",
      command: this.#options.bin,
      args: ["--cd", this.#options.repoPath, "--mode", "build", "--access", this.#options.access, "--no-subagents", "--prompt", buildFixPrompt(request)],
      env: this.#env(),
      timeoutMs
    });
    const sandbox = new LocalSandbox({ mode: "local", root: this.#options.repoPath, inheritEnv: false });
    let done;
    try {
      // The prompt travels in --prompt; stdin stays empty, and `task` is only the label Omega records.
      const started = await this.#supervisor.start({ task: sessionTask(request), stdin: "", profile, sandbox, timeoutMs, cwd: this.#options.repoPath, metadata: { issueKey: request.key } });
      done = await this.#supervisor.wait(started.id);
    } catch (error) {
      throw new InfrastructureError(`subagent session store: ${error instanceof Error ? error.message : String(error)}`);
    }
    const result = done.result;
    const status = result?.status ?? (done.status === "cancel_requested" || done.status === "queued" || done.status === "running" ? "failed" : done.status);
    const summary = result ? `${result.summary}\n${result.stderr.trim().split(/\r?\n/).slice(-5).join("\n")}`.trim() : (done.error ?? done.status);
    const infrastructure = status === "failed" && classifyFailure(summary) === "infrastructure" ? (summary.split("\n").find(Boolean) ?? summary) : undefined;
    return {
      status,
      exitCode: result?.exitCode ?? -1,
      durationMs: result?.durationMs ?? 0,
      summary,
      ...(infrastructure !== undefined ? { infrastructure } : {})
    };
  }

  async stopOrphans(issueKey: string): Promise<number> {
    const pids = await findProcessesWithMarker(this.#options.bin, issueMarker(issueKey));
    await Promise.all(pids.map((pid) => killTree(pid)));
    return pids.length;
  }

  async sweepStale(): Promise<number> {
    try {
      return (await this.#supervisor.sweepStaleSessions("night-medic restarted; the previous process died")).length;
    } catch (error) {
      this.#warn(`could not sweep stale subagent sessions: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  }

  dispose(): void {
    this.#supervisor.dispose();
  }
}

/**
 * Finds processes of `bin` whose command line contains `marker`. Windows only: it asks CIM through powershell.exe with a fixed
 * script; the marker travels in an environment variable, so nothing from an issue is ever parsed as PowerShell.
 */
export function findProcessesWithMarker(bin: string, marker: string): Promise<number[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  const image = `${bin.replace(/\.exe$/i, "").split(/[\\/]/).pop() ?? "tirion"}.exe`;
  const script =
    "Get-CimInstance Win32_Process -Filter (\"Name='\" + $env:NM_IMAGE + \"'\") | " +
    "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:NM_MARKER) } | ForEach-Object { $_.ProcessId }";
  return new Promise((resolvePids) => {
    execFile(
      windowsSystemTool("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...process.env, NM_IMAGE: image, NM_MARKER: marker }, windowsHide: true, timeout: 30_000 },
      (error, stdout) => {
        if (error) return resolvePids([]);
        resolvePids(stdout.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0));
      }
    );
  });
}
