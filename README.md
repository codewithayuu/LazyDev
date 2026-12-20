# LazyDev

LazyDev closes **mutation-testing survivor gaps** overnight without touching `main`: it discovers surviving Stryker mutants, filters provably equivalent mutants, generates focused Vitest cases in an isolated Git worktree, verifies kills with scoped Stryker and quality gates, and promotes passing test-only commits to `nightshift/mutants-killed`.

For example, in Radashi's [`src/array/alphabetical.ts`](../radashi/src/array/alphabetical.ts), a unit test suite can pass at 100% line coverage while leaving a `MethodExpression` survivor (`array.slice().sort(...)` mutated to `array.sort(...)`, mutating the caller's array in place) alongside a provably equivalent `StringLiteral` mutant (`direction = 'asc'` -> `""`). LazyDev isolates and kills the real survivor while excluding the equivalent mutant with an explicit AST reason.

## Three-Command Quickstart (Crash-Recovery Demo)

```bash
git clone https://github.com/codewithayuu/LazyDev.git
cd LazyDev
npm ci && npm run test:pull-the-plug
```

This runs a disposable 3-shard crash-recovery exercise: it kills the shift with `SIGKILL` mid-patching, restarts in a fresh Node process, skips already-verified shards, resumes the interrupted shard, and generates `morning-report.md` and `morning-report.html`.

> **Simulated vs. Real Boundaries:** `npm run test:pull-the-plug` uses real Git worktrees, real `flock` execution locks, real durable checkpoints, and real startup recovery, paired with **simulated** Stryker, Tirion, `pnpm test`, and quality-gate boundaries (labeled `Simulated Run` in reports).

## Linux Requirements

- **OS:** Linux (uses `flock` for crash-released OS execution locks)
- **Node.js:** >= 22 (ESM + TypeScript via `tsx`)
- **Git:** CLI with `worktree` support
- **Target repo tools (for real `--shift`):** `pnpm`, `@stryker-mutator/core` / `@stryker-mutator/vitest-runner` installed in the target repo, and `tirion` on `PATH`
- **Quality gate (for real `--shift`):** `SONAR_TOKEN` + SonarQube Cloud EU config (uses bundled `@sonar/scan` or `NIGHTSHIFT_SONAR_SCANNER_BIN`), or an external checker via `--quality-cmd` and `--target-project`

## Architecture & Crash Recovery

```mermaid
flowchart TD
    CLI["CLI (lazydev start / --shift)"] --> Locks["Execution Locks (flock) & Startup Reconciler (src/git/recovery.ts)"]
    Locks --> Scout["1. Scout (Stryker Scan & Mutant Fingerprint)"]
    Scout --> Triage["2. Triage (AST Equivalent-Mutant Filter & Cluster Rank)"]
    Triage --> Surgeon["3. Surgeon (Headless Tirion in Isolated Git Worktree)"]
    Surgeon --> Gatekeeper["4. Gatekeeper (Vitest + Scoped Stryker + Sonar / Quality Gate)"]
    Gatekeeper -->|Verified Test-Only Patch| Branch["nightshift/mutants-killed Branch"]
    Gatekeeper -->|Report & Handover| Report["Honest Morning Report (runs/morning-report.md + runs/morning-report.html)"]
```

1. **Omega Crew:** `Scout` (Stryker baseline scan + full-file mutant fingerprint) -> `Triage` (conservative TypeScript AST equivalent-mutant prefilter + cluster ranking) -> `Surgeon` (isolated worktree test generation via Tirion) -> `Gatekeeper` (`pnpm test`, scoped Stryker kill verification, quality gate, and test-only cherry-pick promotion to `nightshift/mutants-killed`).
2. **Locks & Checkpoints:** Execution locks (`flock`) bind both the run workspace and target repository. Every phase persists atomically to `.omega/nightshift-state.json`.
3. **Startup Recovery:** On restart after `SIGINT`/`SIGTERM`/`SIGKILL`, `reconcileRecoveryOnStartup` inspects interrupted `PATCHING` shards, cleans up or resumes owned worktrees, skips terminal shards without re-scanning or re-generating, and records the recovery timeline in `runs/night-shift.log`.

## 3-Minute Demo Walkthrough

All three steps below run locally against verified, reproducible harnesses without modifying `radashi/main` or requiring paid model calls:

1. **Inspect the passing-suite boundary gap:** In `../radashi/src/array/alphabetical.ts`, a passing Vitest suite leaves a `MethodExpression` survivor on line 15 (`array.slice().sort(...)` mutated to `array.sort(...)`, mutating the caller's array in place) alongside an equivalent `StringLiteral` mutant on line 11 (`direction = 'asc'` -> `""`).
2. **Run the isolated mutant kill proof:**
   ```bash
   NIGHTSHIFT_RADASHI_E2E_REPORT_DIR=/tmp/nightshift-radashi-proof node scripts/test-radashi-e2e.mjs
   ```
   Confirms `10/12` -> `11/12` killed (`83.33%` -> `91.67%`) with a test-only diff in `tests/array/alphabetical.test.ts` and `main` untouched.
3. **Trigger a real `SIGKILL` crash & restart without repeated work:**
   ```bash
   npm run test:pull-the-plug
   ```
   Kills the worker mid-patching with `SIGKILL`, restarts in a fresh Node process, skips already-verified shards, and writes `morning-report.md` and `morning-report.html`.

## Opt-In Radashi Integration Proof

To exercise real Omega, real Git worktrees, real `pnpm test`, and real Stryker `10.1.1` against a disposable copy of sibling `../radashi` (`src/array/alphabetical.ts`), using a simulated worker fixture and fake quality checker:

```bash
NIGHTSHIFT_RADASHI_E2E_REPORT_DIR=/tmp/nightshift-radashi-proof node scripts/test-radashi-e2e.mjs
```

- **Observed measurement:** Baseline `10/12` killed (`83.33%` measured) -> `11/12` killed (`91.67%` measured after opt-in full-scope rescan ingestion bound to promoted commit `tests/array/alphabetical.test.ts`), with `1` equivalent mutant (`StringLiteral` `'asc'` -> `""`) explicitly excluded and `main` left clean.
- **Limitations:** Uses a deterministic test-only worker fixture and fake quality checker (labeled `Simulated Run`); final full-scope rescan ingestion is opt-in and does not run automatically during default `--shift`.

## Running Real Shifts (`lazydev start` / legacy `npm run nightshift`)

`npm run lazydev -- start` (or `lazydev start`) is the primary risk-prioritized shift runner. The legacy `npm run nightshift` foreground wrapper around `src/cli.ts --shift` also remains supported. Each fresh launch creates an isolated run directory under `.omega/nightshift-runs/<runId>/` (keeping the orchestrator and target working trees clean) and writes sanitized `run-metadata.json`.

### 1. Environment Loading

Create `.env` only if it does not already exist (never overwrite an existing `.env` or commit secrets), uncomment only the keys you need, and export them into your shell:

```bash
[ -e .env ] || cp .env.example .env
set -a && . ./.env && set +a
```

If Tirion already has local auth/config, provider API keys in `.env` are optional. Leave unused `NIGHTSHIFT_*` variables commented out or unset so empty strings do not override CLI defaults.

### 2. Safe Dry-Run / Preflight

Validate target repo, `pnpm`, `tirion`, quality configuration, and budget without creating run directories, scanning, or making paid model calls:

```bash
npm run lazydev -- start --dry-run \
  --repo /path/to/target-repo \
  --quality sonar-eu \
  --target-project my-target-key \
  --sonar-org my-org \
  --sonar-branch nightshift/gatekeeper \
  --sonar-ref main \
  --budget-usd 2.50
```

Or using an external quality executable (`--target-project` is required and must differ from `stryker-nightshift`):

```bash
npm run lazydev -- start --dry-run \
  --repo /path/to/target-repo \
  --quality external \
  --target-project my-target-key \
  --quality-cmd /path/to/checker \
  --budget-usd 2.50
```

### 3. Unattended Launch & Explicit Resume

Remove `--dry-run` to run the shift in the foreground:

```bash
npm run lazydev -- start \
  --repo /path/to/target-repo \
  --quality sonar-eu \
  --target-project my-target-key \
  --sonar-org my-org \
  --sonar-branch nightshift/gatekeeper \
  --sonar-ref main \
  --max-shards 5 \
  --budget-usd 2.50 \
  --run-id nightly-2026-12-17
```

To resume an interrupted run without resetting checkpoints or cumulative budget:

```bash
npm run lazydev -- start --resume nightly-2026-12-17 --repo /path/to/target-repo --quality sonar-eu
```

`--resume` inherits and enforces matching `--repo`, `--quality`, `--max-shards`, and `--budget-usd` from `run-metadata.json`, rejecting configuration mismatches before any paid work.

> **Budget Caveat:** `--budget-usd` is a **post-call estimate cutoff** enforced before every new generation or retry (including crash recovery) using recorded attempt usage. It is not a provider-side hard cap.

### 4. Clean Branch Review

LazyDev never pushes or modifies `main`. Review promoted test-only commits in the target repository before merging:

```bash
git -C /path/to/target-repo log --stat main..nightshift/mutants-killed
```

## Reports & Offline Regeneration

- **Direct CLI (`npm start -- --shift`):** Writes `.omega/nightshift-state.json`, `runs/night-shift.log`, `runs/morning-report.md`, and `runs/morning-report.html` in the current working directory.
- **Launcher (`npm run nightshift`):** Writes all artifacts inside `.omega/nightshift-runs/<runId>/` (`runs/morning-report.md`, `runs/morning-report.html`, `runs/night-shift.log`, `.omega/nightshift-state.json`, and `run-metadata.json`).

To regenerate reports offline from an isolated run directory (without `npm --prefix`, which resets `cwd` to the project root, and without target mutations, scans, model calls, or uploads):

```bash
PROJECT_ROOT="$(pwd)"
RUN_ID="nightly-2026-12-17"
(cd ".omega/nightshift-runs/$RUN_ID" && "$PROJECT_ROOT/node_modules/.bin/tsx" "$PROJECT_ROOT/src/cli.ts" --report --repo /path/to/target-repo)
```

## Orchestrator vs. Target Sonar

- **Target repo quality gate:** Configured per shift via `--quality sonar-eu` (`--target-project`, `--sonar-org`, `--sonar-branch`, `--sonar-ref`) or `--quality external` (`--target-project`, `--quality-cmd`).
- **Orchestrator repo (`LazyDev`, SonarCloud key `codewithayuu_stryker-nightshift`) own Sonar:** Read-only offline readiness check via `npm run sonar:check`, and opt-in analysis via `npm run sonar:analyze` (requires `SONAR_TOKEN` and `NIGHTSHIFT_ALLOW_SONAR_UPLOAD=1`; never used as the target gate).

## LazyDev Runner, M6 Delivery & MCP Usage

### LazyDev Start & Resume (`npm run lazydev`)

`npm run lazydev -- start` (or `lazydev start`) runs the risk-prioritized shift pipeline while preserving all `nightshift` flags (`--repo`, `--repos`, `--mutate`, `--max-shards`, `--budget-usd`, `--quality`, `--runs-root`, `--run-id`, `--resume`, `--dry-run`, `--final-rescan` / `--no-final-rescan`):

```bash
npm run lazydev -- start \
  --repo /path/to/target-repo \
  --quality external \
  --target-project my-target-key \
  --quality-cmd /path/to/checker \
  --workers 2 \
  --run-id lazydev-2026-12-20
```

- **Queue-only inspection:** Add `--queue-only` to build `runs/<runId>/queue.json` using SonarCloud EU metrics (with `--sonar-timeout-ms <ms>`), local complexity metrics, and `@future-agi/omega-memory` (`--memory-path <path>`), then exit without running the crew.
- **Crash-safe resume:** `npm run lazydev -- start --resume <runId> --repo /path/to/target-repo --quality <mode>` verifies `repoPath` and `queueRef` SHA-256 integrity, skips already-verified shards, reuses valid cached `autopsyRef` / `draftPrRef` artifacts, and never duplicates Draft PRs.

### M6 Autopsy & Draft PR Delivery

After a non-dry-run shift completes, LazyDev writes `runs/<runId>/night-shift-autopsy.html` atomically (receipt KPIs, timeline SVG with SIGKILL/cheat/tombstone pins, redline details, and expandable evidence) and records `autopsyRef` in `nightshift-state.json`.

Opt-in Draft PR delivery uses `@octokit/rest` (requiring `GITHUB_TOKEN` or `GH_TOKEN` unless an `octokit` client is injected in tests):

```bash
npm run lazydev -- start \
  --repo /path/to/target-repo \
  --quality external \
  --quality-cmd /path/to/checker \
  --open-draft-pr \
  --github-owner my-org \
  --github-repo my-repo \
  --feature-branch nightshift/mutants-killed \
  --publish-feature-branch \
  --evidence-base-url https://ci.example.com/artifacts
```

- **Safety & Verification:** Never writes to `main`/`master`, never auto-merges, and never updates or labels an existing non-draft (`draft: false`) or wrong-base PR as a draft. Requires matching owner, `base`, `draft: true`, and verified `head.sha` in Octokit responses.
- **Remote Publish Opt-In:** Without `--publish-feature-branch`, the configured remote (`origin`) must already point to the exact verified local `headSha`. With `--publish-feature-branch`, LazyDev verifies the remote URL matches `<owner>/<repo>` and performs a non-force fast-forward push of the exact verified SHA only.
- **Idempotence & Evidence Links:** `runs/<runId>/draft-pr.json` records `bodySha256` and `headSha`. Re-runs skip duplicate API calls when unchanged and update the existing Draft PR if evidence or `headSha` changed. PR bodies include Markdown links to `runs/<runId>/` artifacts (prefixed by `--evidence-base-url` / `NIGHTSHIFT_EVIDENCE_BASE_URL` when set).

### MCP Server (`npm run mcp`)

Start the stdio MCP server with `npm run mcp` to expose 6 read/workflow tools confined to the configured `runsRoot` (all outputs secret-redacted; blind holdout tests are never leaked):

- `get_morning_report`: Returns the latest Markdown morning report or checkpoint summary.
- `get_deferred_shard`: Returns persisted state, attempts, and failure details for a `shardId`.
- `prepare_handoff`: Returns a structured Tirion handoff brief and CLI command for a `shardId`.
- `get_autopsy`: Returns the structured M6 autopsy summary, caught cheats, and holdout scores for a `runId`.
- `resolve_spec_question`: Records a human decision for a `questionId` in `spec_questions.json` and Omega Memory, clearing resolved tombstones.
- `resume_shift`: Returns a safe shell-escaped CLI `--resume` command and prewarmed context for a `runId`.

### Limitations

- **Live GitHub & Sonar credentials:** Live Draft PR delivery requires `GITHUB_TOKEN`/`GH_TOKEN`, and `sonar-eu` requires `SONAR_TOKEN`.
- **No auto-merge or force-push:** Draft PRs require human review; diverged remote branches fail closed rather than force-pushing.
- **Budget & Simulation Boundaries:** `--budget-usd` is a post-call estimate cutoff, not a provider hard cap. `npm run test:pull-the-plug` exercises real Git worktrees, `flock`, and checkpoints with simulated Stryker/Tirion/quality boundaries.

## AI Tools & Development Disclosure

- **Primary Coding & Runtime Agent:** **Tirion** is used as the primary coding/development agent during project development and as the runtime `Surgeon` worker generating targeted Vitest tests inside isolated Git worktrees.
- **Supporting Tooling & Frameworks:** Built with **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`), **StrykerJS**, and **SonarQube Cloud**.
