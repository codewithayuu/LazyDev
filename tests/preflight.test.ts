import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runPreflight, type PreflightOptions } from '../src/crew/preflight.js';
import { DEFAULT_ORCHESTRATOR_PROJECT_KEY } from '../src/crew/qualityAdapter.js';

const execFileAsync = promisify(execFile);
const TEST_TOKEN = 'unit-test-token-not-a-real-secret';

let tempRoot: string;
let repoDir: string;
let binDir: string;
let pnpmBin: string;
let tirionBin: string;
let scannerBin: string;
let checkerBin: string;

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, encoding: 'utf8' });
}

async function initializeRepo(path: string, withHead = true): Promise<void> {
  await mkdir(path, { recursive: true });
  await git(path, ['init', '-b', 'main']);
  await git(path, ['config', 'user.name', 'Preflight Test']);
  await git(path, ['config', 'user.email', 'preflight@example.test']);
  if (withHead) {
    await writeFile(join(path, 'README.md'), 'temporary target fixture\n', 'utf8');
    await git(path, ['add', 'README.md']);
    await git(path, ['commit', '-m', 'fixture']);
  }
}

async function writeExecutable(path: string, body: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `#!/bin/sh\n${body}\n`, 'utf8');
  await chmod(path, 0o755);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function stubTirion(options: {
  versionExitCode?: number;
  vortexPayload?: Record<string, unknown>;
} = {}): Promise<void> {
  const version = options.versionExitCode === undefined || options.versionExitCode === 0
    ? `printf '%s\\n' 'tirion-test-1.0'`
    : `printf '%s\\n' 'tirion unavailable' >&2; exit ${options.versionExitCode}`;
  const payload = JSON.stringify(options.vortexPayload ?? { ready: false, reason: 'not configured' });
  await writeExecutable(tirionBin, `case "$1" in\n  --version) ${version} ;;\n  vortex) printf '%s\\n' ${shellQuote(payload)} ;;\n  *) exit 0 ;;\nesac`);
}

function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: [binDir, process.env.PATH ?? ''].filter(Boolean).join(delimiter),
    ...extra,
  };
}

function options(overrides: Partial<PreflightOptions> = {}): PreflightOptions {
  return {
    repoPath: repoDir,
    pnpmBin,
    tirionBin,
    env: testEnv(),
    ...overrides,
  };
}

function sonarOptions(overrides: Partial<PreflightOptions> = {}): PreflightOptions {
  return options({
    qualityMode: 'sonar-eu',
    targetProjectKey: 'target-project',
    organization: 'target-org',
    branchName: 'nightshift/preflight-test',
    referenceBranch: 'main',
    scannerCommand: scannerBin,
    env: testEnv({ SONAR_TOKEN: TEST_TOKEN }),
    ...overrides,
  });
}

function check(result: Awaited<ReturnType<typeof runPreflight>>, name: string) {
  const found = result.checks.find((item) => item.name === name);
  expect(found, `expected ${name} preflight check`).toBeDefined();
  return found!;
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'nightshift-preflight-'));
  repoDir = join(tempRoot, 'repo');
  binDir = join(tempRoot, 'bin');
  pnpmBin = join(binDir, 'pnpm-stub');
  tirionBin = join(binDir, 'tirion-stub');
  scannerBin = join(binDir, 'sonar-scanner-stub');
  checkerBin = join(binDir, 'quality-checker-stub');

  await initializeRepo(repoDir);
  const targetBinDir = join(repoDir, 'node_modules', '.bin');
  await mkdir(targetBinDir, { recursive: true });
  await writeExecutable(join(targetBinDir, 'stryker'), 'exit 0');
  await writeExecutable(join(targetBinDir, 'vitest'), 'exit 0');
  await writeExecutable(pnpmBin, `printf '%s\\n' '10.0.0'`);
  await stubTirion();
  await writeExecutable(scannerBin, 'exit 0');
  await writeExecutable(checkerBin, 'exit 0');
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('runPreflight repository and runtime checks', () => {
  it('reports missing and invalid target repositories', async () => {
    const missing = await runPreflight(options({ repoPath: join(tempRoot, 'does-not-exist') }));
    expect(missing.ok).toBe(false);
    expect(check(missing, 'git').status).toBe('invalid');
    expect(missing.errors.join(' ')).toContain('does-not-exist');

    const filePath = join(tempRoot, 'not-a-repository-directory');
    await writeFile(filePath, 'not a directory', 'utf8');
    const invalid = await runPreflight(options({ repoPath: filePath }));
    expect(check(invalid, 'git').status).toBe('invalid');
    expect(check(invalid, 'git').detail).toContain('not a directory');
  });

  it('rejects a repository without a valid Git HEAD', async () => {
    const emptyRepo = join(tempRoot, 'empty-git-repo');
    await initializeRepo(emptyRepo, false);
    const result = await runPreflight(options({ repoPath: emptyRepo }));
    expect(check(result, 'git').status).toBe('invalid');
    expect(check(result, 'git').detail).toContain('Target repository missing valid Git HEAD');
  });

  it.each(['stryker', 'vitest'])('reports a missing target %s executable', async (executable) => {
    await rm(join(repoDir, 'node_modules', '.bin', executable));
    const result = await runPreflight(options());
    expect(check(result, 'stryker-vitest').status).toBe('missing');
    expect(check(result, 'stryker-vitest').detail).toContain(`node_modules/.bin/${executable}`);
  });

  it('distinguishes missing and failing pnpm and tirion executables', async () => {
    const missingPnpm = await runPreflight(options({ pnpmBin: join(binDir, 'missing-pnpm') }));
    expect(check(missingPnpm, 'pnpm').status).toBe('missing');
    expect(check(missingPnpm, 'pnpm').detail).toContain('pnpm executable not found');

    await writeExecutable(pnpmBin, `printf '%s\\n' 'pnpm failed' >&2; exit 2`);
    const failingPnpm = await runPreflight(options());
    expect(check(failingPnpm, 'pnpm').status).toBe('invalid');
    expect(check(failingPnpm, 'pnpm').detail).toContain('pnpm check failed');

    const missingTirion = await runPreflight(options({ tirionBin: join(binDir, 'missing-tirion') }));
    expect(check(missingTirion, 'tirion').status).toBe('missing');
    expect(check(missingTirion, 'tirion').detail).toContain('tirion executable not found');

    await stubTirion({ versionExitCode: 1 });
    const failingTirion = await runPreflight(options());
    expect(check(failingTirion, 'tirion').status).toBe('invalid');
    expect(check(failingTirion, 'tirion').detail).toContain('tirion check failed');
  });
});

describe('runPreflight quality configuration', () => {
  it('reports an unconfigured quality mode', async () => {
    const result = await runPreflight(options());
    expect(result.resolvedQualityMode).toBeUndefined();
    expect(check(result, 'quality').status).toBe('missing');
    expect(check(result, 'quality').detail).toContain('Quality gate not configured');
  });

  it('validates external checker project, collision, command, and configured checker', async () => {
    const missingProject = await runPreflight(options({
      qualityMode: 'external',
      qualityCommand: checkerBin,
    }));
    expect(check(missingProject, 'quality').status).toBe('missing');
    expect(check(missingProject, 'quality').detail).toContain('requires --target-project');

    const collision = await runPreflight(options({
      qualityMode: 'external',
      targetProjectKey: DEFAULT_ORCHESTRATOR_PROJECT_KEY,
      qualityCommand: checkerBin,
    }));
    expect(check(collision, 'quality').status).toBe('invalid');
    expect(check(collision, 'quality').detail).toContain('must differ from orchestrator');

    const missingCommand = await runPreflight(options({
      qualityMode: 'external',
      targetProjectKey: 'target-project',
    }));
    expect(check(missingCommand, 'quality').status).toBe('missing');
    expect(check(missingCommand, 'quality').detail).toContain('checker executable not found');

    const configured = await runPreflight(options({
      qualityMode: 'external',
      targetProjectKey: 'target-project',
      qualityCommand: checkerBin,
    }));
    expect(configured.ok).toBe(true);
    expect(configured.resolvedQualityMode).toBe('external');
    expect(check(configured, 'quality').status).toBe('configured');
    expect(configured.qualityChecker).toBeDefined();
  });
});

describe('runPreflight SonarQube EU configuration', () => {
  it('reports missing project, organization, token, or trusted scanner configuration', async () => {
    const cases: Array<{ label: string; overrides: Partial<PreflightOptions>; expected: string }> = [
      { label: 'project', overrides: { targetProjectKey: '' }, expected: 'target project' },
      { label: 'organization', overrides: { organization: '' }, expected: 'organization' },
      { label: 'SONAR_TOKEN', overrides: { env: testEnv() }, expected: 'SONAR_TOKEN env var' },
      {
        label: 'scanner',
        overrides: { scannerCommand: join(binDir, 'missing-scanner') },
        expected: 'trusted sonar scanner',
      },
    ];
    for (const testCase of cases) {
      const result = await runPreflight(sonarOptions(testCase.overrides));
      expect(check(result, 'quality').status, testCase.label).toBe('missing');
      expect(check(result, 'quality').detail, testCase.label).toContain(testCase.expected);
    }
  });

  it('rejects an orchestrator project collision and non-isolated branch names', async () => {
    const collision = await runPreflight(sonarOptions({ targetProjectKey: DEFAULT_ORCHESTRATOR_PROJECT_KEY }));
    expect(check(collision, 'quality').status).toBe('invalid');
    expect(check(collision, 'quality').detail).toContain('must differ from orchestrator');

    const invalidBranches = [
      { branchName: 'main', referenceBranch: 'develop' },
      { branchName: 'master', referenceBranch: 'develop' },
      { branchName: 'release/1', referenceBranch: 'release/1' },
    ];
    for (const branch of invalidBranches) {
      const result = await runPreflight(sonarOptions(branch));
      expect(check(result, 'quality').status, branch.branchName).toBe('invalid');
      expect(check(result, 'quality').detail, branch.branchName).toContain('must be an isolated branch');
    }
  });

  it('resolves the bundled scanner by default and honors an executable scanner override', async () => {
    const bundled = await runPreflight(sonarOptions({ scannerCommand: undefined }));
    expect(check(bundled, 'quality').status).toBe('configured');
    expect(check(bundled, 'quality').detail).toContain('bundled @sonar/scan');
    expect(check(bundled, 'quality').detail).toContain('sonar-scanner-npm');

    const overridden = await runPreflight(sonarOptions({ scannerCommand: scannerBin }));
    expect(check(overridden, 'quality').status).toBe('configured');
    expect(check(overridden, 'quality').detail).toContain(scannerBin);
  });

  it.each([
    { label: 'verified', payload: { ready: true, projectKey: 'target-project' }, status: 'verified' },
    { label: 'configured fallback', payload: { ready: false, reason: 'Vortex is not configured' }, status: 'configured' },
  ])('records Vortex $label readiness without making a live quality call', async ({ payload, status }) => {
    await stubTirion({ vortexPayload: payload });
    const result = await runPreflight(sonarOptions());
    expect(check(result, 'vortex-readiness').status).toBe(status);
    expect(check(result, 'quality').status).toBe('configured');
    expect(result.qualityChecker).toBeDefined();
  });

  it('passes a fully configured sonar-eu preflight using only local stubs', async () => {
    await stubTirion({ vortexPayload: { ready: true, projectKey: 'target-project' } });
    const result = await runPreflight(sonarOptions());
    expect(result.ok).toBe(true);
    expect(result.resolvedQualityMode).toBe('sonar-eu');
    expect(check(result, 'git').status).toBe('verified');
    expect(check(result, 'stryker-vitest').status).toBe('verified');
    expect(check(result, 'pnpm').status).toBe('verified');
    expect(check(result, 'tirion').status).toBe('verified');
    expect(check(result, 'quality').status).toBe('configured');
    expect(result.qualityChecker).toBeDefined();
  });
});

describe('runPreflight mode inference and budget validation', () => {
  it.each(['NIGHTSHIFT_SONAR_PROJECT', 'NIGHTSHIFT_SONAR_ORG'])(
    'infers sonar-eu from %s',
    async (variable) => {
      const result = await runPreflight(options({ env: testEnv({ [variable]: 'env-value' }) }));
      expect(result.resolvedQualityMode).toBe('sonar-eu');
      expect(check(result, 'quality').status).toBe('missing');
    },
  );

  it('infers and configures external quality from NIGHTSHIFT_QUALITY_CMD', async () => {
    const result = await runPreflight(options({
      env: testEnv({
        NIGHTSHIFT_QUALITY_CMD: checkerBin,
        NIGHTSHIFT_TARGET_PROJECT: 'target-project',
      }),
    }));
    expect(result.resolvedQualityMode).toBe('external');
    expect(check(result, 'quality').status).toBe('configured');
    expect(result.qualityChecker).toBeDefined();
  });

  it.each([-1, 1.5])('rejects invalid budgetUsdMicros value %s', async (budgetUsdMicros) => {
    const result = await runPreflight(options({
      qualityMode: 'external',
      targetProjectKey: 'target-project',
      qualityCommand: checkerBin,
      budgetUsdMicros,
    }));
    expect(result.ok).toBe(false);
    expect(check(result, 'budget').status).toBe('invalid');
    expect(check(result, 'budget').detail).toContain('non-negative safe integer');
  });

  it('accepts a valid configured budget and reports its estimate cutoff', async () => {
    const result = await runPreflight(options({
      qualityMode: 'external',
      targetProjectKey: 'target-project',
      qualityCommand: checkerBin,
      budgetUsdMicros: 125_000,
    }));
    expect(result.ok).toBe(true);
    expect(check(result, 'budget').status).toBe('configured');
    expect(check(result, 'budget').detail).toContain('Post-call estimate cutoff');
  });

  it('infers modes from option fields when a mode is not explicit', async () => {
    const sonar = await runPreflight(sonarOptions({ qualityMode: undefined }));
    expect(sonar.resolvedQualityMode).toBe('sonar-eu');

    const external = await runPreflight(options({
      qualityCommand: checkerBin,
      targetProjectKey: 'target-project',
    }));
    expect(external.resolvedQualityMode).toBe('external');
    expect(check(external, 'quality').status).toBe('configured');
  });
});
