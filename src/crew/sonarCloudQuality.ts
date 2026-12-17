import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { inspectCandidateSnapshot } from '../git/worktree.js';
import { resolveTrustedSonarScanner } from '../sonar/orchestratorSonar.js';
import { buildTirionEnv, redactSecrets } from '../workers/tirionWorker.js';
import type { QualityCheckInput, QualityCheckResult, QualityChecker } from './gatekeeper.js';
import {
  DEFAULT_ORCHESTRATOR_PROJECT_KEY,
  QualityAdapterError,
  assertSeparateProjects,
  execSubprocess,
} from './qualityAdapter.js';

export const SONARCLOUD_EU_URL = 'https://sonarcloud.io';
const DEFAULT_SCAN_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 30;
const FORBIDDEN_BRANCHES = new Set(['main', 'master']);

const ALLOWED_SCANNER_PROPERTIES = new Set([
  'sonar.sources',
  'sonar.tests',
  'sonar.test.inclusions',
  'sonar.exclusions',
  'sonar.inclusions',
  'sonar.javascript.lcov.reportPaths',
  'sonar.typescript.tsconfigPath',
  'sonar.verbose',
  'sonar.log.level',
  'sonar.scm.exclusions.disabled',
]);

export interface SonarCloudEuCheckerConfig {
  targetProjectKey: string;
  organization: string;
  branchName: string;
  referenceBranch: string;
  orchestratorProjectKey?: string;
  scannerCommand?: string;
  scannerArgs?: readonly string[];
  serverUrl?: string;
  trustedOrigins?: readonly string[];
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}

export interface ReportTaskMetadata {
  projectKey: string;
  serverUrl: string;
  ceTaskId: string;
  ceTaskUrl: string;
}

interface SonarCeTaskResponse {
  task?: {
    id?: unknown;
    status?: unknown;
    analysisId?: unknown;
    componentKey?: unknown;
    branch?: unknown;
  };
}

interface SonarAnalysesResponse {
  analyses?: Array<{
    key?: unknown;
    revision?: unknown;
  }>;
}

interface SonarQualityGateResponse {
  projectStatus?: {
    status?: unknown;
  };
}

interface SonarMeasuresResponse {
  component?: {
    key?: unknown;
    measures?: Array<{
      metric?: unknown;
      value?: unknown;
      period?: { value?: unknown };
      periods?: Array<{ value?: unknown }>;
    }>;
  };
}

function validateScannerArgs(args: readonly string[] | undefined): string[] {
  if (!args || args.length === 0) return [];
  const validated: string[] = [];
  for (const arg of args) {
    if (/[\r\n\0]/.test(arg)) {
      throw new QualityAdapterError('QUALITY_UNAVAILABLE', 'Scanner argument contains invalid control characters');
    }
    if (arg === '-X' || arg === '--debug') {
      validated.push(arg);
      continue;
    }
    if (arg.startsWith('-D')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        const key = arg.slice(2, eq);
        const value = arg.slice(eq + 1);
        if (ALLOWED_SCANNER_PROPERTIES.has(key) && value.length > 0) {
          validated.push(arg);
          continue;
        }
      }
    }
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `Disallowed scanner argument (protected or outside allowlist): ${arg.split('=')[0]}`,
    );
  }
  return validated;
}

function validateConfig(config: SonarCloudEuCheckerConfig, sourceEnv: NodeJS.ProcessEnv): {
  orchestratorKey: string;
  scannerCommand: string;
  safeScannerArgs: string[];
  serverUrl: string;
  trustedOriginSet: Set<string>;
  token: string;
} {
  const orchestratorKey = config.orchestratorProjectKey ?? DEFAULT_ORCHESTRATOR_PROJECT_KEY;
  assertSeparateProjects(config.targetProjectKey, orchestratorKey);

  if (!config.organization.trim()) {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', 'SonarQube Cloud organization is required');
  }
  const branch = config.branchName.trim();
  if (!branch || FORBIDDEN_BRANCHES.has(branch)) {
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `Analysis branch '${branch || '(empty)'}' is forbidden; use an isolated branch`,
    );
  }
  const reference = config.referenceBranch.trim();
  if (!reference || branch === reference) {
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      'Explicit referenceBranch is required and must differ from branchName',
    );
  }

  const token = (sourceEnv.SONAR_TOKEN ?? '').trim();
  if (!token) {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', 'SONAR_TOKEN environment variable is required');
  }

  const explicitScanner = (config.scannerCommand ?? sourceEnv.NIGHTSHIFT_SONAR_SCANNER_BIN ?? '').trim();
  if (explicitScanner && (explicitScanner.includes('/') || explicitScanner.includes('\\')) && !isAbsolute(explicitScanner)) {
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `Untrusted relative Sonar scanner path rejected: ${explicitScanner}`,
    );
  }
  const scannerCommand = explicitScanner;

  const safeScannerArgs = validateScannerArgs(config.scannerArgs);

  const trimmedServerUrl = (config.serverUrl ?? SONARCLOUD_EU_URL).trim();
  let urlEnd = trimmedServerUrl.length;
  while (urlEnd > 0 && trimmedServerUrl[urlEnd - 1] === '/') {
    urlEnd -= 1;
  }
  const rawServerUrl = trimmedServerUrl.slice(0, urlEnd);
  let parsedServer: URL;
  try {
    parsedServer = new URL(rawServerUrl);
  } catch {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', `Invalid SonarQube Cloud URL: ${rawServerUrl}`);
  }
  if (parsedServer.protocol !== 'https:') {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', `SonarQube Cloud URL must use https: ${rawServerUrl}`);
  }

  const trustedOriginSet = new Set(
    (config.trustedOrigins && config.trustedOrigins.length > 0 ? config.trustedOrigins : [parsedServer.origin])
      .map(origin => new URL(origin).origin),
  );
  if (!trustedOriginSet.has(parsedServer.origin)) {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', `Untrusted SonarQube Cloud origin: ${parsedServer.origin}`);
  }

  return {
    orchestratorKey,
    scannerCommand,
    safeScannerArgs,
    serverUrl: parsedServer.origin,
    trustedOriginSet,
    token,
  };
}

async function verifyCandidateSnapshot(
  input: QualityCheckInput,
  sourceEnv: NodeJS.ProcessEnv,
): Promise<string> {
  const gitEnv = buildTirionEnv(sourceEnv);
  const headRes = await execSubprocess('git', ['rev-parse', 'HEAD'], input.worktreePath, 10_000, gitEnv);
  if (headRes.code !== 0) {
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `Failed to resolve worktree HEAD: ${redactSecrets(headRes.stderr || headRes.errorMessage || '', sourceEnv)}`,
    );
  }
  const headSha = headRes.stdout.trim();
  if (!headSha) {
    throw new QualityAdapterError('QUALITY_UNAVAILABLE', 'Worktree HEAD revision is empty');
  }
  if (input.baseSha !== undefined && input.baseSha !== headSha) {
    throw new QualityAdapterError(
      'DIFF_MISMATCH',
      `Worktree HEAD ${headSha} does not match expected baseSha ${input.baseSha}`,
    );
  }

  const branchRes = await execSubprocess('git', ['symbolic-ref', '--short', 'HEAD'], input.worktreePath, 10_000, gitEnv);
  const actualBranch = branchRes.code === 0 ? branchRes.stdout.trim() : '';
  if (!actualBranch) {
    throw new QualityAdapterError('DIFF_MISMATCH', 'Worktree HEAD is detached or missing branch identity');
  }
  if (input.branchName !== undefined && input.branchName !== actualBranch) {
    throw new QualityAdapterError(
      'DIFF_MISMATCH',
      `Worktree branch ${actualBranch} does not match expected ${input.branchName}`,
    );
  }

  let snapshot;
  try {
    snapshot = await inspectCandidateSnapshot({
      repoRoot: input.worktreePath,
      shardId: 'quality-check',
      slug: 'quality-check',
      worktreePath: input.worktreePath,
      branchName: actualBranch,
      baseSha: headSha,
    });
  } catch (error) {
    throw new QualityAdapterError(
      'DIFF_MISMATCH',
      `Candidate snapshot verification failed: ${redactSecrets((error as Error).message, sourceEnv)}`,
      { cause: error },
    );
  }

  if (snapshot.diffHash !== input.diffHash) {
    throw new QualityAdapterError(
      'DIFF_MISMATCH',
      `Claimed diffHash ${input.diffHash} does not match actual candidate snapshot ${snapshot.diffHash}`,
    );
  }
  return headSha;
}

export function parseReportTaskMetadata(
  raw: string,
  expected: {
    targetProjectKey: string;
    orchestratorProjectKey: string;
    trustedOrigins: Set<string>;
  },
): ReportTaskMetadata {
  const fields = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    fields.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }

  const projectKey = fields.get('projectKey') ?? '';
  if (!projectKey) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'report-task.txt missing projectKey');
  }
  if (projectKey === expected.orchestratorProjectKey) {
    throw new QualityAdapterError('PROJECT_COLLISION', `report-task.txt projectKey ${projectKey} matches orchestrator`);
  }
  if (projectKey !== expected.targetProjectKey) {
    throw new QualityAdapterError(
      'PROJECT_MISMATCH',
      `report-task.txt projectKey ${projectKey} does not match ${expected.targetProjectKey}`,
    );
  }

  const serverUrlRaw = fields.get('serverUrl') ?? '';
  const ceTaskId = fields.get('ceTaskId') ?? '';
  const ceTaskUrlRaw = fields.get('ceTaskUrl') ?? '';
  if (!serverUrlRaw || !ceTaskId || !ceTaskUrlRaw) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'report-task.txt missing serverUrl, ceTaskId, or ceTaskUrl');
  }

  let serverOrigin: string;
  let ceUrl: URL;
  try {
    serverOrigin = new URL(serverUrlRaw).origin;
    ceUrl = new URL(ceTaskUrlRaw);
  } catch {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'report-task.txt contains invalid serverUrl or ceTaskUrl');
  }

  if (!expected.trustedOrigins.has(serverOrigin) || !expected.trustedOrigins.has(ceUrl.origin)) {
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `Untrusted SonarQube Cloud origin in report-task.txt: ${ceUrl.origin}`,
    );
  }
  if (ceUrl.searchParams.get('id') !== ceTaskId) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'report-task.txt ceTaskUrl id does not match ceTaskId');
  }

  return {
    projectKey,
    serverUrl: serverOrigin,
    ceTaskId,
    ceTaskUrl: ceUrl.toString(),
  };
}

async function fetchJson<T>(
  fetchFn: typeof fetch,
  url: string,
  token: string,
  remainingMs: number,
  sourceEnv: NodeJS.ProcessEnv,
): Promise<T> {
  if (remainingMs <= 0) {
    throw new QualityAdapterError('TIMEOUT', 'SonarQube Cloud polling exceeded timeout budget');
  }
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(remainingMs),
    });
  } catch (error) {
    const err = error as Error;
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new QualityAdapterError('TIMEOUT', `SonarQube Cloud request timed out: ${url}`);
    }
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `SonarQube Cloud request failed: ${redactSecrets(err.message, sourceEnv)}`,
    );
  }

  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `HTTP redirect rejected for credential-bearing request: ${url}`,
    );
  }

  if (!response.ok) {
    const body = redactSecrets(await response.text().catch(() => ''), sourceEnv);
    throw new QualityAdapterError(
      'QUALITY_UNAVAILABLE',
      `SonarQube Cloud API HTTP ${response.status} for ${url}${body ? `: ${body.slice(0, 200)}` : ''}`,
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', `Invalid JSON from SonarQube Cloud API: ${url}`);
  }
}

async function pollCeTask(input: {
  fetchFn: typeof fetch;
  ceTaskUrl: string;
  ceTaskId: string;
  targetProjectKey: string;
  branchName: string;
  token: string;
  deadlineMs: number;
  pollIntervalMs: number;
  maxPollAttempts: number;
  sourceEnv: NodeJS.ProcessEnv;
}): Promise<string> {
  for (let attempt = 1; attempt <= input.maxPollAttempts; attempt += 1) {
    const remainingMs = input.deadlineMs - Date.now();
    const data = await fetchJson<SonarCeTaskResponse>(
      input.fetchFn,
      input.ceTaskUrl,
      input.token,
      remainingMs,
      input.sourceEnv,
    );
    const task = data.task;
    if (!task || typeof task !== 'object') {
      throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'CE task response missing task object');
    }
    if (task.id !== input.ceTaskId) {
      throw new QualityAdapterError('INCOMPLETE_EVIDENCE', `CE task id mismatch: ${String(task.id)}`);
    }

    if (task.status === 'PENDING' || task.status === 'IN_PROGRESS') {
      if (attempt === input.maxPollAttempts) break;
      const waitMs = Math.min(input.pollIntervalMs, Math.max(0, input.deadlineMs - Date.now()));
      if (waitMs <= 0) break;
      await new Promise(resolvePromise => setTimeout(resolvePromise, waitMs));
      continue;
    }

    if (task.status !== 'SUCCESS') {
      throw new QualityAdapterError('QUALITY_UNAVAILABLE', `CE task ${input.ceTaskId} ended with status ${String(task.status)}`);
    }

    if (task.componentKey !== input.targetProjectKey) {
      throw new QualityAdapterError(
        'PROJECT_MISMATCH',
        `CE task componentKey ${String(task.componentKey)} does not match ${input.targetProjectKey}`,
      );
    }
    if (task.branch !== undefined && task.branch !== input.branchName) {
      throw new QualityAdapterError(
        'PROJECT_MISMATCH',
        `CE task branch ${String(task.branch)} does not match ${input.branchName}`,
      );
    }
    if (typeof task.analysisId !== 'string' || !task.analysisId.trim()) {
      throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'CE task SUCCESS response missing analysisId');
    }
    return task.analysisId.trim();
  }

  throw new QualityAdapterError('TIMEOUT', `CE task ${input.ceTaskId} did not finish within polling bounds`);
}

async function verifyLatestBranchAnalysis(input: {
  fetchFn: typeof fetch;
  serverUrl: string;
  targetProjectKey: string;
  branchName: string;
  analysisId: string;
  expectedRevision: string;
  token: string;
  deadlineMs: number;
  sourceEnv: NodeJS.ProcessEnv;
  phase: 'before-measures' | 'after-measures';
}): Promise<void> {
  const analysesUrl = new URL('/api/project_analyses/search', input.serverUrl);
  analysesUrl.searchParams.set('project', input.targetProjectKey);
  analysesUrl.searchParams.set('branch', input.branchName);
  analysesUrl.searchParams.set('ps', '5');
  const analysesResp = await fetchJson<SonarAnalysesResponse>(
    input.fetchFn,
    analysesUrl.toString(),
    input.token,
    input.deadlineMs - Date.now(),
    input.sourceEnv,
  );
  const latestAnalysis = analysesResp.analyses?.[0];
  if (!latestAnalysis || latestAnalysis.key !== input.analysisId) {
    throw new QualityAdapterError(
      'INCOMPLETE_EVIDENCE',
      `Latest analysis on branch ${input.branchName} (${String(latestAnalysis?.key)}) does not match CE analysisId ${input.analysisId} (${input.phase})`,
    );
  }
  if (latestAnalysis.revision !== input.expectedRevision) {
    throw new QualityAdapterError(
      'DIFF_MISMATCH',
      `Analysis revision ${String(latestAnalysis.revision)} does not match candidate diffHash ${input.expectedRevision} (${input.phase})`,
    );
  }
}

function extractNewViolationsCount(
  measuresResp: SonarMeasuresResponse,
  targetProjectKey: string,
): number {
  if (measuresResp.component?.key !== targetProjectKey) {
    throw new QualityAdapterError(
      'PROJECT_MISMATCH',
      `Measures component ${String(measuresResp.component?.key)} does not match ${targetProjectKey}`,
    );
  }
  const measure = measuresResp.component.measures?.find(m => m.metric === 'new_violations');
  const rawValue = measure?.period?.value ?? measure?.periods?.[0]?.value ?? measure?.value;
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Measures response missing new_violations count');
  }
  const text = String(rawValue).trim();
  if (!/^\d+$/.test(text)) {
    throw new QualityAdapterError('INCOMPLETE_EVIDENCE', `Invalid new_violations measure value: ${text}`);
  }
  return Number(text);
}

export function createSonarCloudEuQualityChecker(config: SonarCloudEuCheckerConfig): QualityChecker {
  return async (input: QualityCheckInput): Promise<QualityCheckResult> => {
    const sourceEnv = config.env ?? process.env;
    const {
      orchestratorKey,
      scannerCommand,
      safeScannerArgs,
      serverUrl,
      trustedOriginSet,
      token,
    } = validateConfig(config, sourceEnv);

    if (!input.diffHash.trim()) {
      throw new QualityAdapterError('DIFF_MISMATCH', 'Candidate diffHash is required');
    }

    const timeoutMs = config.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxPollAttempts = config.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
    const fetchFn = config.fetchFn ?? fetch;
    const deadlineMs = Date.now() + timeoutMs;

    const verifiedBaseSha = await verifyCandidateSnapshot(input, sourceEnv);
    const tempDir = await mkdtemp(join(tmpdir(), 'nightshift-sonar-'));
    const metadataFilePath = join(tempDir, 'report-task.txt');
    const scannerWorkDir = join(tempDir, 'work');

    try {
      const scannerArgs = [
        `-Dsonar.host.url=${serverUrl}`,
        `-Dsonar.organization=${config.organization}`,
        `-Dsonar.projectKey=${config.targetProjectKey}`,
        `-Dsonar.branch.name=${config.branchName}`,
        `-Dsonar.newCode.referenceBranch=${config.referenceBranch}`,
        `-Dsonar.scm.revision=${input.diffHash}`,
        `-Dsonar.scanner.metadataFilePath=${metadataFilePath}`,
        `-Dsonar.working.directory=${scannerWorkDir}`,
        ...safeScannerArgs,
      ];

      const scannerEnv: NodeJS.ProcessEnv = {
        ...buildTirionEnv(sourceEnv),
        SONAR_TOKEN: token,
        NIGHTSHIFT_DIFF_HASH: input.diffHash,
      };

      const resolvedScanner = await resolveTrustedSonarScanner({
        ...(config.scannerCommand !== undefined ? { scannerCommand: config.scannerCommand } : {}),
        env: sourceEnv,
      });
      const effectiveScanner = resolvedScanner?.bin ?? '';
      if (!effectiveScanner) {
        throw new QualityAdapterError(
          'QUALITY_UNAVAILABLE',
          `Trusted Sonar scanner executable not found (${scannerCommand || 'bundled sonar-scanner-npm or PATH sonar-scanner'})`,
        );
      }

      const scanRes = await execSubprocess(
        effectiveScanner,
        scannerArgs,
        input.worktreePath,
        Math.max(1, deadlineMs - Date.now()),
        scannerEnv,
      );

      if (scanRes.timedOut) {
        throw new QualityAdapterError('TIMEOUT', `Sonar scanner timed out after ${timeoutMs}ms`);
      }
      if (scanRes.code !== 0) {
        const detail = scanRes.stderr.trim() || scanRes.stdout.trim() || scanRes.errorMessage || `exit ${String(scanRes.code)}`;
        throw new QualityAdapterError(
          'QUALITY_UNAVAILABLE',
          `Sonar scanner failed (${String(scanRes.code)}): ${redactSecrets(detail, sourceEnv)}`,
        );
      }

      let rawReportTask: string;
      try {
        rawReportTask = await readFile(metadataFilePath, 'utf8');
      } catch {
        throw new QualityAdapterError('INCOMPLETE_EVIDENCE', 'Sonar scanner did not write fresh report-task.txt');
      }

      const metadata = parseReportTaskMetadata(rawReportTask, {
        targetProjectKey: config.targetProjectKey,
        orchestratorProjectKey: orchestratorKey,
        trustedOrigins: trustedOriginSet,
      });

      const analysisId = await pollCeTask({
        fetchFn,
        ceTaskUrl: metadata.ceTaskUrl,
        ceTaskId: metadata.ceTaskId,
        targetProjectKey: config.targetProjectKey,
        branchName: config.branchName,
        token,
        deadlineMs,
        pollIntervalMs,
        maxPollAttempts,
        sourceEnv,
      });

      await verifyLatestBranchAnalysis({
        fetchFn,
        serverUrl: metadata.serverUrl,
        targetProjectKey: config.targetProjectKey,
        branchName: config.branchName,
        analysisId,
        expectedRevision: input.diffHash,
        token,
        deadlineMs,
        sourceEnv,
        phase: 'before-measures',
      });

      const gateUrl = new URL('/api/qualitygates/project_status', metadata.serverUrl);
      gateUrl.searchParams.set('analysisId', analysisId);
      const gateResp = await fetchJson<SonarQualityGateResponse>(
        fetchFn,
        gateUrl.toString(),
        token,
        deadlineMs - Date.now(),
        sourceEnv,
      );
      const gateStatus = gateResp.projectStatus?.status;
      if (gateStatus !== 'OK' && gateStatus !== 'ERROR' && gateStatus !== 'WARN') {
        throw new QualityAdapterError(
          'INCOMPLETE_EVIDENCE',
          `Quality gate status missing or unsupported: ${String(gateStatus)}`,
        );
      }

      const measuresUrl = new URL('/api/measures/component', metadata.serverUrl);
      measuresUrl.searchParams.set('component', config.targetProjectKey);
      measuresUrl.searchParams.set('branch', config.branchName);
      measuresUrl.searchParams.set('metricKeys', 'new_violations');
      const measuresResp = await fetchJson<SonarMeasuresResponse>(
        fetchFn,
        measuresUrl.toString(),
        token,
        deadlineMs - Date.now(),
        sourceEnv,
      );
      const newViolations = extractNewViolationsCount(measuresResp, config.targetProjectKey);

      await verifyLatestBranchAnalysis({
        fetchFn,
        serverUrl: metadata.serverUrl,
        targetProjectKey: config.targetProjectKey,
        branchName: config.branchName,
        analysisId,
        expectedRevision: input.diffHash,
        token,
        deadlineMs,
        sourceEnv,
        phase: 'after-measures',
      });

      await verifyCandidateSnapshot({ ...input, baseSha: verifiedBaseSha }, sourceEnv);

      const passed = gateStatus === 'OK' && newViolations === 0;
      return {
        passed,
        newIssues: newViolations,
        diffHash: input.diffHash,
        summary: `project=${config.targetProjectKey} branch=${config.branchName} analysis=${analysisId} revision=${input.diffHash} gate=${gateStatus} newViolations=${newViolations}`,
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
