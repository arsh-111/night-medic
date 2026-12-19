# Night Medic

An overnight crew of AI agents, built on [Omega](https://github.com/future-agi/omega), that fixes SonarQube issues in a target GitHub repository (JanVaani). Each fix becomes its own pull request. You review and merge them in the morning.

It is built to run unattended for 6+ hours and to survive crashes. Progress is saved after every stage, so a restarted process carries on where the last one stopped. It never repeats finished work and never opens a second branch or PR for the same issue.

## What the agents do

| Agent | Role |
|---|---|
| **Scout** | Every `CYCLE_MINUTES`, fetches open issues from SonarQube Cloud. It also re-checks issues whose PRs were merged and marks them `confirmed` once SonarQube shows them closed. |
| **Triage** | Keeps INFO, MINOR and MAJOR issues that sit in one file. It skips issue keys already processed and queues at most `MAX_FIXES_PER_NIGHT` per night. |
| **Fixer** | Checks out and pulls `BASE_BRANCH`, creates `night-medic/<issue-key>`, then runs Tirion headless with a 10-minute limit. |
| **Gatekeeper** | Checks that the diff touches only the issue's file. Runs the target's `tsc --noEmit -p .`, plus `lint` and `test` if they exist. Then commits `fix(sonar): <rule> <message>`, pushes, and opens a PR labelled `night-shift`. With `SONAR_PR_ANALYSIS=true` it opens a draft and waits for the quality gate. It allows at most 2 retries, then marks the issue `needs_human`. It never pushes to `BASE_BRANCH`. |
| **Reporter** | Writes `runs/morning-report-<night>.md` after every cycle, on shutdown, and on `npm run report`. |

## Architecture

```mermaid
flowchart TD
  W[Watchdog<br/>npm run start] -->|spawns, restarts on crash| C[Crew process]
  C --> S{{Omega durable-task schedule<br/>interval = CYCLE_MINUTES}}
  S -->|cycle due| CW

  subgraph CW[Cycle workflow · Omega defineWorkflow]
    direction LR
    CM[Scout: confirm merged] --> SC[Scout: fetch issues] --> TR[Triage: queue]
  end

  TR --> L[(state/issues/&lt;key&gt;.json<br/>ledger)]
  L --> IW

  subgraph IW[Issue workflow per issue · checkpoint after every step]
    direction LR
    PB[Fixer: prepare branch] --> FX[Fixer: Tirion headless<br/>Omega SubagentSupervisor] --> CK[Gatekeeper: scope + checks] --> PU[Gatekeeper: commit, push, PR] --> AG[Gatekeeper: quality gate]
  end

  IW -->|onEvent workflow.checkpointed| CP[(state/checkpoints/&lt;key&gt;.json)]
  IW --> GH[GitHub REST + GraphQL]
  SC --> SQ[SonarQube Cloud API]
  CM --> SQ
  L --> R[Reporter] --> MR[runs/morning-report-*.md]
  C --> LOG[runs/run-&lt;date&gt;.jsonl]
```

### How it uses Omega (all from `@future-agi/omega-core`)

- **Crash-safe workflow (cookbook 39):** Each issue attempt is a `defineWorkflow` of `toolStep`s run by `AgentWorkflowRunner`. The `onEvent` handler writes every `workflow.checkpointed` event to disk with a temp file and rename before the next step starts. On restart, `runner.resume(workflow, { input }, { checkpoint })` continues from the saved checkpoint.
- **Scheduling (cookbook 41 and the "Schedule a nightly agent" guide):** An `OmegaDurableTaskSchedule` with `cadence: "interval"` is planned by `runDueOmegaDurableTaskSchedules`. The due cycle is stored as pending, and `lastRunAt` moves forward only after the cycle finishes. A cycle a crash interrupted therefore runs again. Omega does not run a clock of its own, so the crew checks every 30 seconds whether a cycle is due.
- **Coding agent as a worker (cookbook 52):** Tirion runs through `createShellSubagentProfile` and a `LocalSandbox` with `inheritEnv: false`, so `SONAR_TOKEN` and `GITHUB_TOKEN` never reach it. Runs are recorded by a `SubagentSupervisor` backed by a `FileSubagentSessionStore` under a fixed `supervisorId`. At startup, `sweepStaleSessions()` marks runs left by a dead process as failed.

No LLM runs inside Night Medic itself. Every workflow step is a tool step, and Tirion does the coding with its own model settings.

## State and crash recovery

Each issue moves through `queued → fixing → fixed → checking → pr_opened → confirmed | needs_human | failed`. Every change is checked against the allowed transitions and saved atomically to `state/issues/<key>.json`, with a history entry.

| Killed during | On restart |
|---|---|
| Scout / Triage | The cycle is still pending and runs again. Fetching and triage have no side effects. |
| Prepare branch | Re-run: checkout base, pull, and reset the local branch to base. A branch already on the remote is never overwritten; the issue becomes `needs_human`. |
| Tirion (fixing) | A leftover `tirion.exe` for that issue is found by the `[night-medic:<key>]` marker in its command line and killed (`taskkill /T /F`). Half-done edits are discarded and Tirion runs again. |
| Checks | Re-run on the same working tree. Checks only read files. |
| Commit / push / PR | Each part checks first: an existing `fix(sonar):` commit is reused, a remote branch already at our commit is not pushed again, and an existing PR for the branch is reused rather than created twice. |
| Quality gate wait | Polling resumes with the original deadline (`GATE_TIMEOUT_MINUTES`, default 60). |
| Finished issues | Skipped. Triage never queues a key that has saved progress. |

Every step is one JSON line in `runs/run-<date>.jsonl`: `ts`, `agent`, `issueKey`, `stage`, `event`, `result`, `durationMs`. The log also records `process_start`, `crash`, `crash_recovery`, `resume`, `restart` and `shutdown`. Token values are redacted from every line.

## Setup on Windows

1. Install **Node.js 22.18+**, **Git** and **Tirion**. Check that `tirion --version` works in PowerShell.
2. Clone the target repo into a folder used **only** by Night Medic. It discards uncommitted changes on its own branches, and it refuses to start if the checkout has uncommitted work on another branch. Run `npm ci` in `frontend/` once, so checks don't need to install packages.
3. In this folder:
   ```powershell
   npm.cmd install
   Copy-Item .env.example .env
   notepad .env
   ```
   If PowerShell blocks `npm` ("running scripts is disabled"), use `npm.cmd` as shown, or run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
4. Fill in `.env`:

   | Key | Meaning |
   |---|---|
   | `SONAR_TOKEN` | SonarQube Cloud user token |
   | `GITHUB_TOKEN` | Fine-grained token for the target repo: Contents read/write, Pull requests read/write, Issues read/write (for labels) |
   | `SONAR_PROJECT_KEY` | e.g. `myorg_JanVaani` |
   | `TARGET_REPO` | `owner/JanVaani` or its GitHub URL |
   | `TARGET_REPO_PATH` | Absolute path of the dedicated clone |
   | `BASE_BRANCH` | e.g. `main` |
   | `SONAR_PR_ANALYSIS` | `true` if your Sonar plan analyses PRs, otherwise `false` |
   | `MAX_FIXES_PER_NIGHT` | e.g. `10` |
   | `CYCLE_MINUTES` | e.g. `30` |

   Optional keys: `TIRION_BIN` (default `tirion`), `TIRION_ACCESS` (default `auto`), `TIRION_PASS_ENV` (comma-separated extra variables Tirion needs, such as a provider API key variable), and `GATE_TIMEOUT_MINUTES` (default 60).

5. Create a `night-shift` label in the target repo. GitHub also creates it on first use.

## Running

```powershell
npm.cmd run dry-run   # everything except push and PR; separate state in state/dry-run/
npm.cmd run once      # one cycle, at most one issue, for real
npm.cmd run start     # the overnight crew; Ctrl+C to stop
npm.cmd run report    # write runs/morning-report-<night>.md now (add a date: npm.cmd run report -- 2026-12-19)
npm.cmd test          # unit tests (no network; git, GitHub, Sonar and Tirion are faked)
npm.cmd run typecheck
```

A "night" runs from 12:00 to 12:00 local time and is named after the evening it started.

## The pull-the-plug test

1. Run `npm.cmd run once`. Wait for the log to show `tirion_start` for an issue.
2. Kill the process tree: in Task Manager, end **Node.js JavaScript Runtime**, or run `Stop-Process -Name node -Force`. You can also just pull the power.
3. Run `npm.cmd run once` again.
4. Check `runs/run-<date>.jsonl`. It should show a new `process_start`, then `crash_recovery` and `resume` for the same issue key. The leftover Tirion is stopped (`orphan_stopped`), and the issue finishes from the `fix` step: `prepare_branch` does not run again.
5. On GitHub there is exactly **one** branch `night-medic/<key>` and at most **one** PR for it.
6. Repeat the test while the PR is being opened (after the `push` log line). On restart the existing PR is reused (`existing PR #n reused`).

With `npm.cmd run start`, the watchdog restarts a crashed crew by itself after a short back-off and logs `restart`.

## A note on SonarQube's free plan

The free SonarQube Cloud plan analyses only the main branch, meaning merged code, not pull requests. So Night Medic runs the target's own type check, lint and tests **before** opening a PR. SonarQube confirms the fix only **after** you merge: on the next cycle, Scout sees the merged PR, asks SonarQube about the issue, and marks it `confirmed` once it is closed. Set `SONAR_PR_ANALYSIS=true` only on a plan with PR analysis. Then PRs open as drafts and are marked ready (via GitHub GraphQL `markPullRequestReadyForReview`) once the PR's quality gate is OK.
