import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..');
const cliEntry = join(projectRoot, 'src', 'cli.ts');

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

async function writeExec(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  await chmod(filePath, 0o755);
}

async function hasIncompleteCheckpoint(statePath: string): Promise<boolean> {
  try {
    const raw = await readFile(statePath, 'utf8');
    const cp = JSON.parse(raw) as { shards?: Record<string, { state?: string }> };
    const states = Object.values(cp.shards ?? {}).map(s => s.state);
    if (states.length === 0) return false;
    return states.some(s => s !== 'VERIFIED' && s !== 'NO_ACTIONABLE' && s !== 'EQUIVALENT_SKIP' && s !== 'DEFERRED_TO_HUMAN');
  } catch {
    return false;
  }
}

async function setupDisposableWorkspace(demoRoot: string, quickMode: boolean): Promise<{
  workDir: string;
  repoDir: string;
  binDir: string;
}> {
  const workDir = join(demoRoot, 'workspace');
  const repoDir = join(demoRoot, 'repo');
  const binDir = join(demoRoot, 'sim-bin');

  await rm(demoRoot, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'tests'), { recursive: true });
  await mkdir(binDir, { recursive: true });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Nightshift Judge Demo']);
  await git(repoDir, ['config', 'user.email', 'demo@nightshift.local']);
  await writeFile(join(repoDir, '.gitignore'), 'node_modules/\nreports/\n', 'utf8');

  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo-judge-repo', private: true, scripts: { test: 'vitest run' } }, null, 2) + '\n',
    'src/s1.ts': 'export const s1 = (x: number) => (x > 0 ? x + 1 : 0);\n',
    'src/s2.ts': 'export const s2 = (x: number) => (x > 0 ? x + 2 : 0);\n',
    'src/s3.ts': 'export const s3 = (x: number) => (x > 0 ? x + 3 : 0);\n',
    'tests/s1.test.ts': 'import { expect, it } from "vitest";\nit("base s1", () => { expect(1).toBe(1); });\n',
    'tests/s2.test.ts': 'import { expect, it } from "vitest";\nit("base s2", () => { expect(1).toBe(1); });\n',
    'tests/s3.test.ts': 'import { expect, it } from "vitest";\nit("base s3", () => { expect(1).toBe(1); });\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    await writeFile(join(repoDir, rel), content, 'utf8');
  }
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init 3-shard demo repo']);

  await writeExec(join(repoDir, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\nprocess.exit(0);\n');

  await writeExec(
    join(repoDir, 'node_modules', '.bin', 'stryker'),
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync, utimesSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const mutate = args[args.indexOf('--mutate') + 1] || '';
const [filePart] = mutate.split(':');
const isScoped = mutate.includes(':');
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

  const delayMs = quickMode ? 50 : 1500;
  await writeExec(
    join(binDir, 'tirion'),
    `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('tirion 0.5.0-demo');
  process.exit(0);
}
const promptArg = args[args.indexOf('--prompt') + 1] || '';
const shardMatch = promptArg.match(/src\\/s[123]\\.ts/);
const shardId = shardMatch ? shardMatch[0] : 'src/s1.ts';
const num = shardId.includes('s1') ? '1' : shardId.includes('s2') ? '2' : '3';
const testAbs = join(process.cwd(), 'tests/s' + num + '.test.ts');
setTimeout(() => {
  const prev = readFileSync(testAbs, 'utf8');
  writeFileSync(testAbs, prev + 'it("kills s' + num + '", () => { expect(' + num + ').toBe(' + num + '); });\\n', 'utf8');
  console.log(JSON.stringify({
    provider: 'openai_codex',
    effective_model: 'gpt-6-luna',
    outcome: { status: 'completed' },
    final_text: 'Added unit test for ' + shardId,
    session_id: 'demo_sess_' + shardId,
    exit_code: 0,
    usage: { input_tokens: 450, output_tokens: 120, reasoning_output_tokens: 40, estimated_usd_micros: 1500 },
  }));
}, ${delayMs});
`,
  );

  await writeExec(
    join(binDir, 'quality-sim'),
    `#!/usr/bin/env node
console.log(JSON.stringify({
  projectKey: process.env.NIGHTSHIFT_TARGET_PROJECT,
  diffHash: process.env.NIGHTSHIFT_DIFF_HASH,
  analysisId: 'demo-analysis',
  qualityGate: 'OK',
  newIssues: 0,
}));
`,
  );

  return { workDir, repoDir, binDir };
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const quickMode = args.has('--quick');
  const demoRoot = join(tmpdir(), 'stryker-nightshift-demo-judge');
  const workDir = join(demoRoot, 'workspace');
  const repoDir = join(demoRoot, 'repo');
  const binDir = join(demoRoot, 'sim-bin');
  const statePath = join(workDir, '.omega', 'nightshift-state.json');

  const resuming = !args.has('--fresh') && (await hasIncompleteCheckpoint(statePath));
  if (!resuming) {
    await setupDisposableWorkspace(demoRoot, quickMode);
  } else {
    await stat(repoDir);
  }

  const tsxBin = join(projectRoot, 'node_modules', '.bin', 'tsx');
  const child = spawn(
    tsxBin,
    [cliEntry, '--shift', '--repo', repoDir, '--quality', 'external', '--quality-cmd', 'quality-sim', '--target-project', 'demo-judge-target', '--no-final-rescan'],
    {
      cwd: workDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      },
    },
  );

  console.log('============================================================');
  console.log(`Stryker Nightshift Judge Demo (${resuming ? 'CRASH RECOVERY RESUME' : 'FRESH 3-SHARD SHIFT'})`);
  console.log(`Demo Workspace: ${demoRoot}`);
  console.log(`Worker PID:     ${child.pid ?? 'unknown'}`);
  console.log(`To test crash recovery: kill -9 ${child.pid ?? '<PID>'} && npm run demo:judge`);
  console.log('============================================================');

  const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('exit', (code, signal) => {
      if (signal) {
        console.log(`\nDemo process terminated by signal ${signal}. Re-run "npm run demo:judge" to observe instant crash recovery.`);
        resolveExit(1);
        return;
      }
      resolveExit(code ?? 1);
    });
  });

  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error(`Demo failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
