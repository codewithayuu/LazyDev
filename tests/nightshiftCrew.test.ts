import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runNightshiftCrew } from '../src/crew/nightshiftCrew.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';

const execFileAsync = promisify(execFile);

let tempRoot: string;
let repoDir: string;
let statePath: string;
let logPath: string;

const sourceCode = 'export const fn = (x: number) => (x > 0 ? x + 1 : 0);\n';

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function installFakeStryker(
  targetRepo: string,
  survivingFiles: readonly string[],
): Promise<string> {
  const binDir = join(targetRepo, 'node_modules', '.bin');
  const binPath = join(binDir, 'stryker');
  const callsPath = join(targetRepo, '.stryker-crew-calls.log');
  await mkdir(binDir, { recursive: true });

  const script = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const target = args[args.indexOf('--mutate') + 1];
appendFileSync(${JSON.stringify(callsPath)}, target + '\\n', 'utf8');
const survivors = new Set(${JSON.stringify(survivingFiles)});
const status = survivors.has(target) ? 'Survived' : 'Killed';
const report = {
  schemaVersion: '1.0',
  files: {
    [target]: {
      source: ${JSON.stringify(sourceCode)},
      mutants: [{
        id: 'm-1',
        mutatorName: 'ArithmeticOperator',
        replacement: 'x - 1',
        status,
        location: { start: { line: 1, column: 44 }, end: { line: 1, column: 49 } },
      }],
    },
  },
};
mkdirSync('reports/mutation', { recursive: true });
writeFileSync('reports/mutation/mutation.json', JSON.stringify(report), 'utf8');
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return callsPath;
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-crew-'));
  repoDir = join(tempRoot, 'repo');
  statePath = join(tempRoot, '.omega', 'nightshift-state.json');
  logPath = join(tempRoot, 'runs', 'night-shift.log');
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it('executes Omega Scout -> Triage workflow, enforces HEAD-tracked tests, persists NO_ACTIONABLE, and reuses TRIAGED on restart', async () => {
  await writeFile(join(repoDir, 'src', 'alpha.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'src', 'clean.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'src', 'untracked.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'src', 'missing.ts'), sourceCode, 'utf8');

  await writeFile(join(repoDir, 'tests', 'alpha.test.ts'), 'export {};\n', 'utf8');
  await writeFile(join(repoDir, 'tests', 'clean.test.ts'), 'export {};\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init tracked files']);

  // Create tests/untracked.test.ts AFTER commit (untracked at HEAD).
  await writeFile(join(repoDir, 'tests', 'untracked.test.ts'), 'export {};\n', 'utf8');

  const callsPath = await installFakeStryker(repoDir, [
    'src/alpha.ts',
    'src/untracked.ts',
    'src/missing.ts',
  ]);

  const store1 = new CheckpointStore(statePath);
  const logger1 = new Logger({ path: logPath });
  const run1 = await runNightshiftCrew({ repoPath: repoDir, store: store1, logger: logger1 });

  expect(run1.workflowId).toBe('stryker-nightshift-scout-triage');
  expect(run1.workflowStatus).toBe('succeeded');
  expect(run1.executedSteps).toEqual(['Scout', 'Triage']);
  expect(run1.scout.scanned).toEqual([
    'src/alpha.ts',
    'src/clean.ts',
    'src/missing.ts',
    'src/untracked.ts',
  ]);
  expect(run1.noActionable).toEqual(['src/clean.ts']);
  expect(run1.handoffs).toHaveLength(1);
  expect(run1.handoffs[0]).toMatchObject({
    shardId: 'src/alpha.ts',
    testPath: 'tests/alpha.test.ts',
    actionableCount: 1,
  });
  expect(run1.deferred.map(d => d.shardId)).toEqual(['src/missing.ts', 'src/untracked.ts']);
  expect(run1.deferred.find(d => d.shardId === 'src/untracked.ts')?.reason).toContain('untracked or missing at target Git HEAD');

  const saved = await new CheckpointStore(statePath).load();
  expect(saved?.shards['src/alpha.ts']?.state).toBe('TRIAGED');
  expect(saved?.shards['src/clean.ts']?.state).toBe('NO_ACTIONABLE');
  expect(saved?.shards['src/missing.ts']?.state).toBe('DEFERRED_TO_HUMAN');
  expect(saved?.shards['src/untracked.ts']?.state).toBe('DEFERRED_TO_HUMAN');

  // Fresh store restart: must skip terminals and reuse TRIAGED without calling Stryker or re-triaging.
  await rm(join(repoDir, 'node_modules', '.bin', 'stryker'));
  const store2 = new CheckpointStore(statePath);
  const logger2 = new Logger({ path: logPath });
  const run2 = await runNightshiftCrew({ repoPath: repoDir, store: store2, logger: logger2 });

  expect(run2.workflowStatus).toBe('succeeded');
  expect(run2.scout.scanned).toEqual([]);
  expect(run2.reusedTriaged).toEqual(['src/alpha.ts']);
  expect(run2.handoffs).toEqual(run1.handoffs);
  expect(run2.skippedTerminal).toEqual([
    'src/clean.ts',
    'src/missing.ts',
    'src/untracked.ts',
  ]);

  const calls = (await readFile(callsPath, 'utf8')).trim().split('\n');
  expect(calls).toHaveLength(4);
});

it('resumes SCANNED shards without rescanning, skips terminals, and leaves PATCHING for recovery', async () => {
  await writeFile(join(repoDir, 'src', 'a.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'src', 'b.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'src', 'c.ts'), sourceCode, 'utf8');
  await writeFile(join(repoDir, 'tests', 'a.test.ts'), 'export {};\n', 'utf8');
  await writeFile(join(repoDir, 'tests', 'b.test.ts'), 'export {};\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);

  const store = new CheckpointStore(statePath);
  await store.loadOrInit(['src/a.ts', 'src/b.ts', 'src/c.ts'], { repoPath: repoDir });

  // a.ts -> SCANNED
  await store.transition('src/a.ts', 'SCANNED', {
    clusters: [{
      filePath: 'src/a.ts',
      startLine: 1,
      endLine: 1,
      mutants: [{
        id: 'm1',
        filePath: 'src/a.ts',
        mutatorName: 'ArithmeticOperator',
        original: 'x + 1',
        replacement: 'x - 1',
        status: 'Survived',
        location: { start: { line: 1, column: 44 }, end: { line: 1, column: 49 } },
      }],
    }],
  });

  // b.ts -> PATCHING
  await store.transition('src/b.ts', 'SCANNED');
  await store.transition('src/b.ts', 'TRIAGED');
  await store.transition('src/b.ts', 'PATCHING', { attempts: 1 });

  // c.ts -> VERIFIED
  await store.transition('src/c.ts', 'SCANNED');
  await store.transition('src/c.ts', 'TRIAGED');
  await store.transition('src/c.ts', 'PATCHING');
  await store.transition('src/c.ts', 'VERIFIED', { commitSha: 'abc123' });

  const logger = new Logger({ path: logPath });
  const res = await runNightshiftCrew({
    repoPath: repoDir,
    store: new CheckpointStore(statePath),
    logger,
  });

  expect(res.scout.scanned).toEqual([]);
  expect(res.scout.reusedScanned).toEqual(['src/a.ts']);
  expect(res.leftForRecovery).toEqual(['src/b.ts']);
  expect(res.skippedTerminal).toEqual(['src/c.ts']);
  expect(res.handoffs).toHaveLength(1);
  expect(res.handoffs[0]?.shardId).toBe('src/a.ts');

  const after = await new CheckpointStore(statePath).load();
  expect(after?.shards['src/a.ts']?.state).toBe('TRIAGED');
  expect(after?.shards['src/b.ts']?.state).toBe('PATCHING');
  expect(after?.shards['src/c.ts']?.state).toBe('VERIFIED');
});
