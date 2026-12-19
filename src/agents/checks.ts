import { existsSync, readFileSync } from "node:fs";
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

/** Gatekeeper's checks: the target repository's own type check, lint and tests, run with npm's CLI script (no shell, no .cmd). */
export class TargetChecks implements CheckRunner {
  readonly #exec: Exec;
  readonly #repoPath: string;

  constructor(exec: Exec, repoPath: string) {
    this.#exec = exec;
    this.#repoPath = repoPath;
  }

  async #npm(name: string, args: readonly string[], cwd: string): Promise<CheckResult> {
    const result = await this.#exec(process.execPath, [npmCliPath(), ...args], { cwd, timeoutMs: CHECK_TIMEOUT_MS, env: { CI: "true", FORCE_COLOR: "0" } });
    const ok = result.code === 0 && !result.timedOut;
    const output = tail(`${result.stdout}\n${result.stderr}`, ok ? 3 : 15);
    return { name, ok, summary: result.timedOut ? "timed out after 10 minutes" : `exit ${result.code}${output ? `\n${output}` : ""}` };
  }

  async run(file: string): Promise<CheckResult[]> {
    const packageDir = findPackageDir(this.#repoPath, file);
    if (packageDir === undefined) return [];
    const cwd = join(this.#repoPath, packageDir);
    const label = packageDir || "root";
    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const results: CheckResult[] = [];
    if (!existsSync(join(cwd, "node_modules"))) {
      const command = existsSync(join(cwd, "package-lock.json")) ? "ci" : "install";
      const install = await this.#npm(`npm ${command} (${label})`, [command, "--no-audit", "--no-fund"], cwd);
      results.push(install);
      if (!install.ok) return results;
    }
    for (const check of planChecks(manifest.scripts ?? {}, existsSync(join(cwd, "tsconfig.json")), label)) {
      results.push(await this.#npm(check.name, check.args, cwd));
    }
    return results;
  }
}
