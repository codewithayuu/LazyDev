<div align="center" style="text-align: center;">

<p align="center">
  <a href="docs/lazydev-mascot-header.svg" title="lazy dev">
    <img src="docs/lazydev-mascot-header.svg" alt="lazy dev — sleeping mini developer mascot at a desk with a laptop" width="390">
  </a>
</p>

<p>
  <b>LazyDev closes mutation-testing gaps overnight without touching main.</b>
  <br>
  It finds surviving Stryker mutants, writes focused Vitest cases in isolated Git worktrees, and promotes verified test-only commits.
</p>

<h3>
  <a href="#quick-start">Quick Start</a>
  <span> · </span>
  <a href="docs/cli-and-workflows.md">CLI &amp; Workflows</a>
  <span> · </span>
  <a href="ARCHITECTURE.md">Architecture</a>
  <span> · </span>
  <a href="#safety-and-recovery">Safety</a>
  <span> · </span>
  <a href="#testing">Testing</a>
</h3>

<p>Safe local demo <code>npm ci &amp;&amp; npm run test:pull-the-plug</code></p>

[![Node >=22.18](https://img.shields.io/badge/Node-%3E%3D22.18-339933?logo=node.js&logoColor=white)](#requirements)
[![MIT License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![SonarCloud](https://img.shields.io/badge/SonarCloud-4E9BCD?logo=sonarcloud&logoColor=white)](https://sonarcloud.io/project/overview?id=codewithayuu_stryker-nightshift)

</div>

<table>
  <tr>
    <td width="33%"><a href="#how-it-works" title="Discover a missed bug"><img src="docs/panel-1-discover-bug.svg" alt="Discover a missed bug where slice().sort() mutates to sort() and mutates caller input"></a></td>
    <td width="33%"><a href="#testing" title="Verify a regression test"><img src="docs/panel-2-verify-test.svg" alt="Verify a regression test with Vitest, scoped Stryker, and quality gate in an isolated worktree"></a></td>
    <td width="33%"><a href="docs/cli-and-workflows.md#reports-and-offline-regeneration" title="Review morning report"><img src="docs/panel-3-morning-report.svg" alt="Review morning report summarizing verified commits, skipped equivalent mutants, and deferred shards with main untouched"></a></td>
  </tr>
</table>

## <img src="docs/icon-quickstart.svg" width="28" height="28" alt="" align="absmiddle"> Quick Start

<img src="docs/lazydev-pose-quickstart.svg" alt="Developer opening a laptop to start a LazyDev shift" width="250" align="right">

Run the disposable 3-shard crash-recovery demo locally without touching any target repository or spending API credits.

```bash
git clone https://github.com/codewithayuu/LazyDev.git
cd LazyDev
npm ci && npm run test:pull-the-plug
```

This exercise kills the shift mid-patching with `SIGKILL`, restarts in a fresh Node process, skips already-verified shards, resumes the interrupted shard, and writes `morning-report.md` and `morning-report.html`. It uses real Git worktrees, real `flock` execution locks, real durable checkpoints, and real startup recovery alongside simulated Stryker, Tirion, `pnpm test`, and quality-gate boundaries.

For running real shifts, dry-run preflights, Draft PR delivery, and the MCP server, see [CLI and Workflows](docs/cli-and-workflows.md).

## <img src="docs/icon-how-it-works.svg" width="28" height="28" alt="" align="absmiddle"> How It Works

<p align="center">
  <a href="docs/lazydev-architecture.svg" title="LazyDev Architecture Diagram">
    <img src="docs/lazydev-architecture.svg" alt="LazyDev architecture diagram: Risk Queue, Scout and Discovery with Stryker, Dev versus Sealed Holdout split bypassing the test-only Tirion Surgeon worktree, Gatekeeper anti-cheat and Vitest/Stryker/Sonar verification, guarded promotion to nightshift/mutants-killed with morning report and optional Draft PR, and the Omega checkpoint and crash-recovery rail." width="100%">
  </a>
</p>

A test suite can hit 100% line coverage and still miss real bugs. In Radashi's [`src/array/alphabetical.ts`](https://github.com/radashi-org/radashi/blob/main/src/array/alphabetical.ts), a passing suite can leave a `MethodExpression` survivor where `array.slice().sort(...)` mutates to `array.sort(...)`, changing the caller's array in place, alongside a provably equivalent `StringLiteral` mutant (`direction = 'asc'` to `""`). LazyDev isolates and kills the real survivor while excluding the equivalent mutant with an explicit AST reason.

1. **Scout** scans TypeScript shards with Stryker and fingerprints surviving mutants.
2. **Triage** filters provably equivalent mutants using conservative TypeScript AST checks and ranks clusters by risk.
3. **Surgeon** runs headless Tirion inside an isolated Git worktree to generate a focused Vitest regression test.
4. **Gatekeeper** runs anti-cheat checks, `pnpm test`, scoped Stryker kill verification, and the configured quality gate before guarded promotion (`git update-ref`) of test-only commits to `nightshift/mutants-killed`.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full shard state machine and module layout.

## <img src="docs/icon-requirements.svg" width="28" height="28" alt="" align="absmiddle"> Requirements

| Requirement | Purpose |
| --- | --- |
| **Linux** | Provides `flock` for crash-released OS execution locks |
| **Node.js >= 22.18** | Runs ESM and TypeScript workflows via `tsx` |
| **Git** | Creates and prunes isolated `.nightshift-worktrees/` |
| **Target repo tools** | Requires `pnpm`, `@stryker-mutator/core` / `@stryker-mutator/vitest-runner`, and `tirion` on `PATH` for real shifts |
| **Quality gate** | Uses `SONAR_TOKEN` with SonarQube Cloud EU (`@sonar/scan`) or an external executable via `--quality-cmd` |

## <img src="docs/icon-safety.svg" width="28" height="28" alt="" align="absmiddle"> Safety and Recovery

- **Main stays untouched** because all generation runs in isolated Git worktrees and verified test-only commits land on `nightshift/mutants-killed`.
- **Crash-safe checkpoints** flush every state transition atomically to `.omega/nightshift-state.json`, guarded by `flock` locks on both the run workspace and target repo.
- **Zero repeated work on restart** because `reconcileRecoveryOnStartup` in `src/git/recovery.ts` cleans interrupted `PATCHING` worktrees, skips terminal shards, and records the recovery timeline in `runs/night-shift.log`.
- **No auto-merge or force-push** when opt-in Draft PR delivery (`--open-draft-pr`) is enabled, and diverged remote branches fail closed.
- **Budget guardrails** enforce `--budget-usd` as a post-call estimate cutoff before every new generation or retry, though it is not a provider-side hard cap.

## <img src="docs/icon-testing.svg" width="28" height="28" alt="" align="absmiddle"> Testing

<img src="docs/lazydev-pose-testing.svg" alt="Developer smiling while reviewing a checklist of passing tests" width="250" align="right">

Run the full unit and integration suite, typecheck, and release scaffold guard locally.

```bash
npm test
npm run typecheck
npm run check:scaffold
```

You can also run the crash-recovery exercise or the opt-in Radashi integration proof against a disposable copy of sibling `../radashi`.

```bash
npm run test:pull-the-plug
NIGHTSHIFT_RADASHI_E2E_REPORT_DIR=/tmp/nightshift-radashi-proof node scripts/test-radashi-e2e.mjs
```

## <img src="docs/icon-docs.svg" width="28" height="28" alt="" align="absmiddle"> Documentation and Guides

<img src="docs/lazydev-pose-morning.svg" alt="Developer holding a warm coffee mug and morning report" width="250" align="right">

- [CLI and Workflows](docs/cli-and-workflows.md) covers `.env` setup, `--dry-run` preflight, `lazydev start`, `--resume`, offline report regeneration, M6 autopsy and Draft PR delivery, orchestrator Sonar checks, and the 6-tool stdio MCP server (`npm run mcp`).
- [ARCHITECTURE.md](ARCHITECTURE.md) documents the Omega crew pipeline, repository layout, and shard state machine.

<br clear="right">

<details>
<summary>MIT Licensed</summary>

LazyDev is released under the [MIT License](LICENSE).

</details>

<details>
<summary>AI Tools and Development Disclosure</summary>

- **Tirion** is used as the primary coding and development agent during project development and as the runtime `Surgeon` worker generating targeted Vitest tests inside isolated Git worktrees.
- **Supporting tooling** includes Future AGI Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`), StrykerJS, and SonarQube Cloud.

</details>
