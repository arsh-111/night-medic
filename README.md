# Night Medic

An overnight crew of AI agents, built on [Omega](https://github.com/future-agi/omega), that fixes SonarQube issues in a target GitHub repository (JanVaani) and opens one pull request per fix. You review and merge them in the morning.

It is built to run unattended for 6+ hours. Progress is saved after every stage, so a restarted process carries on where the last one stopped. It never repeats finished work and never opens a second branch or PR for the same issue.

## Agents and hand-offs

| Agent | Role | Hands off to |
|---|---|---|
| **Scout** | Every `CYCLE_MINUTES`, fetches open SonarQube issues. Also re-checks merged PRs and marks an issue `confirmed` once SonarQube shows it closed. | Triage |
| **Triage** | Keeps INFO/MINOR/MAJOR issues in one file that were never seen before. Sends risky rules straight to a human. Queues the rest within the night limit. | Fixer (via the ledger) |
| **Fixer** | Checks out and pulls `BASE_BRANCH`, creates `night-medic/<key>`, discards leftovers from an interrupted attempt, then runs Tirion headless (10 minute limit). | Gatekeeper |
| **Gatekeeper** | Scope check (only the issue's file changed), the target's own checks (or a fallback), then commit, push and a PR labelled `night-shift`. With `SONAR_PR_ANALYSIS=true`: a draft PR, then waits for the quality gate. At most 2 retries. | Reporter |
| **Reporter** | Writes `runs/morning-report-<night>.md` after every cycle, at shutdown and on `npm run report`. Optionally posts its top line to Discord. | you |

## Architecture

```mermaid
flowchart TD
  W[Watchdog<br/>npm run start] -->|spawns, restarts on crash| C[Crew process]
  C --> S{{Omega durable-task schedule<br/>interval = CYCLE_MINUTES}}
  S -->|cycle due| CW

  subgraph CW[Cycle workflow · Omega defineWorkflow]
    direction LR
    CM[Scout: confirm merged] --> SC[Scout: fetch issues] --> TR[Triage]
  end

  TR -->|risky rule| NH[needs_human]
  TR --> L[(state/issues/&lt;key&gt;.json<br/>ledger)]
  L --> G{night limit /<br/>circuit breaker}
  G --> IW

  subgraph IW[Issue workflow per issue · checkpoint after every step]
    direction LR
    PB[Fixer: prepare branch] --> FX[Fixer: Tirion headless<br/>Omega SubagentSupervisor] --> CK[Gatekeeper: scope + checks] --> PU[Gatekeeper: commit, push, PR] --> AG[Gatekeeper: quality gate]
  end

  IW -->|workflow.checkpointed| CP[(state/checkpoints/&lt;key&gt;.json)]
  IW --> GH[GitHub REST + GraphQL]
  SC --> SQ[SonarQube Cloud API]
  CM --> SQ
  L --> R[Reporter] --> MR[runs/morning-report-*.md] -.-> DC[Discord, optional]
  C --> LOG[runs/run-&lt;date&gt;.jsonl]
```

## Omega features used

All from `@future-agi/omega-core` 1.5.0.

| Feature | Cookbook recipe | How Night Medic uses it |
|---|---|---|
| Crash-safe workflow checkpoints | [39 · crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow) | Each issue attempt is a `defineWorkflow` of `toolStep`s run by `AgentWorkflowRunner`. `onEvent` writes every `workflow.checkpointed` to disk (temp file, then rename) before the next step starts. A restart calls `runner.resume(workflow, { input }, { checkpoint })`. |
| Schedule | [41 · nightly scheduled agent](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent) + the "Schedule a nightly agent" guide | An `OmegaDurableTaskSchedule` with `cadence: "interval"`, planned by `runDueOmegaDurableTaskSchedules`. `lastRunAt` moves forward only after a cycle finishes, so a cycle a crash cut short runs again. |
| Subagent worker for Tirion | [52 · supervise CLI subagents](https://github.com/future-agi/omega/tree/main/examples/cookbook/52-supervise-cli-subagents) | `createShellSubagentProfile` + `LocalSandbox({ inheritEnv: false })` (tokens never reach Tirion), recorded by `SubagentSupervisor` in a `FileSubagentSessionStore` with a fixed `supervisorId`. `sweepStaleSessions()` runs at startup. |

No LLM runs inside Night Medic itself: every workflow step is a tool step, and Tirion does the coding.

## Stage machine

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> fixing
  fixing --> fixed
  fixed --> checking
  checking --> pr_opened
  pr_opened --> confirmed: merged, SonarQube shows closed
  fixing --> queued: retry (30 s, then 2 min)
  fixed --> queued: retry
  checking --> queued: retry
  queued --> needs_human
  fixing --> needs_human
  fixed --> needs_human
  checking --> needs_human
  pr_opened --> needs_human
  fixing --> failed
  checking --> failed
  confirmed --> [*]
  needs_human --> [*]
  failed --> [*]
```

Every change is checked against the allowed transitions and saved atomically, with a history entry. Every step is also one JSON line in `runs/run-<date>.jsonl` (`ts`, `agent`, `issueKey`, `stage`, `event`, `result`, `durationMs`), plus `process_start`, `crash_recovery`, `resume`, `cycle_paused`, `night_limit` and `shutdown`. Token values and the Discord webhook are redacted from every line.

### After a crash

| Stopped during | On restart |
|---|---|
| Scout / Triage | The cycle is still pending and runs again (no side effects). |
| Queued, never started | Worked normally. Not logged as interrupted; no attempt counted. |
| Prepare branch | Runs again: checkout base, pull, reset the local branch. A branch already on the remote is never overwritten (needs_human). |
| Tirion (fixing) | A leftover `tirion.exe` for the issue is killed. Uncommitted edits on the issue's branch are discarded (`git reset`, `git checkout -- .`, `git clean -fd`, inside the target repo only) and logged as "discarded partial edits from interrupted attempt". Tirion runs again. |
| Checks | Run again (they only read files). |
| Commit / push / PR | Each part checks first: an existing `fix(sonar):` commit, a remote branch at our commit and an existing PR are all reused, never duplicated. |
| Quality gate wait | Polling resumes with the original deadline. |

## Safety rules

- **Never pushes to or merges into `BASE_BRANCH`.** Git writes refuse any branch outside `night-medic/`, and pushes never force.
- **Risky rules go to humans.** Rules listed in [`config/rules.json`](config/rules.json) go straight to needs_human with "security-sensitive, needs review" and are never fixed: every `pythonsecurity:`, `javasecurity:`, `jssecurity:`, `tssecurity:` and `docker:` rule, plus `python:S2068` and `typescript:S2068`. Edit the file to change the list.
- **Scope check.** If the change touches any file other than the issue's file, it is discarded and the issue needs a human.
- **No fix is called verified with 0 checks.** The Gatekeeper runs the package's own `tsc --noEmit -p .`, `lint` and `test`. When none applies, a `.py` file gets `python -m py_compile` (plus `ruff check` if ruff is installed). Any other file is marked **unverified** in the PR body and the morning report.
- **Circuit breaker.** A failure in our own setup (session store, Tirion missing, sign-in, git, network, HTTP 401/403/5xx), or the same error on 3 issues in a row, pauses the cycle as "paused: infrastructure error". No attempts are spent and no issue is marked needs_human; the cycle runs again at the next scheduled time.
- **Night limit.** `MAX_FIXES_PER_NIGHT` caps fixes *started* per night (12:00 to 12:00 local time). The count comes from saved history, so restarts don't reset it. When the limit is hit, the log says "night limit reached" and the remaining issues wait for the next night. Fixes already started may finish their retries.
- **Backoff.** A failed attempt waits 30 s, then 2 min, before its retry; the crew works on other issues meanwhile.

## A note on SonarQube's free plan

The free SonarQube Cloud plan analyses only merged code on the main branch, not pull requests. So Night Medic runs the target's own checks **before** opening a PR, and SonarQube confirms the fix only **after** you merge: on the next cycle, Scout sees the merged PR and marks the issue `confirmed` once SonarQube reports it closed. Set `SONAR_PR_ANALYSIS=true` only on a plan with PR analysis. PRs then open as drafts and are marked ready (GitHub GraphQL `markPullRequestReadyForReview`) once their quality gate is OK.

## Setup on Windows

1. Install **Node.js 22.18+**, **Git**, **Tirion**, and **Python** if the target has Python code (ruff is optional). Check that `tirion --version` works in PowerShell.
2. Clone the target repo into a folder used **only** by Night Medic. It discards uncommitted changes on its own branches, and it refuses to start if the checkout has uncommitted work on another branch. Run `npm ci` in `frontend/` once.
3. In this folder:
   ```powershell
   npm.cmd install
   Copy-Item .env.example .env
   notepad .env
   ```
   If PowerShell blocks `npm` ("running scripts is disabled"), use `npm.cmd` as shown.
4. Fill in `.env`:

   | Key | Meaning |
   |---|---|
   | `SONAR_TOKEN` | SonarQube Cloud user token |
   | `GITHUB_TOKEN` | Fine-grained token for the target repo: Contents, Pull requests and Issues read/write |
   | `SONAR_PROJECT_KEY` | e.g. `myorg_JanVaani` |
   | `TARGET_REPO` | `owner/JanVaani` or its GitHub URL |
   | `TARGET_REPO_PATH` | Absolute path of the dedicated clone |
   | `BASE_BRANCH` | e.g. `main` |
   | `SONAR_PR_ANALYSIS` | `true` only if your Sonar plan analyses PRs |
   | `MAX_FIXES_PER_NIGHT` | e.g. `10` |
   | `CYCLE_MINUTES` | e.g. `30` |
   | `DISCORD_WEBHOOK_URL` | Optional: posts the report's top line at the end of the night and on `npm run report` |

   Other optional keys: `REPORT_URL_BASE` (where `runs/` is published, for the Discord link), `TIRION_BIN`, `TIRION_ACCESS` (default `auto`), `TIRION_PASS_ENV` (extra variables Tirion needs), `GATE_TIMEOUT_MINUTES` (default 60), `PYTHON_BIN` (default `python`) and `RUFF_BIN` (default `ruff`).

## Running

```powershell
npm.cmd run dry-run                    # everything except push and PR; separate state in state/dry-run/
npm.cmd run dry-run -- --max-issues 1  # the same, on exactly one issue
npm.cmd run once                       # one cycle, at most one issue, for real
npm.cmd run start                      # the overnight crew (with a watchdog); Ctrl+C to stop
npm.cmd run report                     # write runs/morning-report-<night>.md now (add a date to pick a night)
npm.cmd run requeue -- [--dry-run] [--limit N] [keys]  # put back issues an infrastructure error marked needs_human
npm.cmd test                           # unit tests (git, GitHub, Sonar and Tirion are faked)
npm.cmd run typecheck
```

The morning report opens with one line: *"Good morning. While you slept: X fixed, Y PRs waiting for you, Z need a human, N crashes recovered."* Then come: what went wrong; PRs to review (checks run, verified or unverified); needs a human (with reasons); failures; crashes and resumes ("03:12 stopped, 03:13 resumed issue X at step fix"); SonarQube confirmations; total runtime and Tirion time per fix.

The run logs and reports in `runs/` are committed with the repo; `.env`, `state/`, `node_modules/`, `vendor/` and `dist/` are not.

## The pull-the-plug test

1. Run `npm.cmd run once` and wait for the log to show `tirion_start` for an issue.
2. Kill the process tree: end **Node.js JavaScript Runtime** in Task Manager, or run `Stop-Process -Name node -Force`. You can also just pull the power.
3. Run `npm.cmd run once` again.
4. In `runs/run-<date>.jsonl` you should see a new `process_start`, then `crash_recovery` and `resume` (with `"step":"fix"`) for that issue, `orphan_stopped` if Tirion was still alive, and `discarded_partial_edits` if it had already edited files. `prepare_branch` does not run again.
5. On GitHub there is exactly **one** branch `night-medic/<key>` and at most **one** PR for it.
6. Repeat the test while the PR is being opened (after the `push` log line). On restart the existing PR is reused (`existing PR #n reused`).
7. `npm.cmd run report` shows the crash under "Crashes and resumes" and counts it in the top line.

With `npm.cmd run start`, the watchdog restarts a crashed crew by itself and logs `restart`.

## Lessons from the first runs

- **The subagent-session bug.** The first dry run marked 50 issues needs_human without Tirion ever running. We had started Tirion with an empty Omega `task`, because the prompt goes in `--prompt`. Omega saved that session record, then refused to load any record with an empty `task`, so every later start failed within about 20 ms. The fix: a one-line non-empty `task` plus `stdin: ""`. Before every cycle, Night Medic also checks that Omega can read the session store; if it can't, the file is backed up as `subagent-sessions.json.bak-<timestamp>` and a fresh store is started.
- **The circuit breaker.** The same bug showed that a setup fault looked exactly like a bad fix: each issue burned its 3 attempts on it. Failures are now classified first. Our own setup errors, or the same error on 3 issues in a row, pause the cycle without spending attempts, and the pause shows in the log and the report. `npm run requeue` repairs issues an earlier infrastructure fault pushed to needs_human.
- **Other lessons:** the night limit counted queued issues, not started ones, so a restart could keep working a large backlog (now: fixes started, from saved history). A Python fix "passed" with 0 checks (now: a compile/lint fallback, otherwise "unverified"). And issues that never started were logged as interrupted after a restart (now: only issues that were mid-work).
