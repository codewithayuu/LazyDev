import { execFile } from 'node:child_process';
import { buildTirionEnv, redactSecrets } from '../workers/tirionWorker.js';
import type { QualityCheckInput, QualityCheckResult, QualityChecker } from './gatekeeper.js';

export const DEFAULT_ORCHESTRATOR_PROJECT_KEY = 'stryker-nightshift';
const DEFAULT_VORTEX_TIMEOUT_MS = 15_000;
const DEFAULT_QUALITY_TIMEOUT_MS = 60_000;

export const LIVE_SONAR_INTEGRATION_DEPENDENCY =
  'Configure either --quality sonar-eu (using SONAR_TOKEN, --sonar-project, --sonar-org, and bundled sonar-scanner-npm from @sonar/scan or NIGHTSHIFT_SONAR_SCANNER_BIN) or --quality external (with --target-project and --quality-cmd / NIGHTSHIFT_QUALITY_CMD).';

export type QualityAdapterErrorCode =
  | 'QUALITY_UNAVAILABLE'
  | 'PROJECT_MISMATCH'
  | 'PROJECT_COLLISION'
  | 'DIFF_MISMATCH'
  | 'INCOMPLETE_EVIDENCE'
  | 'TIMEOUT';

export class QualityAdapterError extends Error {
  readonly code: QualityAdapterErrorCode;

  constructor(code: QualityAdapterErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'QualityAdapterError';
    this.code = code;
  }
}

export interface VortexReadinessOptions {
  cwd: string;
  targetProjectKey?: string;
  orchestratorProjectKey?: string;
  tirionBin?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface VortexReadinessReport {
  ready: boolean;
  directPerPatchAnalysisAvailable: false;
  missingCapability: string;
  projectKey?: string;
  serverUrl?: string;
  reason?: string;
}

export interface ExternalQualityEvidence {
  projectKey: string;
  diffHash: string;
  analysisId: string;
  qualityGate: 'OK' | 'ERROR';
  newIssues: number;
  passed?: boolean;
  summary?: string;
}

export interface ExternalQualityCheckerConfig {
  command?: string;
  args?: readonly string[];
  targetProjectKey: string;
  orchestratorProjectKey?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  requireVortexReadiness?: boolean;
  tirionBin?: string;
}

interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  errorMessage?: string;
}

export function assertSeparateProjects(targetProjectKey: string, orchestratorProjectKey: string): void {
  if (!targetProjectKey.trim()) {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', 'targetProjectKey is required and cannot be empty');
  }
  if (targetProjectKey === orchestratorProjectKey) {
    throw new QualityAdapterError(
      'PROJECT_COLLISION',
      `Target project key ${targetProjectKey} must be separate from orchestrator project key ${orchestratorProjectKey}`,
    );
  }
}

export async function execSubprocess(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      [...args],
      {
        cwd,
        shell: false,
        timeout: timeoutMs,
        encoding: 'utf8',
        env,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ code: 0, signal: null, timedOut: false, stdout, stderr });
          return;
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
        const timedOut = Boolean(err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT');
        const numericCode = typeof err.code === 'number' ? err.code : null;
        resolvePromise({
          code: numericCode,
          signal: err.signal ?? null,
          timedOut,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          errorMessage: err.message,
        });
      },
    );
  });
}

function extractOptionalString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export async function checkVortexReadiness(
  options: VortexReadinessOptions,
): Promise<VortexReadinessReport> {
  const sourceEnv = options.env ?? process.env;
  const orchestratorKey = options.orchestratorProjectKey ?? DEFAULT_ORCHESTRATOR_PROJECT_KEY;
  if (options.targetProjectKey !== undefined) {
    if (!options.targetProjectKey.trim()) {
      return {
        ready: false,
        directPerPatchAnalysisAvailable: false,
        missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
        reason: 'targetProjectKey cannot be empty',
      };
    }
    if (options.targetProjectKey === orchestratorKey) {
      return {
        ready: false,
        directPerPatchAnalysisAvailable: false,
        missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
        reason: `Target project key ${options.targetProjectKey} collides with orchestrator project ${orchestratorKey}`,
      };
    }
  }

  const tirionBin = options.tirionBin ?? 'tirion';
  const timeoutMs = options.timeoutMs ?? DEFAULT_VORTEX_TIMEOUT_MS;
  const result = await execSubprocess(
    tirionBin,
    ['vortex', 'status', '--json'],
    options.cwd,
    timeoutMs,
    buildTirionEnv(sourceEnv),
  );

  if (result.timedOut) {
    return {
      ready: false,
      directPerPatchAnalysisAvailable: false,
      missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
      reason: `tirion vortex status timed out after ${timeoutMs}ms`,
    };
  }

  let parsed: Record<string, unknown> | undefined;
  try {
    const candidate = JSON.parse(result.stdout) as unknown;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = undefined;
  }

  const projectKey = parsed ? extractOptionalString(parsed, ['projectKey', 'project']) : undefined;
  const serverUrl = parsed ? extractOptionalString(parsed, ['serverUrl', 'server', 'url']) : undefined;

  if (projectKey === orchestratorKey) {
    return {
      ready: false,
      directPerPatchAnalysisAvailable: false,
      missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
      projectKey,
      ...(serverUrl ? { serverUrl } : {}),
      reason: `Vortex is configured for orchestrator project ${orchestratorKey} instead of target project`,
    };
  }

  if (options.targetProjectKey && projectKey && projectKey !== options.targetProjectKey) {
    return {
      ready: false,
      directPerPatchAnalysisAvailable: false,
      missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
      projectKey,
      ...(serverUrl ? { serverUrl } : {}),
      reason: `Vortex project ${projectKey} does not match expected target project ${options.targetProjectKey}`,
    };
  }

  if (result.code !== 0) {
    const rawDetail = result.stderr.trim() || result.stdout.trim() || result.errorMessage || 'exit non-zero';
    return {
      ready: false,
      directPerPatchAnalysisAvailable: false,
      missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
      ...(projectKey ? { projectKey } : {}),
      ...(serverUrl ? { serverUrl } : {}),
      reason: redactSecrets(rawDetail, sourceEnv),
    };
  }

  if (parsed && parsed.ready === false) {
    return {
      ready: false,
      directPerPatchAnalysisAvailable: false,
      missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
      ...(projectKey ? { projectKey } : {}),
      ...(serverUrl ? { serverUrl } : {}),
      reason: redactSecrets(
        extractOptionalString(parsed, ['reason', 'message']) ?? 'Vortex status reported ready=false',
        sourceEnv,
      ),
    };
  }

  return {
    ready: true,
    directPerPatchAnalysisAvailable: false,
    missingCapability: LIVE_SONAR_INTEGRATION_DEPENDENCY,
    ...(projectKey ? { projectKey } : {}),
    ...(serverUrl ? { serverUrl } : {}),
  };
}

export function parseExternalQualityEvidence(
  rawStdout: string,
  expected: {
    targetProjectKey: string;
    orchestratorProjectKey: string;
    diffHash: string;
  },
  sourceEnv: NodeJS.ProcessEnv = process.env,
): ExternalQualityEvidence {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (error) {
    throw new QualityAdapterError(
      'INCOMPLETE_EVIDENCE',
      `Quality checker did not emit valid JSON evidence: ${redactSecrets((error as Error).message, sourceEnv)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Quality checker JSON output must be an object');
  }

  const record = parsed as Record<string, unknown>;
  const projectKey = typeof record.projectKey === 'string' ? record.projectKey.trim() : '';
  if (!projectKey) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Quality evidence missing required projectKey');
  }
  if (projectKey === expected.orchestratorProjectKey) {
    throw new QualityAdapterError(
      'PROJECT_COLLISION',
      `Quality evidence projectKey ${projectKey} matches orchestrator project`,
    );
  }
  if (projectKey !== expected.targetProjectKey) {
    throw new QualityAdapterError(
      'PROJECT_MISMATCH',
      `Quality evidence projectKey ${projectKey} does not match expected target ${expected.targetProjectKey}`,
    );
  }

  const diffHash = typeof record.diffHash === 'string' ? record.diffHash.trim() : '';
  if (!diffHash) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Quality evidence missing required diffHash');
  }
  if (diffHash !== expected.diffHash) {
    throw new QualityAdapterError(
      'DIFF_MISMATCH',
      `Quality evidence diffHash ${diffHash} does not match candidate ${expected.diffHash}`,
    );
  }

  const analysisId = typeof record.analysisId === 'string' ? record.analysisId.trim() : '';
  if (!analysisId) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Quality evidence missing required analysisId');
  }

  if (record.qualityGate !== 'OK' && record.qualityGate !== 'ERROR') {
    throw new QualityAdapterError(
      'INCOMPLETE_EVIDENCE',
      `Quality evidence qualityGate must be 'OK' or 'ERROR', got ${String(record.qualityGate)}`,
    );
  }

  if (typeof record.newIssues !== 'number' || !Number.isSafeInteger(record.newIssues) || record.newIssues < 0) {
    throw new QualityAdapterError(
      'INCOMPLETE_EVIDENCE',
      `Quality evidence newIssues must be a non-negative integer, got ${String(record.newIssues)}`,
    );
  }

  if (record.passed !== undefined && typeof record.passed !== 'boolean') {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Quality evidence passed field must be boolean when present');
  }

  const summary = typeof record.summary === 'string' && record.summary.trim().length > 0
    ? redactSecrets(record.summary.trim(), sourceEnv)
    : undefined;

  return {
    projectKey,
    diffHash,
    analysisId,
    qualityGate: record.qualityGate,
    newIssues: record.newIssues,
    ...(record.passed === undefined ? {} : { passed: record.passed }),
    ...(summary === undefined ? {} : { summary }),
  };
}

export function createExternalQualityChecker(config: ExternalQualityCheckerConfig): QualityChecker {
  return async (input: QualityCheckInput): Promise<QualityCheckResult> => {
    const sourceEnv = config.env ?? process.env;
    const orchestratorKey = config.orchestratorProjectKey ?? DEFAULT_ORCHESTRATOR_PROJECT_KEY;
    assertSeparateProjects(config.targetProjectKey, orchestratorKey);

    const command = (config.command ?? sourceEnv.NIGHTSHIFT_QUALITY_CMD ?? '').trim();
    if (!command) {
      throw new QualityAdapterError(
        'QUALITY_UNAVAILABLE',
        `No external quality checker command configured. ${LIVE_SONAR_INTEGRATION_DEPENDENCY}`,
      );
    }

    if (config.requireVortexReadiness) {
      const readiness = await checkVortexReadiness({
        cwd: input.worktreePath,
        targetProjectKey: config.targetProjectKey,
        orchestratorProjectKey: orchestratorKey,
        ...(config.tirionBin === undefined ? {} : { tirionBin: config.tirionBin }),
        env: sourceEnv,
      });
      if (!readiness.ready) {
        throw new QualityAdapterError(
          'QUALITY_UNAVAILABLE',
          `Vortex readiness check failed: ${readiness.reason ?? 'not ready'}`,
        );
      }
    }

    const timeoutMs = config.timeoutMs ?? DEFAULT_QUALITY_TIMEOUT_MS;
    const childEnv: NodeJS.ProcessEnv = {
      ...buildTirionEnv(sourceEnv),
      NIGHTSHIFT_WORKTREE_PATH: input.worktreePath,
      NIGHTSHIFT_DIFF_HASH: input.diffHash,
      NIGHTSHIFT_TARGET_PROJECT: config.targetProjectKey,
      NIGHTSHIFT_FILES: JSON.stringify(input.files),
    };

    const result = await execSubprocess(
      command,
      config.args ?? [],
      input.worktreePath,
      timeoutMs,
      childEnv,
    );

    if (result.timedOut) {
      throw new QualityAdapterError(
        'TIMEOUT',
        `External quality checker timed out after ${timeoutMs}ms`,
      );
    }

    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || result.errorMessage || `exit ${String(result.code)}`;
      throw new QualityAdapterError(
        'QUALITY_UNAVAILABLE',
        `External quality checker failed (${String(result.code)}): ${redactSecrets(detail, sourceEnv)}`,
      );
    }

    const evidence = parseExternalQualityEvidence(
      result.stdout,
      {
        targetProjectKey: config.targetProjectKey,
        orchestratorProjectKey: orchestratorKey,
        diffHash: input.diffHash,
      },
      sourceEnv,
    );

    const passed = evidence.qualityGate === 'OK' && evidence.newIssues === 0 && evidence.passed !== false;
    const summaryParts = [
      `project=${evidence.projectKey}`,
      `analysis=${evidence.analysisId}`,
      `gate=${evidence.qualityGate}`,
      `newIssues=${evidence.newIssues}`,
    ];
    if (evidence.summary) {
      summaryParts.push(evidence.summary);
    }

    return {
      passed,
      newIssues: evidence.newIssues,
      diffHash: evidence.diffHash,
      summary: summaryParts.join(' '),
    };
  };
}
