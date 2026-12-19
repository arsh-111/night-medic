import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Exec, ExecOptions } from "../clients/exec.ts";
import { tempDir } from "../test-support/fakes.ts";
import { TargetChecks } from "./checks.ts";

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: ExecOptions;
}

/** An Exec that records calls. `missing` programs fail to spawn; `failing` ones exit 1. */
function fakeExec(missing: string[] = [], failing: string[] = []): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (command, args, options) => {
    calls.push({ command, args, options });
    if (missing.includes(command)) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
    const code = failing.includes(command) ? 1 : 0;
    return { code, stdout: "", stderr: code ? "SyntaxError: invalid syntax" : "", timedOut: false, durationMs: 1 };
  };
  return { exec, calls };
}

function repo(files: Record<string, string> = {}): string {
  const dir = tempDir();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

describe("target checks fallback", () => {
  it("compiles a Python file and runs ruff when it is installed, leaving no cache in the repo", async () => {
    const { exec, calls } = fakeExec();
    const results = await new TargetChecks(exec, repo(), { pythonBin: "py", ruffBin: "ruff" }).run("backend/app/build.py");
    assert.deepEqual(results.map((result) => [result.name, result.ok]), [["python -m py_compile backend/app/build.py", true], ["ruff check backend/app/build.py", true]]);
    assert.deepEqual(calls.map((call) => [call.command, ...call.args].join(" ")), ["py -m py_compile backend/app/build.py", "ruff --version", "ruff check --no-cache backend/app/build.py"]);
    assert.match(calls[0]?.options.env?.PYTHONPYCACHEPREFIX ?? "", /night-medic-pycache/);
  });

  it("skips ruff when it is not installed, and reports a compile failure", async () => {
    const { exec } = fakeExec(["ruff"], ["python"]);
    const results = await new TargetChecks(exec, repo()).run("backend/a.py");
    assert.equal(results.length, 1);
    assert.equal(results[0]?.ok, false);
    assert.match(results[0]?.summary ?? "", /exit 1\nSyntaxError/);
  });

  it("runs no check for a file type with no applicable check (unverified)", async () => {
    const { exec, calls } = fakeExec();
    assert.deepEqual(await new TargetChecks(exec, repo()).run("docs/guide.md"), []);
    assert.equal(calls.length, 0);
  });

  it("uses the fallback when the file's npm package has no checks", async () => {
    const dir = repo({ "package.json": JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } }) });
    const { exec, calls } = fakeExec();
    assert.equal((await new TargetChecks(exec, dir).run("tools/x.py")).length, 2);
    assert.deepEqual(await new TargetChecks(exec, dir).run("tools/x.ts"), []);
    assert.equal(calls.some((call) => call.command === process.execPath), false, "no npm install for a package with nothing to run");
  });

  it("prefers the package's own checks when it has them", async () => {
    const dir = repo({ "frontend/package.json": JSON.stringify({ scripts: {} }), "frontend/tsconfig.json": "{}", "frontend/node_modules/.keep": "" });
    const { exec, calls } = fakeExec();
    const results = await new TargetChecks(exec, dir).run("frontend/src/app.ts");
    assert.deepEqual(results.map((result) => result.name), ["tsc --noEmit -p . (frontend)"]);
    assert.equal(calls[0]?.command, process.execPath);
  });

  it("lets a missing Python surface as a spawn error, which the circuit breaker treats as infrastructure", async () => {
    const { exec } = fakeExec(["python"]);
    await assert.rejects(new TargetChecks(exec, repo()).run("a.py"), /spawn python ENOENT/);
  });
});
