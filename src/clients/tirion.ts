import { execFile } from "node:child_process";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile
} from "@future-agi/omega-core";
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
}

export interface CodingAgent {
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
}

/**
 * Runs Tirion headless as an Omega CLI subagent (cookbook 52): a shell profile, a LocalSandbox rooted at the target repo
 * that does not inherit the parent environment (so SONAR_TOKEN and GITHUB_TOKEN never reach it), and a SubagentSupervisor
 * that records each run in a file session store under a fixed supervisorId, so a restarted crew can sweep stale sessions.
 */
export class TirionAgent implements CodingAgent {
  readonly #options: TirionOptions;
  readonly #supervisor: SubagentSupervisor;

  constructor(options: TirionOptions) {
    this.#options = options;
    this.#supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(options.sessionStorePath), supervisorId: "night-medic" });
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
    const started = await this.#supervisor.start({ task: "", profile, sandbox, timeoutMs, cwd: this.#options.repoPath, metadata: { issueKey: request.key } });
    const done = await this.#supervisor.wait(started.id);
    const result = done.result;
    return {
      status: result?.status ?? (done.status === "cancel_requested" || done.status === "queued" || done.status === "running" ? "failed" : done.status),
      exitCode: result?.exitCode ?? -1,
      durationMs: result?.durationMs ?? 0,
      summary: result ? `${result.summary}\n${result.stderr.trim().split(/\r?\n/).slice(-5).join("\n")}`.trim() : done.status
    };
  }

  async stopOrphans(issueKey: string): Promise<number> {
    const pids = await findProcessesWithMarker(this.#options.bin, issueMarker(issueKey));
    await Promise.all(pids.map((pid) => killTree(pid)));
    return pids.length;
  }

  async sweepStale(): Promise<number> {
    return (await this.#supervisor.sweepStaleSessions("night-medic restarted; the previous process died")).length;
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
