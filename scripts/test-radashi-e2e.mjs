import { execFile, spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const siblingRadashi = resolve(projectRoot, '..', 'radashi');
const cliEntry = join(projectRoot, 'src', 'cli.ts');
const tsxLoaderUrl = pathToFileURL(join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

async function execCmd(cmd, args, cwd, env = process.env) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    if (err && err.code === 'ENOEXEC') {
      const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', 'exec "$@"', '_', cmd, ...args], {
        cwd,
        env,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      });
      return { stdout: stdout.trim(), stderr: stderr.trim() };
    }
    throw err;
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Radashi E2E assertion failed: ${message}`);
  }
}

async function writeExec(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  await chmod(filePath, 0o755);
}

async function runCliProcess(args, cwd, env) {
  const child = spawn(
    process.execPath,
    ['--import', tsxLoaderUrl, cliEntry, ...args],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += String(d); });
  child.stderr.on('data', d => { stderr += String(d); });
  const result = await new Promise((resolvePromise) => {
    child.once('exit', (code, signal) => resolvePromise({ code, signal }));
  });
  return { ...result, stdout, stderr };
}

async function main() {
  const tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-radashi-e2e-'));
  const workspaceDir = join(tempRoot, 'workspace');
  const repoDir = join(tempRoot, 'repo');
  const binDir = join(tempRoot, 'sim-bin');
  const callsLog = join(tempRoot, 'sim-calls.jsonl');
  const reportCopyDir = process.env.NIGHTSHIFT_RADASHI_E2E_REPORT_DIR;

  try {
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    // Independent disposable Git copy of sibling Radashi (never touching sibling Radashi)
    await execCmd('git', ['clone', '--quiet', '--no-hardlinks', siblingRadashi, repoDir], tempRoot);
    await copyFile(join(siblingRadashi, 'package.json'), join(repoDir, 'package.json'));
    await execCmd('git', ['config', 'user.name', 'Nightshift E2E'], repoDir);
    await execCmd('git', ['config', 'user.email', 'e2e@nightshift.local'], repoDir);
    await execCmd('git', ['add', 'package.json'], repoDir);
    await execCmd('git', ['commit', '-q', '-m', 'retain local stryker 10.1.1 setup in disposable copy'], repoDir);

    // Independently provision dependencies in the disposable copy and commit updated lockfile to temp main
    await execCmd('pnpm', ['install', '--no-frozen-lockfile', '--ignore-scripts'], repoDir);
    await execCmd('git', ['add', 'pnpm-lock.yaml'], repoDir);
    await execCmd('git', ['commit', '-q', '--allow-empty', '-m', 'lockfile for disposable stryker copy'], repoDir);
    const initialMainHead = (await execCmd('git', ['rev-parse', 'main'], repoDir)).stdout;
    const strykerVer = (await execCmd('pnpm', ['exec', 'stryker', '--version'], repoDir)).stdout;

    // Deterministic test-only simulated tirion worker using contract-valid string getter + immutability test
    await writeExec(
      join(binDir, 'tirion'),
      `#!/usr/bin/env node
      const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
      const { join } = require('node:path');
      const args = process.argv.slice(2);
      if (args.includes('--version')) {
        console.log('tirion 0.5.0-sim');
        process.exit(0);
      }
      const runLabel = process.env.SIM_RUN_LABEL || 'unknown';
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: 'tirion', run: runLabel, cwd: process.cwd() }) + '\\n');
      const testPath = join(process.cwd(), 'tests', 'array', 'alphabetical.test.ts');
      const prev = readFileSync(testPath, 'utf8');
      const addition = [
        "  test('does not mutate input array on unsorted string getter', () => {",
        "    const input = [{ name: 'Leo' }, { name: 'AJ' }, { name: 'Cynthia' }];",
        "    const copy = [...input];",
        "    const asc = _.alphabetical(input, i => i.name);",
        "    expect(asc).not.toBe(input);",
        "    expect(input).toEqual(copy);",
        "    expect(asc.map(i => i.name)).toEqual(['AJ', 'Cynthia', 'Leo']);",
        "  });",
      ].join('\\n');
      const updated = prev.replace(/\\n\\}\\)\\s*$/, '\\n' + addition + '\\n})\\n');
      writeFileSync(testPath, updated, 'utf8');
      console.log(JSON.stringify({
        provider: 'openai_codex',
        effective_model: 'gpt-6-luna',
        reasoning_effort: 'max',
        outcome: { status: 'completed' },
        session_id: 'sim_sess_radashi_alpha',
        exit_code: 0,
        final_text: 'strengthened tests/array/alphabetical.test.ts',
        usage: { input_tokens: 120, output_tokens: 45, reasoning_output_tokens: 10, estimated_usd_micros: 450 },
      }));
      `,
    );

    // Deterministic fake quality checker
    const fakeQuality = join(binDir, 'quality-sim');
    await writeExec(
      fakeQuality,
      `#!/usr/bin/env node
      const { appendFileSync } = require('node:fs');
      const runLabel = process.env.SIM_RUN_LABEL || 'unknown';
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: 'quality', run: runLabel, diffHash: process.env.NIGHTSHIFT_DIFF_HASH }) + '\\n');
      console.log(JSON.stringify({
        projectKey: process.env.NIGHTSHIFT_TARGET_PROJECT,
        diffHash: process.env.NIGHTSHIFT_DIFF_HASH,
        analysisId: 'sim-radashi-' + runLabel,
        qualityGate: 'OK',
        newIssues: 0,
      }));
      `,
    );

    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    };

    // RUN 1: Full CLI --shift on src/array/alphabetical.ts
    const run1 = await runCliProcess(
      [
        '--shift',
        '--repo',
        repoDir,
        '--mutate',
        'src/array/alphabetical.ts',
        '--quality',
        'external',
        '--target-project',
        'radashi-sim',
        '--quality-cmd',
        fakeQuality,
      ],
      workspaceDir,
      { ...baseEnv, SIM_RUN_LABEL: 'run1' },
    );

    const baselineMutationRaw = await readFile(join(repoDir, 'reports', 'mutation', 'mutation.json'), 'utf8');
    const stateRaw = await readFile(join(workspaceDir, '.omega', 'nightshift-state.json'), 'utf8');
    const state = JSON.parse(stateRaw);
    const shard = state.shards['src/array/alphabetical.ts'];

    assert(run1.code === 0, `Expected Run 1 exit 0, got ${run1.code}: stderr=${run1.stderr} stdout=${run1.stdout}`);
    assert(shard?.state === 'VERIFIED', `Expected VERIFIED shard state, got ${shard?.state} (lastError=${shard?.lastError})`);
    assert(shard?.statusCounts?.total === 12, `Expected 12 baseline mutants, got ${shard?.statusCounts?.total}`);
    assert(shard?.statusCounts?.killed === 10, `Expected 10 baseline killed, got ${shard?.statusCounts?.killed}`);
    assert(shard?.statusCounts?.survived === 2, `Expected 2 baseline survived, got ${shard?.statusCounts?.survived}`);

    const equivList = shard?.triageHandoff?.equivalentMutants ?? [];
    assert(equivList.length === 1, `Expected 1 prefiltered equivalent mutant, got ${equivList.length}`);
    assert(equivList[0]?.mutatorName === 'StringLiteral' && equivList[0]?.line === 11, `Unexpected equivalent mutant: ${JSON.stringify(equivList[0])}`);

    const clusterEntries = Object.values(shard?.surgeonState?.clusters ?? {});
    const killedMutants = clusterEntries.flatMap(c => c.verifiedEvidence?.killedMutants ?? []);
    assert(killedMutants.length === 1, `Expected 1 verified killed mutant (not counting equivalent), got ${killedMutants.length}`);
    assert(
      shard?.baselineFingerprint?.identities?.length === 12 && /^[0-9a-f]{64}$/.test(shard?.baselineFingerprint?.sourceSha256 ?? ''),
      `Expected full 12-mutant baselineFingerprint on shard, got ${JSON.stringify(shard?.baselineFingerprint)}`,
    );

    const mainHeadAfterRun1 = (await execCmd('git', ['rev-parse', 'main'], repoDir)).stdout;
    assert(mainHeadAfterRun1 === initialMainHead, 'Expected main branch in disposable copy to stay untouched');
    const statusAfterRun1 = (await execCmd('git', ['status', '--porcelain'], repoDir)).stdout;
    assert(statusAfterRun1 === '', `Expected clean working tree in disposable copy, got: ${statusAfterRun1}`);

    const promotedCommit = (await execCmd('git', ['rev-parse', 'nightshift/mutants-killed'], repoDir)).stdout;
    const parents = (await execCmd('git', ['rev-list', '--parents', '-n', '1', promotedCommit], repoDir)).stdout.split(/\s+/);
    assert(parents.length === 2 && parents[1] === initialMainHead, `Expected promoted commit parent to be ${initialMainHead}, got ${JSON.stringify(parents)}`);
    const changedFiles = (await execCmd('git', ['show', '--name-only', '--pretty=format:', promotedCommit], repoDir)).stdout
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean);
    assert(
      changedFiles.length === 1 && changedFiles[0] === 'tests/array/alphabetical.test.ts',
      `Expected test-only promotion of tests/array/alphabetical.test.ts, got ${JSON.stringify(changedFiles)}`,
    );

    // Run full Stryker 10.1.1 on promoted nightshift/mutants-killed worktree to capture after-mutation evidence
    await execCmd('git', ['checkout', '-q', 'nightshift/mutants-killed'], repoDir);
    await execCmd('pnpm', ['exec', 'stryker', 'run', '--testRunner', 'vitest', '--plugins', '@stryker-mutator/vitest-runner', '--reporters', 'json', '--mutate', 'src/array/alphabetical.ts'], repoDir);
    const afterMutationRaw = await readFile(join(repoDir, 'reports', 'mutation', 'mutation.json'), 'utf8');
    await execCmd('git', ['checkout', '-q', 'main'], repoDir);

    // Assert real before/after statuses, stable identities, and identical source content
    const baselineJson = JSON.parse(baselineMutationRaw);
    const afterJson = JSON.parse(afterMutationRaw);
    const baseFile = baselineJson.files['src/array/alphabetical.ts'];
    const afterFile = afterJson.files['src/array/alphabetical.ts'];
    assert(baseFile?.source && afterFile?.source && baseFile.source === afterFile.source, 'Expected identical source content in baseline and after mutation JSONs');

    const stableKey = (m) => `${m.mutatorName}::${m.location?.start?.line}:${m.location?.start?.column}-${m.location?.end?.line}:${m.location?.end?.column}::${m.replacement}`;
    const baseByKey = new Map(baseFile.mutants.map(m => [stableKey(m), m]));
    const afterByKey = new Map(afterFile.mutants.map(m => [stableKey(m), m]));
    const killedMutant = baseFile.mutants.find(
      m => m.mutatorName === 'MethodExpression' && m.location?.start?.line === 15 && m.replacement === 'array',
    );
    const equivMutant = baseFile.mutants.find(
      m => m.mutatorName === 'StringLiteral' && m.location?.start?.line === 11 && m.replacement === '""',
    );
    assert(killedMutant, `Expected MethodExpression line 15 -> array in baseline, got ${JSON.stringify(baseFile.mutants.map(stableKey))}`);
    assert(equivMutant, `Expected StringLiteral line 11 -> "" in baseline, got ${JSON.stringify(baseFile.mutants.map(stableKey))}`);
    const killedKey = stableKey(killedMutant);
    const equivKey = stableKey(equivMutant);
    assert(baseByKey.get(killedKey)?.status === 'Survived', `Expected ${killedKey} Survived in baseline, got ${baseByKey.get(killedKey)?.status}`);
    assert(afterByKey.get(killedKey)?.status === 'Killed', `Expected ${killedKey} Killed in after-rescan, got ${afterByKey.get(killedKey)?.status}`);
    assert(baseByKey.get(equivKey)?.status === 'Survived', `Expected ${equivKey} Survived in baseline, got ${baseByKey.get(equivKey)?.status}`);
    assert(afterByKey.get(equivKey)?.status === 'Survived', `Expected ${equivKey} Survived in after-rescan, got ${afterByKey.get(equivKey)?.status}`);

    // Opt-in ingestion of final full-scope rescan evidence bound to promoted integration HEAD
    const finalRescanEntry = pathToFileURL(join(projectRoot, 'src', 'report', 'finalRescan.ts')).href;
    const checkpointModEntry = pathToFileURL(join(projectRoot, 'src', 'state', 'checkpoint.ts')).href;
    await execCmd(
      process.execPath,
      [
        '--import',
        tsxLoaderUrl,
        '--input-type=module',
        '-e',
        `
        import { readFileSync } from 'node:fs';
        const { CheckpointStore } = await import(${JSON.stringify(checkpointModEntry)});
        const { ingestFinalRescanEvidence } = await import(${JSON.stringify(finalRescanEntry)});
        const store = new CheckpointStore(${JSON.stringify(join(workspaceDir, '.omega', 'nightshift-state.json'))});
        const rawMutationReport = readFileSync(${JSON.stringify(join(repoDir, 'reports', 'mutation', 'mutation.json'))}, 'utf8');
        await ingestFinalRescanEvidence({
          store,
          repoPath: ${JSON.stringify(repoDir)},
          rawMutationReport,
          expectedIntegrationHead: ${JSON.stringify(promotedCommit)},
        });
        `,
      ],
      workspaceDir,
    );

    // RUN 2: Repeat CLI --shift to verify terminal skip and zero duplicate generation
    const callsAfterRun1 = (await readFile(callsLog, 'utf8')).trim().split('\n').filter(Boolean).length;
    const run2 = await runCliProcess(
      [
        '--shift',
        '--repo',
        repoDir,
        '--mutate',
        'src/array/alphabetical.ts',
        '--quality',
        'external',
        '--target-project',
        'radashi-sim',
        '--quality-cmd',
        fakeQuality,
      ],
      workspaceDir,
      { ...baseEnv, SIM_RUN_LABEL: 'run2' },
    );
    assert(run2.code === 0, `Expected Run 2 exit 0, got ${run2.code}: ${run2.stderr}`);
    const callsAll = (await readFile(callsLog, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const run2Calls = callsAll.slice(callsAfterRun1);
    assert(run2Calls.length === 0, `Expected 0 tirion/quality calls on repeat --shift, got ${JSON.stringify(run2Calls)}`);

    // RUN 3: Offline --report regeneration proving preserved measured 91.67% after-score
    const offlineReport = await runCliProcess(
      ['--report', '--repo', repoDir],
      workspaceDir,
      { ...baseEnv, SIM_RUN_LABEL: 'report-only' },
    );
    assert(offlineReport.code === 0, `Expected offline --report exit 0, got ${offlineReport.code}: ${offlineReport.stderr}`);

    const reportMdPath = join(workspaceDir, 'runs', 'morning-report.md');
    const reportHtmlPath = join(workspaceDir, 'runs', 'morning-report.html');
    const reportMd = await readFile(reportMdPath, 'utf8');
    const reportHtml = await readFile(reportHtmlPath, 'utf8');
    assert(reportMd.includes('Execution Boundary (Simulated Run)'), 'Expected Simulated Run label in morning-report.md');
    assert(reportHtml.includes('Simulated Run'), 'Expected Simulated Run label in morning-report.html');
    assert(reportMd.includes('Measured Score (After) | 91.67%'), 'Expected measured 91.67% after-score in morning-report.md');
    assert(reportHtml.includes('Measured After: <strong>91.67%</strong>'), 'Expected measured 91.67% after-score in morning-report.html');
    assert(reportMd.includes('## Equivalent Mutants Excluded (Prefilter)'), 'Expected equivalent prefilter section in morning-report.md');
    assert(reportHtml.includes('Equivalent Mutants Excluded (Prefilter)'), 'Expected equivalent prefilter section in morning-report.html');
    assert(reportMd.includes('Mutants Killed by Nightshift | 1'), 'Expected 1 killed mutant (not counting equivalent) in morning-report.md');
    assert(reportMd.includes(promotedCommit.slice(0, 7)), 'Expected promoted commit SHA in morning-report.md');

    const gitShowFull = (await execCmd('git', ['show', promotedCommit], repoDir)).stdout;
    const gitProofText = [
      `parent=${initialMainHead}`,
      `commit=${promotedCommit}`,
      `parents=${parents.join(' ')}`,
      '',
      gitShowFull,
      '',
    ].join('\n');

    let savedPaths = {
      markdownPath: reportMdPath,
      htmlPath: reportHtmlPath,
      baselineMutationPath: join(repoDir, 'reports', 'mutation', 'mutation.json'),
      afterMutationPath: join(repoDir, 'reports', 'mutation', 'mutation.json'),
      gitShowPath: '',
    };
    if (reportCopyDir) {
      const resolvedCopyDir = resolve(reportCopyDir);
      await mkdir(resolvedCopyDir, { recursive: true });
      await writeFile(join(resolvedCopyDir, 'morning-report.md'), reportMd, 'utf8');
      await writeFile(join(resolvedCopyDir, 'morning-report.html'), reportHtml, 'utf8');
      await writeFile(join(resolvedCopyDir, 'baseline-mutation.json'), baselineMutationRaw, 'utf8');
      await writeFile(join(resolvedCopyDir, 'after-mutation.json'), afterMutationRaw, 'utf8');
      await writeFile(join(resolvedCopyDir, 'git-show.txt'), gitProofText, 'utf8');
      savedPaths = {
        markdownPath: join(resolvedCopyDir, 'morning-report.md'),
        htmlPath: join(resolvedCopyDir, 'morning-report.html'),
        baselineMutationPath: join(resolvedCopyDir, 'baseline-mutation.json'),
        afterMutationPath: join(resolvedCopyDir, 'after-mutation.json'),
        gitShowPath: join(resolvedCopyDir, 'git-show.txt'),
      };
    }

    console.log(JSON.stringify({
      strykerVersion: strykerVer,
      run1Code: run1.code,
      run2Code: run2.code,
      shardState: shard.state,
      statusCounts: shard.statusCounts,
      killedMutants,
      equivalentMutants: equivList,
      promotedCommit,
      changedFiles,
      mainUntouched: mainHeadAfterRun1 === initialMainHead,
      artifacts: savedPaths,
    }, null, 2));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
