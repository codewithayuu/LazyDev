# CLI and Workflows

This guide holds the full operating reference for running `lazydev start`, resuming interrupted shifts, inspecting M6 autopsy and Draft PR delivery, and using the MCP server.

## Environment Setup

Create `.env` only if it does not already exist so you never overwrite an existing file or commit secrets. Uncomment only the keys you need and export them into your shell.

```bash
[ -e .env ] || cp .env.example .env
set -a && . ./.env && set +a
```

If Tirion already has local auth or config, provider API keys in `.env` are optional. Leave unused `NIGHTSHIFT_*` variables commented out or unset so empty strings do not override CLI defaults.

## Safe Dry-Run and Preflight

Validate the target repo, `pnpm`, `tirion`, quality configuration, and budget without creating run directories, scanning, or making paid model calls.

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

You can also use an external quality executable. `--target-project` is required and must differ from `stryker-nightshift`.

```bash
npm run lazydev -- start --dry-run \
  --repo /path/to/target-repo \
  --quality external \
  --target-project my-target-key \
  --quality-cmd /path/to/checker \
  --budget-usd 2.50
```

## Unattended Launch and Explicit Resume

Remove `--dry-run` to run a risk-prioritized shift in the foreground. Each fresh launch creates an isolated run directory under `.omega/nightshift-runs/<runId>/` and writes sanitized `run-metadata.json`.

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

Add `--queue-only` to build `runs/<runId>/queue.json` using SonarCloud EU metrics (with `--sonar-timeout-ms <ms>`), local complexity metrics, and `@future-agi/omega-memory` (`--memory-path <path>`), then exit without running the crew.

To resume an interrupted run without resetting checkpoints or cumulative budget, pass `--resume <runId>`.

```bash
npm run lazydev -- start --resume nightly-2026-12-17 --repo /path/to/target-repo --quality sonar-eu
```

`--resume` verifies `repoPath` and `queueRef` SHA-256 integrity, enforces matching `--repo`, `--quality`, `--max-shards`, and `--budget-usd` from `run-metadata.json`, skips already-verified shards, reuses valid cached `autopsyRef` and `draftPrRef` artifacts, and never duplicates Draft PRs.

> `--budget-usd` is a post-call estimate cutoff enforced before every new generation or retry using recorded attempt usage. It is not a provider-side hard cap.

## Legacy Shift Runner

The legacy `npm run nightshift` foreground wrapper around `src/cli.ts --shift` remains supported. `npm run lazydev -- start` preserves all `nightshift` flags (`--repo`, `--repos`, `--mutate`, `--max-shards`, `--budget-usd`, `--quality`, `--runs-root`, `--run-id`, `--resume`, `--dry-run`, `--final-rescan`, and `--no-final-rescan`).

## Clean Branch Review

LazyDev never pushes or modifies `main`. Review promoted test-only commits in the target repository before merging.

```bash
git -C /path/to/target-repo log --stat main..nightshift/mutants-killed
```

## Reports and Offline Regeneration

Direct CLI runs (`npm start -- --shift`) write `.omega/nightshift-state.json`, `runs/night-shift.log`, `runs/morning-report.md`, and `runs/morning-report.html` in the current working directory. Launcher runs write all artifacts inside `.omega/nightshift-runs/<runId>/`.

To regenerate reports offline from an isolated run directory without target mutations, scans, model calls, or uploads, run `tsx` inside that run directory instead of using `npm --prefix`.

```bash
PROJECT_ROOT="$(pwd)"
RUN_ID="nightly-2026-12-17"
(cd ".omega/nightshift-runs/$RUN_ID" && "$PROJECT_ROOT/node_modules/.bin/tsx" "$PROJECT_ROOT/src/cli.ts" --report --repo /path/to/target-repo)
```

## M6 Autopsy and Draft PR Delivery

After a non-dry-run shift completes, LazyDev writes `runs/<runId>/night-shift-autopsy.html` atomically with receipt KPIs, a timeline SVG showing SIGKILL, cheat, and tombstone pins, redline details, and expandable evidence, then records `autopsyRef` in `nightshift-state.json`.

Opt-in Draft PR delivery uses `@octokit/rest` and requires `GITHUB_TOKEN` or `GH_TOKEN` unless an `octokit` client is injected in tests.

```bash
npm run lazydev -- start \
  --repo /path/to/target-repo \
  --quality external \
  --target-project my-target-key \
  --quality-cmd /path/to/checker \
  --open-draft-pr \
  --github-owner my-org \
  --github-repo my-repo \
  --feature-branch nightshift/mutants-killed \
  --publish-feature-branch \
  --evidence-base-url https://ci.example.com/artifacts
```

- **Safety checks** ensure LazyDev never writes to `main` or `master`, never auto-merges, and never updates or labels an existing non-draft (`draft: false`) or wrong-base PR as a draft. It requires matching owner, `base`, `draft: true`, and verified `head.sha` in Octokit responses.
- **Remote publish opt-in** checks that `origin` already points to the exact verified local `headSha` when `--publish-feature-branch` is omitted. With `--publish-feature-branch`, LazyDev verifies the remote URL matches `<owner>/<repo>` and performs a non-force fast-forward push of that exact verified SHA only.
- **Idempotence and evidence links** rely on `runs/<runId>/draft-pr.json`, which records `bodySha256` and `headSha`. Re-runs skip duplicate API calls when unchanged and update the existing Draft PR if evidence or `headSha` changed. PR bodies link to `runs/<runId>/` artifacts, prefixed by `--evidence-base-url` or `NIGHTSHIFT_EVIDENCE_BASE_URL` when set.

## Orchestrator vs. Target Sonar

- **Target repo quality gate** is configured per shift via `--quality sonar-eu` (`--target-project`, `--sonar-org`, `--sonar-branch`, `--sonar-ref`) or `--quality external` (`--target-project`, `--quality-cmd`).
- **Orchestrator repo (`LazyDev`, SonarCloud key `codewithayuu_stryker-nightshift`)** supports a read-only offline readiness check via `npm run sonar:check` and opt-in analysis via `npm run sonar:analyze` (requires `SONAR_TOKEN` and `NIGHTSHIFT_ALLOW_SONAR_UPLOAD=1`, never used as the target gate).

## MCP Server

Start the stdio MCP server with `npm run mcp` to expose 6 read and workflow tools confined to the configured `runsRoot`. All outputs are secret-redacted and blind holdout tests are never leaked.

| Tool | Purpose |
| --- | --- |
| `get_morning_report` | Returns the latest Markdown morning report or checkpoint summary |
| `get_deferred_shard` | Returns persisted state, attempts, and failure details for a `shardId` |
| `prepare_handoff` | Returns a structured Tirion handoff brief and CLI command for a `shardId` |
| `get_autopsy` | Returns the structured M6 autopsy summary, caught cheats, and holdout scores for a `runId` |
| `resolve_spec_question` | Records a human decision for a `questionId` in `spec_questions.json` and Omega Memory, clearing resolved tombstones |
| `resume_shift` | Returns a safe shell-escaped CLI `--resume` command and prewarmed context for a `runId` |

## Opt-In Radashi Integration Proof

To exercise real Omega, real Git worktrees, real `pnpm test`, and real Stryker `10.1.1` against a disposable copy of sibling `../radashi` (`src/array/alphabetical.ts`), using a simulated worker fixture and fake quality checker, run the Radashi E2E script.

```bash
NIGHTSHIFT_RADASHI_E2E_REPORT_DIR=/tmp/nightshift-radashi-proof node scripts/test-radashi-e2e.mjs
```

- **Observed measurement** goes from baseline `10/12` killed (`83.33%`) to `11/12` killed (`91.67%`) after opt-in full-scope rescan ingestion bound to promoted commit `tests/array/alphabetical.test.ts`, with `1` equivalent mutant (`StringLiteral` `'asc'` to `""`) explicitly excluded and `main` left clean.
- **Limitations** include the deterministic test-only worker fixture and fake quality checker (labeled `Simulated Run`), and final full-scope rescan ingestion is opt-in rather than automatic during default `--shift`.

## Limitations

- Live Draft PR delivery requires `GITHUB_TOKEN` or `GH_TOKEN`, and `sonar-eu` requires `SONAR_TOKEN`.
- Draft PRs require human review, and diverged remote branches fail closed rather than force-pushing.
- `--budget-usd` is a post-call estimate cutoff, not a provider hard cap.
- `npm run test:pull-the-plug` exercises real Git worktrees, `flock`, and checkpoints with simulated Stryker, Tirion, and quality boundaries.
