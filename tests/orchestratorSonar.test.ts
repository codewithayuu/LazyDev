import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIVE_SONAR_INTEGRATION_DEPENDENCY } from '../src/crew/qualityAdapter.js';
import { createSonarCloudEuQualityChecker } from '../src/crew/sonarCloudQuality.js';
import {
  checkOrchestratorSonarReadiness,
  parseSonarProperties,
  resolveTrustedSonarScanner,
  runOrchestratorSonarAnalysis,
} from '../src/sonar/orchestratorSonar.js';

const execFileAsync = promisify(execFile);

describe('orchestrator SonarQube Cloud EU readiness & opt-in analysis', () => {
  let tempRoot: string;
  let scannerBin: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-orch-sonar-'));
    await mkdir(join(tempRoot, 'src'), { recursive: true });
    await mkdir(join(tempRoot, 'tests'), { recursive: true });
    await mkdir(join(tempRoot, 'coverage'), { recursive: true });
    await mkdir(join(tempRoot, 'bin'), { recursive: true });

    await writeFile(join(tempRoot, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    await writeFile(join(tempRoot, 'tests', 'index.test.ts'), 'export {};\n', 'utf8');
    await writeFile(
      join(tempRoot, 'coverage', 'lcov.info'),
      'TN:\nSF:src/index.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n',
      'utf8',
    );
    await writeFile(
      join(tempRoot, 'sonar-project.properties'),
      [
        'sonar.projectKey=codewithayuu_stryker-nightshift',
        'sonar.organization=codewithayuu',
        'sonar.sources=src',
        'sonar.tests=tests',
        'sonar.test.inclusions=tests/**/*.test.ts',
        'sonar.javascript.lcov.reportPaths=coverage/lcov.info',
      ].join('\n') + '\n',
      'utf8',
    );

    scannerBin = join(tempRoot, 'bin', 'sonar-scanner');
    await writeFile(scannerBin, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(scannerBin, 0o755);
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('parses properties and passes offline readiness when sources, nonempty lcov, identity, scanner, and token are present', async () => {
    const parsed = parseSonarProperties('# comment\nsonar.projectKey = abc\nsonar.organization=org\n');
    expect(parsed).toEqual({ 'sonar.projectKey': 'abc', 'sonar.organization': 'org' });

    const res = await checkOrchestratorSonarReadiness({
      rootDir: tempRoot,
      env: {
        PATH: `${join(tempRoot, 'bin')}:${process.env.PATH ?? ''}`,
        SONAR_TOKEN: 'sonar-secret-token-xyz',
      },
    });

    expect(res.ok).toBe(true);
    expect(res.organization).toBe('codewithayuu');
    expect(res.projectKey).toBe('codewithayuu_stryker-nightshift');
    expect(res.errors).toEqual([]);
    const credCheck = res.checks.find(c => c.name === 'credentials');
    expect(credCheck?.status).toBe('configured');
    expect(credCheck?.detail).not.toContain('sonar-secret-token-xyz');
  });

  it('supports safe env overrides and rejects invalid identity overrides', async () => {
    const overridden = await checkOrchestratorSonarReadiness({
      rootDir: tempRoot,
      env: {
        PATH: `${join(tempRoot, 'bin')}:${process.env.PATH ?? ''}`,
        SONAR_TOKEN: 'tok',
        NIGHTSHIFT_ORCHESTRATOR_SONAR_ORG: 'custom-org',
        NIGHTSHIFT_ORCHESTRATOR_SONAR_PROJECT: 'custom_proj',
      },
    });
    expect(overridden.ok).toBe(true);
    expect(overridden.organization).toBe('custom-org');
    expect(overridden.projectKey).toBe('custom_proj');

    const badOverride = await checkOrchestratorSonarReadiness({
      rootDir: tempRoot,
      env: {
        PATH: `${join(tempRoot, 'bin')}:${process.env.PATH ?? ''}`,
        SONAR_TOKEN: 'tok',
        NIGHTSHIFT_ORCHESTRATOR_SONAR_PROJECT: 'bad project with spaces',
      },
    });
    expect(badOverride.ok).toBe(false);
    expect(badOverride.checks.find(c => c.name === 'identity')?.status).toBe('invalid');
  });

  it('reports clear diagnostics for missing/empty LCOV, missing scanner, and missing SONAR_TOKEN', async () => {
    await writeFile(join(tempRoot, 'coverage', 'lcov.info'), '', 'utf8');
    const res = await checkOrchestratorSonarReadiness({
      rootDir: tempRoot,
      scannerCommand: 'missing-sonar-scanner-bin',
      env: { PATH: '' },
    });

    expect(res.ok).toBe(false);
    expect(res.checks.find(c => c.name === 'lcov')?.status).toBe('missing');
    expect(res.checks.find(c => c.name === 'scanner')?.status).toBe('missing');
    expect(res.checks.find(c => c.name === 'credentials')?.status).toBe('missing');
    expect(res.errors.some(e => e.includes('LCOV'))).toBe(true);
    expect(res.errors.some(e => e.includes('SONAR_TOKEN'))).toBe(true);
  });

  it('requires explicit opt-in for analysis and passes SONAR_TOKEN via env only (never CLI args)', async () => {
    const blocked = await runOrchestratorSonarAnalysis({
      rootDir: tempRoot,
      env: {
        PATH: `${join(tempRoot, 'bin')}:${process.env.PATH ?? ''}`,
        SONAR_TOKEN: 'secret-token-value-123',
      },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.stderr).toContain('NIGHTSHIFT_ALLOW_SONAR_UPLOAD=1');

    let seenArgs: readonly string[] = [];
    let seenToken: string | undefined;
    const ran = await runOrchestratorSonarAnalysis({
      rootDir: tempRoot,
      allowUpload: true,
      env: {
        PATH: `${join(tempRoot, 'bin')}:${process.env.PATH ?? ''}`,
        SONAR_TOKEN: 'secret-token-value-123',
      },
      execFn: async (_cmd, args, opts) => {
        seenArgs = args;
        seenToken = opts.env?.SONAR_TOKEN;
        return { exitCode: 0, stdout: 'analysis ok secret-token-value-123', stderr: '', timedOut: false };
      },
    });

    expect(ran.ok).toBe(true);
    expect(seenToken).toBe('secret-token-value-123');
    expect(seenArgs.join(' ')).not.toContain('secret-token-value-123');
    expect(seenArgs).toContain('-Dsonar.projectKey=codewithayuu_stryker-nightshift');
    expect(seenArgs).toContain('-Dsonar.organization=codewithayuu');
    expect(ran.stdout).not.toContain('secret-token-value-123');
    expect(ran.stdout).toContain('[REDACTED]');
  });

  it('documents both sonar-eu and external options in LIVE_SONAR_INTEGRATION_DEPENDENCY', () => {
    expect(LIVE_SONAR_INTEGRATION_DEPENDENCY).toContain('--quality sonar-eu');
    expect(LIVE_SONAR_INTEGRATION_DEPENDENCY).toContain('sonar-scanner-npm');
    expect(LIVE_SONAR_INTEGRATION_DEPENDENCY).toContain('--quality external');
  });

  it('resolves bundled orchestrator sonar-scanner-npm from separate cwd and rejects relative target-controlled scanner overrides', async () => {
    const resolved = await resolveTrustedSonarScanner({ env: { PATH: '' } });
    expect(resolved?.source).toBe('bundled');
    expect(resolved?.bin).toContain('sonar-scanner-npm');

    const rejectedRelative = await resolveTrustedSonarScanner({
      scannerCommand: './node_modules/.bin/evil-scanner',
      env: { PATH: '' },
    });
    expect(rejectedRelative).toBeUndefined();

    await expect(
      createSonarCloudEuQualityChecker({
        targetProjectKey: 'radashi-sim',
        organization: 'codewithayuu',
        branchName: 'nightshift/gatekeeper',
        referenceBranch: 'main',
        scannerCommand: './evil-scanner',
        env: { SONAR_TOKEN: 'tok-123' },
      })({
        worktreePath: tempRoot,
        files: ['src/index.ts'],
        diffHash: 'sha',
      }),
    ).rejects.toThrow('Untrusted relative Sonar scanner path rejected');
  });

  it('refuses --check combined with --analyze in sonar-orchestrator CLI', async () => {
    const tsxBin = resolve('node_modules', '.bin', 'tsx');
    const scriptPath = resolve('scripts', 'sonar-orchestrator.ts');
    let exitCode = 0;
    let stderr = '';
    try {
      await execFileAsync(tsxBin, [scriptPath, '--check', '--analyze'], {
        cwd: tempRoot,
        env: { ...process.env, NIGHTSHIFT_ALLOW_SONAR_UPLOAD: '1', SONAR_TOKEN: 'tok' },
      });
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      exitCode = e.code ?? 1;
      stderr = e.stderr ?? '';
    }
    expect(exitCode).toBe(2);
    expect(stderr).toContain('--check and --analyze cannot be combined');
  });
});
