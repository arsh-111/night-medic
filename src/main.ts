import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CrewContext } from "./agents/context.ts";
import { CircuitBreaker, DEFAULT_RETRY_DELAYS_MS } from "./agents/breaker.ts";
import { TargetChecks } from "./agents/checks.ts";
import { Crew } from "./agents/crew.ts";
import { notifyMorningReport, writeMorningReport, type WrittenReport } from "./agents/reporter.ts";
import { exec } from "./clients/exec.ts";
import { BRANCH_PREFIX, GitClient } from "./clients/git.ts";
import { GitHubClient } from "./clients/github.ts";
import { SonarClient } from "./clients/sonar.ts";
import { TirionAgent } from "./clients/tirion.ts";
import { ConfigError, createRedactor, loadConfig, type Config } from "./config.ts";
import { RunLog } from "./log.ts";
import { loadRiskyRules } from "./rules.ts";
import { CheckpointStore } from "./state/checkpoints.ts";
import { Ledger } from "./state/ledger.ts";
import { requeueInfrastructureFailures } from "./state/requeue.ts";
import { CycleSchedule } from "./state/schedule.ts";
import { nightIdFor, sleep } from "./time.ts";

type Mode = "start" | "crew" | "once" | "dry-run" | "report" | "requeue";

const ROOT = resolve(import.meta.dirname, "..");
const RUNS_DIR = join(ROOT, "runs");

function stateDir(dryRun: boolean): string {
  return join(ROOT, "state", ...(dryRun ? ["dry-run"] : []));
}

function loadEnv(): void {
  const file = join(ROOT, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Refuses to run on a checkout with someone's uncommitted work: Night Medic discards changes on its own branches. */
async function assertSafeCheckout(git: GitClient, config: Config): Promise<void> {
  if (!existsSync(join(config.targetRepoPath, ".git"))) throw new ConfigError(`TARGET_REPO_PATH is not a git checkout: ${config.targetRepoPath}`);
  const branch = await git.currentBranch();
  const changed = await git.changedFiles();
  if (changed.length > 0 && !branch.startsWith(BRANCH_PREFIX)) {
    throw new ConfigError(`TARGET_REPO_PATH has uncommitted changes on "${branch}" (${changed.slice(0, 3).join(", ")}). Use a dedicated clone for Night Medic.`);
  }
}

/** `--max-issues N` (dry run): work at most N issues. Without it, no limit beyond MAX_FIXES_PER_NIGHT. */
function maxIssuesArg(argv: readonly string[]): number {
  const index = argv.indexOf("--max-issues");
  if (index === -1) return Number.POSITIVE_INFINITY;
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value <= 0) throw new ConfigError(`--max-issues needs a positive whole number, got "${argv[index + 1] ?? ""}"`);
  return value;
}

async function runCrew(mode: "crew" | "once" | "dry-run"): Promise<void> {
  loadEnv();
  const config = loadConfig(process.env);
  const dryRun = mode === "dry-run";
  const dir = stateDir(dryRun);
  const redact = createRedactor([config.sonarToken, config.githubToken, config.discordWebhookUrl ?? ""]);
  const log = new RunLog(RUNS_DIR, redact);
  const ledger = new Ledger(join(dir, "issues"));
  const riskyRules = loadRiskyRules();
  const stop = new AbortController();
  const tirion = new TirionAgent({
    repoPath: config.targetRepoPath,
    sessionStorePath: join(dir, "subagent-sessions.json"),
    bin: config.tirionBin,
    access: config.tirionAccess,
    passEnv: config.tirionPassEnv,
    onWarning: (message) => log.write({ agent: "crew", event: "warning", result: "session store", detail: message })
  });
  const git = new GitClient(exec, config.targetRepoPath, config.baseBranch, config.githubToken);
  const ctx: CrewContext = {
    settings: {
      repoPath: config.targetRepoPath,
      baseBranch: config.baseBranch,
      sonarProjectKey: config.sonarProjectKey,
      sonarPrAnalysis: config.sonarPrAnalysis,
      maxFixesPerNight: config.maxFixesPerNight,
      gateTimeoutMinutes: config.gateTimeoutMinutes,
      dryRun,
      maxAttempts: 3,
      gatePollMs: 60_000,
      retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
      riskyRules
    },
    ledger,
    checkpoints: new CheckpointStore(join(dir, "checkpoints")),
    log,
    git,
    github: new GitHubClient(config.githubToken, config.targetRepo),
    sonar: new SonarClient(config.sonarToken, config.sonarProjectKey),
    codingAgent: tirion,
    checks: new TargetChecks(exec, config.targetRepoPath, { pythonBin: config.pythonBin, ruffBin: config.ruffBin }),
    breaker: new CircuitBreaker(),
    now: () => new Date(),
    sleep: (ms) => sleep(ms, stop.signal)
  };
  const report = (nightId?: string): WrittenReport | undefined => {
    try {
      return writeMorningReport({ ledger, runsDir: RUNS_DIR, log, dryRun }, nightId);
    } catch (error) {
      log.write({ agent: "reporter", event: "report_error", result: "error", detail: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  };
  // The end of a night: the overnight crew posts the final report (Discord, when configured). Test modes do not post.
  const endOfNight = async (nightId?: string): Promise<void> => {
    const written = report(nightId);
    if (written && mode === "crew") await notifyMorningReport(written, { webhookUrl: config.discordWebhookUrl, reportUrlBase: config.reportUrlBase, log });
  };
  let currentNight = nightIdFor(new Date());
  const afterCycle = (): void => {
    const night = nightIdFor(new Date());
    if (night === currentNight) {
      report();
      return;
    }
    const finished = currentNight;
    currentNight = night;
    void endOfNight(finished);
  };
  const fatal = (kind: string) => (error: unknown) => {
    log.write({ agent: "crew", event: "crash", result: kind, detail: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    report();
    process.exit(1);
  };
  process.on("uncaughtException", fatal("uncaughtException"));
  process.on("unhandledRejection", fatal("unhandledRejection"));
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
    process.on(signal, () => {
      log.write({ agent: "crew", event: "shutdown", result: signal });
      stop.abort();
      void endOfNight().finally(() => process.exit(130));
    });
  }

  log.write({ agent: "crew", event: "process_start", result: mode, detail: `pid ${process.pid}${process.env.NIGHT_MEDIC_RESTART ? `, restart ${process.env.NIGHT_MEDIC_RESTART}` : ""}` });
  await assertSafeCheckout(git, config);
  await tirion.prepare();
  const swept = await tirion.sweepStale();
  if (swept > 0) log.write({ agent: "crew", event: "stale_sessions_swept", result: `${swept} stale Tirion session(s) marked failed` });

  const crew = new Crew(ctx);
  try {
    if (mode === "crew") {
      await crew.recoverUnfinished();
      report();
      await crew.runForever(new CycleSchedule(dir, config.cycleMinutes), stop.signal, afterCycle);
    } else {
      const limit = mode === "once" ? 1 : maxIssuesArg(process.argv);
      const recovered = await crew.recoverUnfinished(limit);
      if (!recovered.paused && recovered.processed < limit) await crew.runCycle(limit - recovered.processed);
    }
  } finally {
    await endOfNight();
    tirion.dispose();
    log.write({ agent: "crew", event: "shutdown", result: "finished" });
  }
}

/**
 * `npm run start`: a small watchdog that runs the crew in a child process and starts it again if it dies, so one crash does not
 * end the night. The child resumes from saved progress on every start.
 */
async function watchdog(): Promise<void> {
  loadEnv();
  const redact = createRedactor([process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? ""]);
  const log = new RunLog(RUNS_DIR, redact);
  let stopping = false;
  let child: ReturnType<typeof spawn> | undefined;
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
    process.on(signal, () => {
      stopping = true;
      child?.kill(signal);
    });
  }
  for (let restarts = 0; !stopping; restarts += 1) {
    const started = Date.now();
    const env = { ...process.env, ...(restarts > 0 ? { NIGHT_MEDIC_RESTART: String(restarts) } : {}) };
    child = spawn(process.execPath, [import.meta.filename, "crew"], { stdio: "inherit", env, windowsHide: true });
    const code = await new Promise<number | null>((resolveExit) => child?.once("exit", (exitCode) => resolveExit(exitCode)));
    if (stopping || code === 0 || code === 130) break;
    if (code === 2) {
      log.write({ agent: "watchdog", event: "stop", result: "configuration error; not restarting" });
      process.exitCode = 2;
      break;
    }
    // Back off when it dies quickly, so a persistent fault does not spin.
    const delayMs = Date.now() - started < 60_000 ? Math.min(5 * 60_000, 15_000 * 2 ** Math.min(restarts, 4)) : 15_000;
    log.write({ agent: "watchdog", event: "restart", result: `crew exited with code ${code}; restarting in ${Math.round(delayMs / 1000)}s` });
    await sleep(delayMs);
  }
}

/** `npm run requeue -- [--dry-run] [--limit N] [issue keys...]`: put back issues an infrastructure fault marked needs_human. */
function requeue(args: readonly string[]): void {
  loadEnv();
  const dryRun = args.includes("--dry-run");
  const limitAt = args.indexOf("--limit");
  const limit = limitAt === -1 ? Number.POSITIVE_INFINITY : Number(args[limitAt + 1]);
  if (!(limit > 0)) throw new ConfigError(`--limit needs a positive number, got "${args[limitAt + 1] ?? ""}"`);
  const keys = args.filter((arg, index) => !arg.startsWith("--") && (limitAt === -1 || index !== limitAt + 1));
  const log = new RunLog(RUNS_DIR, createRedactor([process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? ""]));
  const requeued = requeueInfrastructureFailures(new Ledger(join(stateDir(dryRun), "issues")), { keys, limit });
  for (const key of requeued) log.write({ agent: "crew", event: "requeued", issueKey: key, stage: "queued", result: "was needs_human because of an infrastructure error" });
  console.log(`Requeued ${requeued.length} issue(s)${dryRun ? " in the dry-run state" : ""}.`);
}

/** `npm run report -- [--dry-run] [YYYY-MM-DD]`: write the morning report now, and post it to Discord when configured. */
async function reportCommand(args: readonly string[]): Promise<void> {
  loadEnv();
  const dryRun = args.includes("--dry-run");
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL?.trim() || undefined;
  const log = new RunLog(RUNS_DIR, createRedactor([process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? "", webhookUrl ?? ""]), { echo: false });
  const written = writeMorningReport({ ledger: new Ledger(join(stateDir(dryRun), "issues")), runsDir: RUNS_DIR, dryRun }, args.find((arg) => /^\d{4}-\d{2}-\d{2}$/.test(arg)));
  console.log(`${written.topLine}\nWrote ${written.path}`);
  if (!dryRun && (await notifyMorningReport(written, { webhookUrl, reportUrlBase: process.env.REPORT_URL_BASE?.trim() || undefined, log }))) console.log("Posted to Discord.");
}

async function main(): Promise<void> {
  const mode = (process.argv[2] ?? "start") as Mode;
  try {
    if (mode === "start") await watchdog();
    else if (mode === "report") {
      await reportCommand(process.argv.slice(3));
    } else if (mode === "requeue") requeue(process.argv.slice(3));
    else if (mode === "crew" || mode === "once" || mode === "dry-run") await runCrew(mode);
    else throw new ConfigError(`Unknown mode "${mode}". Use start, once, dry-run, report or requeue.`);
  } catch (error) {
    const redact = createRedactor([process.env.SONAR_TOKEN ?? "", process.env.GITHUB_TOKEN ?? ""]);
    console.error(redact(error instanceof Error ? error.message : String(error)));
    process.exit(error instanceof ConfigError ? 2 : 1);
  }
}

await main();
