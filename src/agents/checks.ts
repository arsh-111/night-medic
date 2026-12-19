import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { npmCliPath, tail, type Exec } from "../clients/exec.ts";
import type { CheckResult } from "../state/ledger.ts";
import type { CheckRunner } from "./context.ts";

const CHECK_TIMEOUT_MS = 10 * 60_000;
const NPM_DEFAULT_TEST = /no test specified/;

/** The nearest folder (relative to the repo root, forward slashes) above `file` that has a package.json, or undefined. */
export function findPackageDir(repoPath: string, file: string, exists: (path: string) => boolean = existsSync): string | undefined {
  let dir = posix.dirname(file.replace(/\\/g, "/"));
  for (;;) {
    const relative = dir === "." ? "" : dir;
    if (exists(join(repoPath, relative, "package.json"))) return relative;
    if (relative === "") return undefined;
    dir = posix.dirname(dir);
  }
}

interface PlannedCheck {
  readonly name: string;
  readonly args: readonly string[];
}

/** Which checks to run in a package folder: tsc when it has a tsconfig.json, and its lint and test scripts when they exist. */
export function planChecks(scripts: Readonly<Record<string, string>>, hasTsconfig: boolean, label: string): PlannedCheck[] {
  const checks: PlannedCheck[] = [];
  if (hasTsconfig) checks.push({ name: `tsc --noEmit -p . (${label})`, args: ["exec", "--no", "--", "tsc", "--noEmit", "-p", "."] });
  if (scripts.lint) checks.push({ name: `npm run lint (${label})`, args: ["run", "lint"] });
  if (scripts.test && !NPM_DEFAULT_TEST.test(scripts.test)) checks.push({ name: `npm test (${label})`, args: ["test"] });
  return checks;
}

export interface TargetChecksOptions {
  /** Python interpreter for the .py fallback (default `python`). */
  readonly pythonBin?: string;
  /** Ruff executable, used for .py files when it is installed (default `ruff`). */
  readonly ruffBin?: string;
}

const CHECK_ENV = { CI: "true", FORCE_COLOR: "0" };

/**
 * Gatekeeper's checks: the target repository's own type check, lint and tests, run with npm's CLI script (no shell, no .cmd).
 * When none applies to the changed file, a fallback runs instead: `python -m py_compile` (and `ruff check` when installed) for
 * .py files. Any other file with no applicable check gets no checks, and the Gatekeeper marks the fix "unverified".
 */
export class TargetChecks implements CheckRunner {
  readonly #exec: Exec;
  readonly #repoPath: string;
  readonly #pythonBin: string;
  readonly #ruffBin: string;

  constructor(exec: Exec, repoPath: string, options: TargetChecksOptions = {}) {
    this.#exec = exec;
    this.#repoPath = repoPath;
    this.#pythonBin = options.pythonBin ?? "python";
    this.#ruffBin = options.ruffBin ?? "ruff";
  }

  async #check(name: string, command: string, args: readonly string[], cwd: string, env: Record<string, string> = {}): Promise<CheckResult> {
    const result = await this.#exec(command, args, { cwd, timeoutMs: CHECK_TIMEOUT_MS, env: { ...CHECK_ENV, ...env } });
    const ok = result.code === 0 && !result.timedOut;
    const output = tail(`${result.stdout}\n${result.stderr}`, ok ? 3 : 15);
    return { name, ok, summary: result.timedOut ? "timed out after 10 minutes" : `exit ${result.code}${output ? `\n${output}` : ""}` };
  }

  #npm(name: string, args: readonly string[], cwd: string): Promise<CheckResult> {
    return this.#check(name, process.execPath, [npmCliPath(), ...args], cwd);
  }

  async run(file: string): Promise<CheckResult[]> {
    return (await this.#packageChecks(file)) ?? (await this.#fallback(file));
  }

  /** The package's own checks, or undefined when the file is in no npm package or the package has none. */
  async #packageChecks(file: string): Promise<CheckResult[] | undefined> {
    const packageDir = findPackageDir(this.#repoPath, file);
    if (packageDir === undefined) return undefined;
    const cwd = join(this.#repoPath, packageDir);
    const label = packageDir || "root";
    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const planned = planChecks(manifest.scripts ?? {}, existsSync(join(cwd, "tsconfig.json")), label);
    if (planned.length === 0) return undefined;
    const results: CheckResult[] = [];
    if (!existsSync(join(cwd, "node_modules"))) {
      const command = existsSync(join(cwd, "package-lock.json")) ? "ci" : "install";
      const install = await this.#npm(`npm ${command} (${label})`, [command, "--no-audit", "--no-fund"], cwd);
      results.push(install);
      if (!install.ok) return results;
    }
    for (const check of planned) results.push(await this.#npm(check.name, check.args, cwd));
    return results;
  }

  /** Fallback when no package check applies: compile (and lint, with ruff) a Python file. Other files get none: unverified. */
  async #fallback(file: string): Promise<CheckResult[]> {
    if (!isPythonFile(file)) return [];
    // Bytecode goes to a temp folder, and ruff keeps no cache, so the checks leave nothing behind in the target repo.
    const pycache = { PYTHONPYCACHEPREFIX: join(tmpdir(), "night-medic-pycache") };
    const results = [await this.#check(`python -m py_compile ${file}`, this.#pythonBin, ["-m", "py_compile", file], this.#repoPath, pycache)];
    if (await this.#ruffInstalled()) results.push(await this.#check(`ruff check ${file}`, this.#ruffBin, ["check", "--no-cache", file], this.#repoPath));
    return results;
  }

  async #ruffInstalled(): Promise<boolean> {
    try {
      return (await this.#exec(this.#ruffBin, ["--version"], { cwd: this.#repoPath, timeoutMs: 30_000 })).code === 0;
    } catch {
      return false; // not installed: spawning it fails
    }
  }
}

export const isPythonFile = (file: string): boolean => file.toLowerCase().endsWith(".py");
