import { join } from 'node:path';
import { validateRepoPath } from '../scan.js';
import { resolveTrustedSonarScanner } from '../sonar/orchestratorSonar.js';
import { formatUsdMicros } from '../state/budget.js';
import { buildTirionEnv, redactSecrets } from '../workers/tirionWorker.js';
import type { QualityChecker } from './gatekeeper.js';
import {
  execFileSafe,
  isExecutableFile,
  resolveExecutableOnPath,
  runPnpm,
} from './pnpmExec.js';
import {
  DEFAULT_ORCHESTRATOR_PROJECT_KEY,
  LIVE_SONAR_INTEGRATION_DEPENDENCY,
  checkVortexReadiness,
  createExternalQualityChecker,
} from './qualityAdapter.js';
import { createSonarCloudEuQualityChecker } from './sonarCloudQuality.js';

export type QualityMode = 'sonar-eu' | 'external';

export type PreflightCheckStatus = 'verified' | 'configured' | 'missing' | 'invalid';

export interface PreflightCheckItem {
  name: string;
  status: PreflightCheckStatus;
  detail: string;
}

export interface PreflightOptions {
  repoPath: string;
  qualityMode?: QualityMode;
  targetProjectKey?: string;
  orchestratorProjectKey?: string;
  organization?: string;
  branchName?: string;
  referenceBranch?: string;
  qualityCommand?: string;
  scannerCommand?: string;
  pnpmBin?: string;
  tirionBin?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  budgetUsdMicros?: number;
}

export interface PreflightResult {
  ok: boolean;
  repoPath: string;
  checks: PreflightCheckItem[];
  resolvedQualityMode?: QualityMode;
  qualityChecker?: QualityChecker;
  errors: string[];
}

async function runSimpleCheck(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const res = await execFileSafe(bin, args, { cwd, timeoutMs: 10_000, env });
  return {
    ok: res.exitCode === 0 && !res.timedOut,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

function inferQualityMode(options: PreflightOptions, env: NodeJS.ProcessEnv): QualityMode | undefined {
  if (options.qualityMode) return options.qualityMode;
  if (
    options.organization ||
    options.branchName ||
    env.NIGHTSHIFT_SONAR_PROJECT ||
    env.NIGHTSHIFT_SONAR_ORG
  ) {
    return 'sonar-eu';
  }
  if (options.qualityCommand || env.NIGHTSHIFT_QUALITY_CMD) {
    return 'external';
  }
  return undefined;
}

export async function runPreflight(options: PreflightOptions): Promise<PreflightResult> {
  const sourceEnv = options.env ?? process.env;
  const checks: PreflightCheckItem[] = [];
  const errors: string[] = [];

  let repoPath = options.repoPath;
  try {
    repoPath = await validateRepoPath(options.repoPath);
    const gitHead = await runSimpleCheck('git', ['rev-parse', '--verify', 'HEAD'], repoPath, buildTirionEnv(sourceEnv));
    if (gitHead.ok && gitHead.stdout) {
      checks.push({ name: 'git', status: 'verified', detail: `HEAD=${gitHead.stdout.slice(0, 12)}` });
    } else {
      const msg = redactSecrets(`Target repository missing valid Git HEAD: ${gitHead.stderr}`, sourceEnv);
      checks.push({ name: 'git', status: 'invalid', detail: msg });
      errors.push(msg);
    }
  } catch (error) {
    const msg = redactSecrets(error instanceof Error ? error.message : String(error), sourceEnv);
    checks.push({ name: 'git', status: 'invalid', detail: msg });
    errors.push(msg);
  }

  const strykerBin = join(repoPath, 'node_modules', '.bin', 'stryker');
  const vitestBin = join(repoPath, 'node_modules', '.bin', 'vitest');
  const hasStryker = await isExecutableFile(strykerBin);
  const hasVitest = await isExecutableFile(vitestBin);
  if (hasStryker && hasVitest) {
    checks.push({ name: 'stryker-vitest', status: 'verified', detail: 'local stryker and vitest executables ready' });
  } else {
    const missing = [!hasStryker ? 'node_modules/.bin/stryker' : '', !hasVitest ? 'node_modules/.bin/vitest' : '']
      .filter(Boolean)
      .join(', ');
    const msg = `Missing executable target dependencies: ${missing}`;
    checks.push({ name: 'stryker-vitest', status: 'missing', detail: msg });
    errors.push(msg);
  }

  const pnpmCmd = options.pnpmBin ?? 'pnpm';
  const resolvedPnpm = await resolveExecutableOnPath(pnpmCmd, sourceEnv);
  if (resolvedPnpm) {
    const pnpmVer = await runPnpm(['--version'], {
      cwd: repoPath,
      timeoutMs: 10_000,
      pnpmBin: resolvedPnpm,
      env: buildTirionEnv(sourceEnv),
    });
    if (pnpmVer.exitCode === 0 && !pnpmVer.timedOut) {
      checks.push({ name: 'pnpm', status: 'verified', detail: `pnpm ${pnpmVer.stdout.trim()}` });
    } else {
      const msg = redactSecrets(`pnpm check failed: ${pnpmVer.stderr}`, sourceEnv);
      checks.push({ name: 'pnpm', status: 'invalid', detail: msg });
      errors.push(msg);
    }
  } else {
    const msg = `pnpm executable not found (${pnpmCmd})`;
    checks.push({ name: 'pnpm', status: 'missing', detail: msg });
    errors.push(msg);
  }

  const tirionCmd = options.tirionBin ?? 'tirion';
  const resolvedTirion = await resolveExecutableOnPath(tirionCmd, sourceEnv);
  if (resolvedTirion) {
    const tirionVer = await runSimpleCheck(resolvedTirion, ['--version'], repoPath, buildTirionEnv(sourceEnv));
    if (tirionVer.ok) {
      checks.push({
        name: 'tirion',
        status: 'verified',
        detail: `${tirionVer.stdout || 'tirion ready'} (model invocation not probed)`,
      });
    } else {
      const msg = redactSecrets(`tirion check failed: ${tirionVer.stderr}`, sourceEnv);
      checks.push({ name: 'tirion', status: 'invalid', detail: msg });
      errors.push(msg);
    }
  } else {
    const msg = `tirion executable not found (${tirionCmd})`;
    checks.push({ name: 'tirion', status: 'missing', detail: msg });
    errors.push(msg);
  }

  const orchestratorKey = options.orchestratorProjectKey ?? DEFAULT_ORCHESTRATOR_PROJECT_KEY;
  const resolvedQualityMode = inferQualityMode(options, sourceEnv);
  let qualityChecker: QualityChecker | undefined;

  if (!resolvedQualityMode) {
    const msg = `Quality gate not configured. ${LIVE_SONAR_INTEGRATION_DEPENDENCY}`;
    checks.push({ name: 'quality', status: 'missing', detail: msg });
    errors.push(msg);
  } else if (resolvedQualityMode === 'external') {
    const targetProjectKey = (options.targetProjectKey ?? sourceEnv.NIGHTSHIFT_TARGET_PROJECT ?? '').trim();
    const cmd = (options.qualityCommand ?? sourceEnv.NIGHTSHIFT_QUALITY_CMD ?? '').trim();
    const resolvedCmd = cmd ? await resolveExecutableOnPath(cmd, sourceEnv) : undefined;
    if (!targetProjectKey) {
      const msg = 'External quality mode requires --target-project or NIGHTSHIFT_TARGET_PROJECT';
      checks.push({ name: 'quality', status: 'missing', detail: msg });
      errors.push(msg);
    } else if (targetProjectKey === orchestratorKey) {
      const msg = `Target project key ${targetProjectKey} must differ from orchestrator ${orchestratorKey}`;
      checks.push({ name: 'quality', status: 'invalid', detail: msg });
      errors.push(msg);
    } else if (!resolvedCmd) {
      const msg = `External quality checker executable not found: ${cmd || '(unset)'}`;
      checks.push({ name: 'quality', status: 'missing', detail: msg });
      errors.push(msg);
    } else {
      checks.push({
        name: 'quality',
        status: 'configured',
        detail: `external checker configured for target=${targetProjectKey} (live run happens per candidate)`,
      });
      qualityChecker = createExternalQualityChecker({
        command: resolvedCmd,
        targetProjectKey,
        orchestratorProjectKey: orchestratorKey,
        env: sourceEnv,
      });
    }
  } else {
    const targetProjectKey = (options.targetProjectKey ?? sourceEnv.NIGHTSHIFT_SONAR_PROJECT ?? '').trim();
    const organization = (options.organization ?? sourceEnv.NIGHTSHIFT_SONAR_ORG ?? '').trim();
    const branchName = (options.branchName ?? sourceEnv.NIGHTSHIFT_SONAR_BRANCH ?? 'nightshift/gatekeeper').trim();
    const referenceBranch = (options.referenceBranch ?? sourceEnv.NIGHTSHIFT_SONAR_REF ?? 'main').trim();
    const tokenPresent = Boolean((sourceEnv.SONAR_TOKEN ?? '').trim());
    const explicitScanner = (options.scannerCommand ?? sourceEnv.NIGHTSHIFT_SONAR_SCANNER_BIN ?? '').trim();
    const resolvedScannerInfo = await resolveTrustedSonarScanner({
      ...(options.scannerCommand !== undefined ? { scannerCommand: options.scannerCommand } : {}),
      env: sourceEnv,
    });
    const resolvedScanner = resolvedScannerInfo?.bin;

    const missingParts: string[] = [];
    if (!targetProjectKey) missingParts.push('target project (--sonar-project / NIGHTSHIFT_SONAR_PROJECT)');
    if (!organization) missingParts.push('organization (--sonar-org / NIGHTSHIFT_SONAR_ORG)');
    if (!tokenPresent) missingParts.push('SONAR_TOKEN env var');
    if (!resolvedScanner) missingParts.push(`trusted sonar scanner (${explicitScanner || 'bundled sonar-scanner-npm or PATH sonar-scanner'})`);

    if (missingParts.length > 0) {
      const msg = `SonarQube Cloud EU configuration incomplete: missing ${missingParts.join(', ')}`;
      checks.push({ name: 'quality', status: 'missing', detail: msg });
      errors.push(msg);
    } else if (targetProjectKey === orchestratorKey) {
      const msg = `Target project key ${targetProjectKey} must differ from orchestrator ${orchestratorKey}`;
      checks.push({ name: 'quality', status: 'invalid', detail: msg });
      errors.push(msg);
    } else if (!branchName || branchName === 'main' || branchName === 'master' || branchName === referenceBranch) {
      const msg = `Sonar branchName '${branchName}' must be an isolated branch distinct from '${referenceBranch}' and main/master`;
      checks.push({ name: 'quality', status: 'invalid', detail: msg });
      errors.push(msg);
    } else {
      if (resolvedTirion) {
        const vortex = await checkVortexReadiness({
          cwd: repoPath,
          targetProjectKey,
          orchestratorProjectKey: orchestratorKey,
          tirionBin: resolvedTirion,
          env: sourceEnv,
        });
        checks.push({
          name: 'vortex-readiness',
          status: vortex.ready ? 'verified' : 'configured',
          detail: vortex.ready
            ? `Vortex ready for ${targetProjectKey} (readiness only)`
            : `Vortex not ready (${vortex.reason ?? 'unconfigured'}); using SONAR_TOKEN + sonar-scanner`,
        });
      }
      const scannerDesc = resolvedScannerInfo?.source === 'bundled'
        ? `bundled @sonar/scan (${resolvedScanner}; first live run may bootstrap JRE/scanner cache if uncached)`
        : resolvedScanner;
      checks.push({
        name: 'quality',
        status: 'configured',
        detail: `SonarQube Cloud EU configured for project=${targetProjectKey} org=${organization} branch=${branchName} ref=${referenceBranch} using ${scannerDesc} (offline check; live upload/API not probed)`,
      });
      qualityChecker = createSonarCloudEuQualityChecker({
        targetProjectKey,
        organization,
        branchName,
        referenceBranch,
        orchestratorProjectKey: orchestratorKey,
        scannerCommand: resolvedScanner!,
        env: sourceEnv,
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      });
    }
  }

  if (options.budgetUsdMicros !== undefined) {
    if (!Number.isSafeInteger(options.budgetUsdMicros) || options.budgetUsdMicros < 0) {
      const msg = 'Invalid --budget-usd micro-dollar ceiling (must be a non-negative safe integer)';
      checks.push({ name: 'budget', status: 'invalid', detail: msg });
      errors.push(msg);
    } else {
      checks.push({
        name: 'budget',
        status: 'configured',
        detail: `Post-call estimate cutoff $${formatUsdMicros(options.budgetUsdMicros)} (enforced before each generation/retry; not a provider hard cap)`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    repoPath,
    checks,
    ...(resolvedQualityMode ? { resolvedQualityMode } : {}),
    ...(qualityChecker ? { qualityChecker } : {}),
    errors,
  };
}
