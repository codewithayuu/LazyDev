import { execFile, spawn } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const cliEntry = join(projectRoot, 'src', 'cli.ts');
const tsxLoaderUrl = pathToFileURL(join(projectRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Pull-the-plug assertion failed: ${message}`);
  }
}

async function waitForFile(filePath, timeoutMs, childExitedRef) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childExitedRef.exited) {
      throw new Error(`CLI exited prematurely (${childExitedRef.detail}) before reaching shard 2 barrier`);
    }
    try {
      await stat(filePath);
      const text = await readFile(filePath, 'utf8');
      if (text.trim().length > 0) return text.trim();
    } catch {
      // Wait for barrier file creation.
    }
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for shard 2 verification barrier (${timeoutMs}ms)`);
}

async function writeExec(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  await chmod(filePath, 0o755);
}

async function main() {
  const tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-pull-the-plug-'));
  const fixtureWorkDir = join(tempRoot, 'workspace');
  const repoDir = join(tempRoot, 'repo');
  const binDir = join(tempRoot, 'sim-bin');
  const callsLog = join(tempRoot, 'sim-calls.jsonl');
  const barrierFile = join(tempRoot, 'shard2-barrier.json');
  const barrierDoneFlag = join(tempRoot, 'shard2-barrier.done');
  const proofOutPath = process.env.NIGHTSHIFT_PULL_THE_PLUG_PROOF;
  const reportCopyDir = process.env.NIGHTSHIFT_PULL_THE_PLUG_REPORT_DIR;
  let heldBarrierPid;

  try {
    await mkdir(fixtureWorkDir, { recursive: true });
    await mkdir(join(repoDir, 'src'), { recursive: true });
    await mkdir(join(repoDir, 'tests'), { recursive: true });
    await mkdir(binDir, { recursive: true });

    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Nightshift Sim']);
    await git(repoDir, ['config', 'user.email', 'sim@nightshift.local']);
    await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');

    const sources = {
      'src/s1.ts': 'export const s1 = (x: number) => (x > 0 ? x + 1 : 0);\n',
      'src/s2.ts': 'export const s2 = (x: number) => (x > 0 ? x + 2 : 0);\n',
      'src/s3.ts': 'export const s3 = (x: number) => (x > 0 ? x + 3 : 0);\n',
    };
    const tests = {
      'tests/s1.test.ts': 'import { expect, it } from "vitest";\nit("base s1", () => { expect(1).toBe(1); });\n',
      'tests/s2.test.ts': 'import { expect, it } from "vitest";\nit("base s2", () => { expect(1).toBe(1); });\n',
      'tests/s3.test.ts': 'import { expect, it } from "vitest";\nit("base s3", () => { expect(1).toBe(1); });\n',
    };

    for (const [rel, content] of Object.entries(sources)) {
      await writeFile(join(repoDir, rel), content, 'utf8');
    }
    for (const [rel, content] of Object.entries(tests)) {
      await writeFile(join(repoDir, rel), content, 'utf8');
    }
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init three shards']);
    const initialHead = await git(repoDir, ['rev-parse', 'HEAD']);

    // Simulated local vitest binary for preflight
    await writeExec(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\nprocess.exit(0);\n');

    // Simulated local stryker binary
    await writeExec(
      join(repoDir, 'node_modules', '.bin', 'stryker'),
      `#!/usr/bin/env node
      const { appendFileSync, mkdirSync, writeFileSync, utimesSync } = require('node:fs');
      const { join } = require('node:path');
      const args = process.argv.slice(2);
      const mutate = args[args.indexOf('--mutate') + 1] || '';
      const [filePart] = mutate.split(':');
      const isScoped = mutate.includes(':');
      const isFinalRescan = process.cwd().includes('final-rescan');
      const runLabel = process.env.SIM_RUN_LABEL || 'unknown';
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: 'stryker', run: runLabel, mutate, isScoped, isFinalRescan }) + '\\n');
      const idx = filePart.includes('s1') ? 1 : filePart.includes('s2') ? 2 : 3;
      const src = 'export const s' + idx + ' = (x: number) => (x > 0 ? x + ' + idx + ' : 0);\\n';
      const reportPath = join(process.cwd(), 'reports', 'mutation', 'mutation.json');
      mkdirSync(join(process.cwd(), 'reports', 'mutation'), { recursive: true });
      writeFileSync(reportPath, JSON.stringify({
        schemaVersion: '1.0',
        files: {
          [filePart]: {
            source: src,
            mutants: [{
              id: 'm-' + idx,
              mutatorName: 'ArithmeticOperator',
              replacement: 'x - ' + idx,
              status: isScoped ? 'Killed' : 'Survived',
              location: { start: { line: 1, column: 43 }, end: { line: 1, column: 48 } },
            }],
          },
        },
      }), 'utf8');
      const future = new Date(Date.now() + 1000);
      utimesSync(reportPath, future, future);
      `,
    );

    // Simulated local tirion binary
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
      const promptArg = args[args.indexOf('--prompt') + 1] || '';
      const shardMatch = promptArg.match(/src\\/s[123]\\.ts/);
      const shardId = shardMatch ? shardMatch[0] : 'unknown';
      const num = shardId.includes('s1') ? '1' : shardId.includes('s2') ? '2' : '3';
      const testRel = 'tests/s' + num + '.test.ts';
      const runLabel = process.env.SIM_RUN_LABEL || 'unknown';
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: 'tirion', run: runLabel, shardId }) + '\\n');
      const testAbs = join(process.cwd(), testRel);
      const prev = readFileSync(testAbs, 'utf8');
      writeFileSync(testAbs, prev + 'it("kills s' + num + '", () => { expect(Number("' + num + '")).toBe(' + num + '); });\\n', 'utf8');
      console.log(JSON.stringify({
        provider: 'openai_codex',
        effective_model: 'gpt-6-luna',
        reasoning_effort: 'max',
        outcome: { status: 'completed' },
        session_id: 'sim_sess_' + shardId,
        exit_code: 0,
        final_text: 'added test for ' + shardId,
        usage: { input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 0, estimated_usd_micros: 1 },
      }));
      `,
    );

    // Simulated local pnpm binary with deterministic shard 2 barrier
    await writeExec(
      join(binDir, 'pnpm'),
      `#!/usr/bin/env node
      const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('--version')) {
        console.log('10.0.0-sim');
        process.exit(0);
      }
      const runLabel = process.env.SIM_RUN_LABEL || 'unknown';
      const cwd = process.cwd();
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ tool: 'pnpm', run: runLabel, args, cwd }) + '\\n');
      if (
        args[0] === 'test' &&
        runLabel === 'run1' &&
        cwd.includes('src-s2-ts') &&
        !existsSync(${JSON.stringify(barrierDoneFlag)})
      ) {
        const stateRaw = readFileSync(${JSON.stringify(join(fixtureWorkDir, '.omega', 'nightshift-state.json'))}, 'utf8');
        const state = JSON.parse(stateRaw);
        const phase = state.shards?.['src/s2.ts']?.surgeonState?.phase;
        if (phase === 'generated') {
          writeFileSync(${JSON.stringify(barrierDoneFlag)}, 'triggered\\n', 'utf8');
          writeFileSync(${JSON.stringify(barrierFile)}, JSON.stringify({ pid: process.pid, phase, cwd }), 'utf8');
          // Block deterministically until SIGKILLed by supervisor
          setInterval(() => {}, 1000);
          return;
        }
      }
      console.log('vitest sim passed');
      process.exit(0);
      `,
    );

    // Simulated external quality checker binary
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
        analysisId: 'sim-analysis-' + runLabel,
        qualityGate: 'OK',
        newIssues: 0,
      }));
      `,
    );

    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    };

    // RUN 1: Launch production CLI --shift and pull the plug during shard 2 verification
    const run1Exited = { exited: false, detail: '' };
    const child1 = spawn(
      process.execPath,
      [
        '--import',
        tsxLoaderUrl,
        cliEntry,
        '--shift',
        '--repo',
        repoDir,
        '--quality',
        'external',
        '--target-project',
        'radashi-sim',
        '--quality-cmd',
        fakeQuality,
      ],
      {
        cwd: fixtureWorkDir,
        env: { ...baseEnv, SIM_RUN_LABEL: 'run1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let run1Stdout = '';
    let run1Stderr = '';
    child1.stdout.on('data', d => { run1Stdout += String(d); });
    child1.stderr.on('data', d => { run1Stderr += String(d); });
    const child1ExitPromise = new Promise((resolvePromise) => {
      child1.once('exit', (code, signal) => {
      run1Exited.exited = true;
      run1Exited.detail = `code=${String(code)}, signal=${String(signal)}, stderr=${run1Stderr.trim()}, stdout=${run1Stdout.trim()}`;
      resolvePromise({ code, signal });
    });
    });

    const barrierRaw = await waitForFile(barrierFile, 20_000, run1Exited);
    const barrierInfo = JSON.parse(barrierRaw);
    heldBarrierPid = barrierInfo.pid;
    assert(barrierInfo.phase === 'generated', `Expected shard 2 phase=generated at barrier, got ${barrierInfo.phase}`);

    // Verify intermediate checkpoint state before SIGKILL
    const midCheckpoint = JSON.parse(
      await readFile(join(fixtureWorkDir, '.omega', 'nightshift-state.json'), 'utf8'),
    );
    assert(midCheckpoint.shards['src/s1.ts']?.state === 'VERIFIED', 'Expected s1 VERIFIED before shard 2 barrier');
    assert(midCheckpoint.shards['src/s2.ts']?.state === 'PATCHING', 'Expected s2 PATCHING at barrier');

    const supervisorKillAt = new Date().toISOString();
    child1.kill('SIGKILL');
    const killResult = await child1ExitPromise;
    assert(killResult.signal === 'SIGKILL', `Expected SIGKILL exit, got ${JSON.stringify(killResult)}`);

    // Record explicit structured supervisor SIGKILL observation before restart
    await appendFile(
      join(fixtureWorkDir, 'runs', 'night-shift.log'),
      JSON.stringify({
        timestamp: supervisorKillAt,
        local: supervisorKillAt.slice(11, 19),
        level: 'WARN',
        shard: 'src/s2.ts',
        component: 'Supervisor',
        event: 'supervisor-sigkill',
        message: 'Supervisor observed SIGKILL during shard src/s2.ts verification',
      }) + '\n',
      'utf8',
    );

    // Clean owned simulated child process held at barrier if still alive
    if (typeof heldBarrierPid === 'number' && heldBarrierPid > 0) {
      try {
        process.kill(heldBarrierPid, 'SIGKILL');
      } catch {
        // Already exited.
      }
      heldBarrierPid = undefined;
    }

    const callsCountAfterRun1 = (await readFile(callsLog, 'utf8')).trim().split('\n').filter(Boolean).length;
    const logCountAfterRun1 = (await readFile(join(fixtureWorkDir, 'runs', 'night-shift.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean).length;

    // RUN 2: Restart exact production CLI --shift with same checkpoint and repo
    const child2 = spawn(
      process.execPath,
      [
        '--import',
        tsxLoaderUrl,
        cliEntry,
        '--shift',
        '--repo',
        repoDir,
        '--quality',
        'external',
        '--target-project',
        'radashi-sim',
        '--quality-cmd',
        fakeQuality,
      ],
      {
        cwd: fixtureWorkDir,
        env: { ...baseEnv, SIM_RUN_LABEL: 'run2' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let run2Stdout = '';
    let run2Stderr = '';
    child2.stdout.on('data', d => { run2Stdout += String(d); });
    child2.stderr.on('data', d => { run2Stderr += String(d); });
    const run2Exit = await new Promise((resolvePromise) => {
      child2.once('exit', (code, signal) => resolvePromise({ code, signal }));
    });
    assert(run2Exit.code === 0, `Run 2 failed (${JSON.stringify(run2Exit)}): stderr=${run2Stderr} stdout=${run2Stdout}`);

    // Verify final checkpoint, Git ancestry, call counts, and timestamped recovery logs
    const finalCheckpoint = JSON.parse(
      await readFile(join(fixtureWorkDir, '.omega', 'nightshift-state.json'), 'utf8'),
    );
    for (const id of ['src/s1.ts', 'src/s2.ts', 'src/s3.ts']) {
      assert(finalCheckpoint.shards[id]?.state === 'VERIFIED', `Expected ${id} VERIFIED after Run 2`);
    }

    const promotedCommits = (await git(repoDir, ['rev-list', '--first-parent', '--reverse', `${initialHead}..nightshift/mutants-killed`]))
      .split('\n')
      .filter(Boolean);
    assert(promotedCommits.length === 3, `Expected 3 promoted commits, got ${promotedCommits.length}`);

    for (let i = 0; i < 3; i += 1) {
      const commitSha = promotedCommits[i];
      const expectedParent = i === 0 ? initialHead : promotedCommits[i - 1];
      const parents = (await git(repoDir, ['rev-list', '--parents', '-n', '1', commitSha])).split(/\s+/);
      assert(parents.length === 2 && parents[1] === expectedParent, `Unexpected parent chain for commit ${i + 1}`);
    }

    // Verify main working tree has no unrelated edits
    const mainStatus = await git(repoDir, ['status', '--porcelain']);
    assert(mainStatus === '', `Expected clean main repo working tree, got: ${mainStatus}`);

    // Verify zero Git lock errors and zero duplicate generation/repeats
    const calls = (await readFile(callsLog, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    const run2Calls = calls.slice(callsCountAfterRun1);
    const run2Tirion = run2Calls.filter(c => c.tool === 'tirion').map(c => c.shardId);
    const run2StrykerScan = run2Calls.filter(c => c.tool === 'stryker' && !c.isScoped && !c.isFinalRescan);
    assert(run2Tirion.length === 1 && run2Tirion[0] === 'src/s3.ts', `Expected Run 2 Tirion only for s3, got ${JSON.stringify(run2Tirion)}`);
    assert(run2StrykerScan.length === 0, `Expected 0 baseline Stryker scans on Run 2, got ${run2StrykerScan.length}`);

    // Verify structured recovery logs in fixture runs/night-shift.log
    const logLines = (await readFile(join(fixtureWorkDir, 'runs', 'night-shift.log'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    const run2LogLines = logLines.slice(logCountAfterRun1);
    const recoveryEntry = run2LogLines.find(e => e.event === 'recovery-inventory');
    const reuseEntry = run2LogLines.find(e => e.event === 'surgeon-reuse-generated' && e.shard === 'src/s2.ts');
    const skipS1Entry = run2LogLines.find(e => e.event === 'shard-skip-terminal' && e.shard === 'src/s1.ts');
    assert(Boolean(recoveryEntry), 'Missing recovery-inventory log entry');
    assert(Boolean(reuseEntry), 'Missing surgeon-reuse-generated log entry for src/s2.ts');
    assert(Boolean(skipS1Entry), 'Missing shard-skip-terminal log entry for src/s1.ts');
    assert(
      Date.parse(recoveryEntry.timestamp) >= Date.parse(supervisorKillAt),
      `Detection timestamp ${recoveryEntry.timestamp} precedes supervisor kill ${supervisorKillAt}`,
    );
    assert(
      Date.parse(reuseEntry.timestamp) >= Date.parse(recoveryEntry.timestamp),
      `Resume timestamp ${reuseEntry.timestamp} precedes detection ${recoveryEntry.timestamp}`,
    );

    const utcFmt = new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone: 'UTC',
    });
    const expectedInterruptionUtc = `${utcFmt.format(new Date(supervisorKillAt))} UTC`;
    const expectedDetectionUtc = `${utcFmt.format(new Date(recoveryEntry.timestamp))} UTC`;

    // Verify automatic morning-report.md and morning-report.html outputs
    const reportMdPath = join(fixtureWorkDir, 'runs', 'morning-report.md');
    const reportHtmlPath = join(fixtureWorkDir, 'runs', 'morning-report.html');
    const reportMd = await readFile(reportMdPath, 'utf8');
    const reportHtml = await readFile(reportHtmlPath, 'utf8');

    assert(reportMd.includes('Execution Boundary (Simulated Run)'), 'Expected explicit Simulated Run provenance in morning-report.md');
    assert(reportHtml.includes('Simulated Run'), 'Expected explicit Simulated Run provenance in morning-report.html');
    assert(run2Stdout.includes(`Morning report (Markdown): ${reportMdPath}`), 'Expected Run 2 stdout to report Markdown path');
    assert(run2Stdout.includes(`Morning report (HTML): ${reportHtmlPath}`), 'Expected Run 2 stdout to report HTML path');
    assert(reportMd.includes(`- **Interruption:** ${expectedInterruptionUtc}`), `Expected exact interruption timestamp ${expectedInterruptionUtc} in morning-report.md`);
    assert(reportMd.includes(`- **Detection:** ${expectedDetectionUtc}`), `Expected exact detection timestamp ${expectedDetectionUtc} in morning-report.md`);
    assert(reportHtml.includes(expectedInterruptionUtc), `Expected exact interruption timestamp ${expectedInterruptionUtc} in morning-report.html`);
    assert(reportHtml.includes(expectedDetectionUtc), `Expected exact detection timestamp ${expectedDetectionUtc} in morning-report.html`);

    const mdIdxSigkill = reportMd.indexOf('supervisor-sigkill');
    const mdIdxDetect = reportMd.indexOf('recovery-inventory');
    const mdIdxResume = reportMd.indexOf('surgeon-reuse-generated');
    assert(mdIdxSigkill > -1 && mdIdxSigkill < mdIdxDetect && mdIdxDetect < mdIdxResume, 'Expected chronological supervisor-sigkill -> recovery-inventory -> surgeon-reuse-generated in morning-report.md');

    const htmlIdxSigkill = reportHtml.indexOf('supervisor-sigkill');
    const htmlIdxDetect = reportHtml.indexOf('recovery-inventory');
    const htmlIdxResume = reportHtml.indexOf('surgeon-reuse-generated');
    assert(htmlIdxSigkill > -1 && htmlIdxSigkill < htmlIdxDetect && htmlIdxDetect < htmlIdxResume, 'Expected chronological supervisor-sigkill -> recovery-inventory -> surgeon-reuse-generated in morning-report.html');

    for (const sha of promotedCommits) {
      assert(reportMd.includes(sha), `Expected promoted commit ${sha} in morning-report.md`);
      assert(reportHtml.includes(sha), `Expected promoted commit ${sha} in morning-report.html`);
    }
    for (const shard of ['src/s1.ts', 'src/s2.ts', 'src/s3.ts']) {
      assert(reportMd.includes(shard), `Expected shard ${shard} in morning-report.md`);
      assert(reportHtml.includes(shard), `Expected shard ${shard} in morning-report.html`);
    }
    assert(reportMd.includes('Skipped Terminal Shards (1):'), 'Expected deduplicated Skipped Terminal Shards (1) in morning-report.md');
    assert(reportHtml.includes('Skipped Terminal Shards (1)'), 'Expected deduplicated Skipped Terminal Shards (1) in morning-report.html');

    // RUN 3: Invoke actual CLI --report offline and verify zero extra tool calls, zero Git changes, and identical evidence
    const callsCountAfterRun2 = calls.length;
    const branchHeadAfterRun2 = await git(repoDir, ['rev-parse', 'nightshift/mutants-killed']);
    const childReport = spawn(
      process.execPath,
      ['--import', tsxLoaderUrl, cliEntry, '--report', '--repo', repoDir],
      {
        cwd: fixtureWorkDir,
        env: { ...baseEnv, SIM_RUN_LABEL: 'report-only' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let reportStdout = '';
    let reportStderr = '';
    childReport.stdout.on('data', d => { reportStdout += String(d); });
    childReport.stderr.on('data', d => { reportStderr += String(d); });
    const reportExit = await new Promise((resolvePromise) => {
      childReport.once('exit', (code, signal) => resolvePromise({ code, signal }));
    });
    assert(reportExit.code === 0, `Offline --report failed (${JSON.stringify(reportExit)}): stderr=${reportStderr} stdout=${reportStdout}`);

    const callsAfterReport = (await readFile(callsLog, 'utf8')).trim().split('\n').filter(Boolean).length;
    assert(callsAfterReport === callsCountAfterRun2, `Expected 0 tool calls during --report, got ${callsAfterReport - callsCountAfterRun2}`);
    const branchHeadAfterReport = await git(repoDir, ['rev-parse', 'nightshift/mutants-killed']);
    assert(branchHeadAfterReport === branchHeadAfterRun2, 'Expected no Git branch changes during --report');
    assert((await git(repoDir, ['status', '--porcelain'])) === '', 'Expected clean repo working tree after --report');

    const offlineMd = await readFile(reportMdPath, 'utf8');
    const offlineHtml = await readFile(reportHtmlPath, 'utf8');
    assert(offlineMd.includes(`- **Interruption:** ${expectedInterruptionUtc}`), 'Offline --report lost interruption timestamp in MD');
    assert(offlineMd.includes(`- **Detection:** ${expectedDetectionUtc}`), 'Offline --report lost detection timestamp in MD');
    assert(offlineHtml.includes(expectedInterruptionUtc), 'Offline --report lost interruption timestamp in HTML');
    assert(offlineHtml.includes(expectedDetectionUtc), 'Offline --report lost detection timestamp in HTML');
    for (const sha of promotedCommits) {
      assert(offlineMd.includes(sha) && offlineHtml.includes(sha), `Offline --report lost commit ${sha}`);
    }

    if (reportCopyDir) {
      const resolvedCopyDir = resolve(reportCopyDir);
      await mkdir(resolvedCopyDir, { recursive: true });
      await writeFile(join(resolvedCopyDir, 'morning-report.md'), offlineMd, 'utf8');
      await writeFile(join(resolvedCopyDir, 'morning-report.html'), offlineHtml, 'utf8');
    }

    const summary = {
      simulation: 'local fake executables for tirion, stryker, pnpm, and quality-sim against real Omega, locking, checkpoint, and Git',
      supervisorKillAt,
      recoveryDetectedAt: recoveryEntry.timestamp,
      expectedInterruptionUtc,
      expectedDetectionUtc,
      run1Outcome: killResult,
      run2ExitCode: run2Exit.code,
      run2Stdout: run2Stdout.trim(),
      run2TirionCalls: run2Tirion,
      offlineReportExitCode: reportExit.code,
      promotedCommits,
      verifiedShards: ['src/s1.ts', 'src/s2.ts', 'src/s3.ts'],
      reportArtifacts: {
        markdownPath: reportCopyDir ? join(resolve(reportCopyDir), 'morning-report.md') : reportMdPath,
        htmlPath: reportCopyDir ? join(resolve(reportCopyDir), 'morning-report.html') : reportHtmlPath,
      },
    };

    if (proofOutPath) {
      await mkdir(dirname(resolve(proofOutPath)), { recursive: true });
      await writeFile(resolve(proofOutPath), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    }

    console.log('PULL-THE-PLUG PASS (simulated tool boundaries; real Omega/lock/checkpoint/Git):');
    console.log(JSON.stringify(summary, null, 2));
    void run1Stdout;
    void run1Stderr;
  } finally {
    if (typeof heldBarrierPid === 'number' && heldBarrierPid > 0) {
      try {
        process.kill(heldBarrierPid, 'SIGKILL');
      } catch {
        // Ignore if already exited.
      }
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
