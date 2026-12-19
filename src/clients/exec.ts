import { execFile, spawn } from "node:child_process";
import { dirname, join } from "node:path";

export interface ExecOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  /** Variables added on top of the parent's environment. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

/** Runs one program with an argument array. Never through a shell, so it behaves the same on Windows and elsewhere. */
export type Exec = (command: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>;

const MAX_CAPTURE = 256 * 1024;

const keepTail = (text: string): string => (text.length > MAX_CAPTURE ? text.slice(-MAX_CAPTURE) : text);

/** Absolute path of a Windows system tool, so it is never looked up through PATH. */
export function windowsSystemTool(relativePath: string): string {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", relativePath);
}

/** Kills a process and its children. On Windows `child.kill()` leaves grandchildren running, so use taskkill /T. */
export function killTree(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    return Promise.resolve();
  }
  return new Promise((resolveKill) => {
    execFile(windowsSystemTool("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolveKill());
  });
}

export const exec: Exec = (command, args, options) =>
  new Promise((resolveRun, rejectRun) => {
    const started = Date.now();
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout = keepTail(stdout + chunk)));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = keepTail(stderr + chunk)));
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            if (child.pid !== undefined) void killTree(child.pid);
          }, options.timeoutMs);
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      rejectRun(error);
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      resolveRun({ code, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
  });

/**
 * npm's own CLI script. Running `node npm-cli.js ...` avoids spawning `npm.cmd`, which Node refuses to start
 * without a shell on Windows. Under `npm run`, npm_execpath already points at it.
 */
export function npmCliPath(): string {
  const fromNpm = process.env.npm_execpath;
  if (fromNpm && /npm-cli\.js$/.test(fromNpm)) return fromNpm;
  return join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
}

/** The last few lines of a command's output, for logs and PR bodies. */
export function tail(text: string, lines = 15): string {
  return text.trim().split(/\r?\n/).slice(-lines).join("\n");
}
