import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
import {
  checkScaffold,
  REQUIRED_PRODUCTION_ENTRIES,
} from '../scripts/check-scaffold.js';

describe('check-scaffold release guard', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-scaffold-guard-'));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  async function seedValidProductionLayout(): Promise<void> {
    for (const relPath of REQUIRED_PRODUCTION_ENTRIES) {
      const fullPath = join(tempRoot, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      if (relPath === 'package.json') {
        await writeFile(fullPath, JSON.stringify({
          name: 'stryker-nightshift',
          private: true,
          scripts: {
            start: 'tsx src/cli.ts',
            quickstart: 'node scripts/test-pull-the-plug.mjs',
            'check:scaffold': 'tsx scripts/check-scaffold.ts',
          },
        }), 'utf8');
      } else if (relPath === 'src/crew/nightshiftCrew.ts') {
        await writeFile(fullPath, `
          import { AgentWorkflowRunner, OmegaRuntime, defineWorkflow } from '@future-agi/omega-core';
          export { AgentWorkflowRunner, OmegaRuntime, defineWorkflow };
        `, 'utf8');
      } else {
        await writeFile(fullPath, '// production module\n', 'utf8');
      }
    }
  }

  it('passes on the actual repository', () => {
    const projectRoot = join(import.meta.dirname, '..');
    const res = checkScaffold(projectRoot);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it('rejects scaffold regressions and cannot be bypassed via OMEGA_ALLOW_SCAFFOLD_TOOLS', async () => {
    await seedValidProductionLayout();
    await writeFile(
      join(tempRoot, 'tools.ts'),
      'export const x = { replaceBeforeProduction: true };\n',
      'utf8',
    );
    await writeFile(
      join(tempRoot, 'omega.capabilities.json'),
      JSON.stringify({ tools: [{ result: { scaffoldStatus: 'stubbed' } }] }),
      'utf8',
    );
    await writeFile(
      join(tempRoot, 'quickstart.ts'),
      'import { EchoModelProvider } from "@future-agi/omega-core";\n',
      'utf8',
    );

    const prev = process.env.OMEGA_ALLOW_SCAFFOLD_TOOLS;
    process.env.OMEGA_ALLOW_SCAFFOLD_TOOLS = '1';
    try {
      const res = checkScaffold(tempRoot);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes('tools.ts'))).toBe(true);
      expect(res.errors.some((e) => e.includes('omega.capabilities.json'))).toBe(true);
      expect(res.errors.some((e) => e.includes('quickstart.ts'))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.OMEGA_ALLOW_SCAFFOLD_TOOLS;
      else process.env.OMEGA_ALLOW_SCAFFOLD_TOOLS = prev;
    }
  });

  it('rejects missing required production entries, EchoModelProvider in crew, non-private package, or stale scripts', async () => {
    await seedValidProductionLayout();
    await rm(join(tempRoot, 'src/cli.ts'));
    await writeFile(
      join(tempRoot, 'src/crew/nightshiftCrew.ts'),
      'import { EchoModelProvider } from "@future-agi/omega-core";\n',
      'utf8',
    );
    await writeFile(
      join(tempRoot, 'package.json'),
      JSON.stringify({
        name: 'stryker-nightshift',
        private: false,
        scripts: { workflow: 'omega workflow run omega.workflow.json' },
      }),
      'utf8',
    );

    const res = checkScaffold(tempRoot);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('Missing required production entry: src/cli.ts'))).toBe(true);
    expect(res.errors.some((e) => e.includes('EchoModelProvider'))).toBe(true);
    expect(res.errors.some((e) => e.includes('"private": true'))).toBe(true);
    expect(res.errors.some((e) => e.includes('retired scaffold artifact'))).toBe(true);
  });

  it('verifies actual npm pack --dry-run --json manifest includes required files and excludes workspace-only decoys', async () => {
    const projectRoot = join(import.meta.dirname, '..');
    const pkgRaw = await readFile(join(projectRoot, 'package.json'), 'utf8');
    await writeFile(join(tempRoot, 'package.json'), pkgRaw, 'utf8');
    await writeFile(join(tempRoot, 'LICENSE'), 'MIT License\n', 'utf8');
    await writeFile(join(tempRoot, 'README.md'), '# Stryker Nightshift\n', 'utf8');
    await writeFile(join(tempRoot, '.env.example'), '# SONAR_TOKEN=\n', 'utf8');
    await writeFile(join(tempRoot, 'tsconfig.json'), '{}\n', 'utf8');
    await writeFile(join(tempRoot, 'sonar-project.properties'), 'sonar.projectKey=test\n', 'utf8');

    for (const rel of [
      'src/cli.ts',
      'scripts/nightshift.ts',
      'templates/sonar-project.properties',
      'tests/fixtures/radashi-mutation.json',
    ]) {
      await mkdir(dirname(join(tempRoot, rel)), { recursive: true });
      await writeFile(join(tempRoot, rel), '// required\n', 'utf8');
    }

    // Workspace-only decoys that must NOT appear in tarball
    for (const decoy of [
      '.agents/skills/demo/SKILL.md',
      'AGENTS.md',
      'ARCHITECTURE.md',
      'INTERNAL_NOTES.md',
      '.env',
      '.env.local',
      '.omega/nightshift-state.json',
      'runs/morning-report.html',
      'dist/cli.js',
      'coverage/lcov.info',
      'tests/unit.test.ts',
    ]) {
      await mkdir(dirname(join(tempRoot, decoy)), { recursive: true });
      await writeFile(join(tempRoot, decoy), 'DECOY\n', 'utf8');
    }

    const { stdout } = await execFileAsync(
      'npm',
      ['pack', '--dry-run', '--json', '--ignore-scripts'],
      { cwd: tempRoot, encoding: 'utf8' },
    );
    const parsed = JSON.parse(stdout) as
      | Array<{ files: Array<{ path: string }> }>
      | Record<string, { files: Array<{ path: string }> }>;
    const pkgManifest = Array.isArray(parsed) ? parsed[0] : parsed['stryker-nightshift'] ?? Object.values(parsed)[0];
    const packedPaths = new Set((pkgManifest?.files ?? []).map((f) => f.path));

    expect(packedPaths.has('package.json')).toBe(true);
    expect(packedPaths.has('LICENSE')).toBe(true);
    expect(packedPaths.has('README.md')).toBe(true);
    expect(packedPaths.has('.env.example')).toBe(true);
    expect(packedPaths.has('tsconfig.json')).toBe(true);
    expect(packedPaths.has('sonar-project.properties')).toBe(true);
    expect(packedPaths.has('src/cli.ts')).toBe(true);
    expect(packedPaths.has('scripts/nightshift.ts')).toBe(true);
    expect(packedPaths.has('templates/sonar-project.properties')).toBe(true);
    expect(packedPaths.has('tests/fixtures/radashi-mutation.json')).toBe(true);

    for (const path of packedPaths) {
      expect(path).not.toMatch(/^\.agents\//);
      expect(path).not.toMatch(/^\.omega\//);
      expect(path).not.toMatch(/^runs\//);
      expect(path).not.toMatch(/^dist\//);
      expect(path).not.toMatch(/^coverage\//);
      expect(path).not.toBe('AGENTS.md');
      expect(path).not.toBe('ARCHITECTURE.md');
      expect(path).not.toBe('INTERNAL_NOTES.md');
      expect(path).not.toBe('.env');
      expect(path).not.toBe('.env.local');
      expect(path).not.toBe('tests/unit.test.ts');
    }
  });
});
