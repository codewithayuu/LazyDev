import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSafe, isExecutableFile, resolveExecutableOnPath } from '../crew/pnpmExec.js';
import { redactSecrets } from '../workers/tirionWorker.js';

export type OrchestratorCheckStatus = 'verified' | 'configured' | 'missing' | 'invalid';

export interface OrchestratorSonarCheck {
  name: string;
  status: OrchestratorCheckStatus;
  detail: string;
}

export interface OrchestratorSonarReadiness {
  ok: boolean;
  rootDir: string;
  propertiesPath: string;
  projectKey?: string;
  organization?: string;
  sourcesPath?: string;
  testsPath?: string;
  lcovPath?: string;
  scannerBin?: string;
  checks: OrchestratorSonarCheck[];
  errors: string[];
}

export interface OrchestratorSonarOptions {
  rootDir?: string;
  propertiesPath?: string;
  scannerCommand?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RunOrchestratorSonarOptions extends OrchestratorSonarOptions {
  allowUpload?: boolean;
  execFn?: typeof execFileSafe;
}

export interface RunOrchestratorSonarResult {
  ok: boolean;
  readiness: OrchestratorSonarReadiness;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

const SAFE_SONAR_ID_RE = /^[A-Za-z0-9._:/-]+$/;
const DEFAULT_SCANNER_TIMEOUT_MS = 120_000;
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const CANDIDATE_ORCHESTRATOR_ROOTS = [resolve(THIS_DIR, '../..'), resolve(THIS_DIR, '../../..')];

export interface ResolvedSonarScanner {
  bin: string;
  source: 'override' | 'bundled' | 'path';
}

export async function resolveTrustedSonarScanner(options: {
  scannerCommand?: string;
  env?: NodeJS.ProcessEnv;
  orchestratorRoots?: readonly string[];
} = {}): Promise<ResolvedSonarScanner | undefined> {
  const sourceEnv = options.env ?? process.env;
  const explicit = (options.scannerCommand ?? sourceEnv.NIGHTSHIFT_SONAR_SCANNER_BIN ?? '').trim();

  if (explicit.length > 0) {
    // Never resolve relative paths (e.g. ./node_modules/.bin/scanner) against a target worktree.
    if ((explicit.includes('/') || explicit.includes('\\')) && !isAbsolute(explicit)) {
      return undefined;
    }
    const resolved = await resolveExecutableOnPath(explicit, sourceEnv);
    return resolved ? { bin: resolved, source: 'override' } : undefined;
  }

  const roots = options.orchestratorRoots ?? CANDIDATE_ORCHESTRATOR_ROOTS;
  for (const root of roots) {
    const bundled = join(root, 'node_modules', '.bin', 'sonar-scanner-npm');
    if (await isExecutableFile(bundled)) {
      return { bin: bundled, source: 'bundled' };
    }
  }

  const onPath = await resolveExecutableOnPath('sonar-scanner', sourceEnv);
  return onPath ? { bin: onPath, source: 'path' } : undefined;
}

export function parseSonarProperties(raw: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key.length > 0) {
      props[key] = val;
    }
  }
  return props;
}

function validateSafeSonarId(label: string, value: string): string | undefined {
  if (!value || value.includes('\0') || !SAFE_SONAR_ID_RE.test(value)) {
    return `${label} contains invalid characters or is empty`;
  }
  return undefined;
}

async function hasMatchingFile(dirPath: string, suffix: string): Promise<boolean> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      if (entry.isFile() && entry.name.endsWith(suffix)) return true;
      if (entry.isDirectory() && await hasMatchingFile(full, suffix)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function checkOrchestratorSonarReadiness(
  options: OrchestratorSonarOptions = {},
): Promise<OrchestratorSonarReadiness> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const propertiesPath = resolve(rootDir, options.propertiesPath ?? 'sonar-project.properties');
  const sourceEnv = options.env ?? process.env;
  const checks: OrchestratorSonarCheck[] = [];
  const errors: string[] = [];

  let props: Record<string, string> = {};
  try {
    const raw = await readFile(propertiesPath, 'utf8');
    props = parseSonarProperties(raw);
    checks.push({
      name: 'properties',
      status: 'verified',
      detail: `Loaded ${propertiesPath}`,
    });
  } catch (error) {
    const msg = `Missing or unreadable ${propertiesPath}: ${redactSecrets((error as Error).message, sourceEnv)}`;
    checks.push({ name: 'properties', status: 'missing', detail: msg });
    errors.push(msg);
  }

  const rawOrg = (sourceEnv.NIGHTSHIFT_ORCHESTRATOR_SONAR_ORG ?? props['sonar.organization'] ?? '').trim();
  const rawProject = (sourceEnv.NIGHTSHIFT_ORCHESTRATOR_SONAR_PROJECT ?? props['sonar.projectKey'] ?? '').trim();
  const orgErr = validateSafeSonarId('sonar.organization', rawOrg);
  const projErr = validateSafeSonarId('sonar.projectKey', rawProject);

  if (orgErr || projErr) {
    const msg = [orgErr, projErr].filter(Boolean).join('; ');
    checks.push({ name: 'identity', status: 'invalid', detail: msg });
    errors.push(msg);
  } else {
    checks.push({
      name: 'identity',
      status: 'configured',
      detail: `organization=${rawOrg}, projectKey=${rawProject}`,
    });
  }

  const sourcesRel = (props['sonar.sources'] ?? '').trim();
  const testsRel = (props['sonar.tests'] ?? '').trim();
  const sourcesPath = sourcesRel ? resolve(rootDir, sourcesRel) : undefined;
  const testsPath = testsRel ? resolve(rootDir, testsRel) : undefined;

  const hasSrc = sourcesPath ? await hasMatchingFile(sourcesPath, '.ts') : false;
  const hasTests = testsPath ? await hasMatchingFile(testsPath, '.test.ts') : false;
  if (hasSrc && hasTests) {
    checks.push({
      name: 'sources',
      status: 'verified',
      detail: `Mapped sources (${sourcesRel}) and tests (${testsRel})`,
    });
  } else {
    const missing = [
      !hasSrc ? `sonar.sources (${sourcesRel || 'unset'})` : '',
      !hasTests ? `sonar.tests (${testsRel || 'unset'})` : '',
    ].filter(Boolean).join(', ');
    const msg = `Invalid or empty source/test mapping: ${missing}`;
    checks.push({ name: 'sources', status: 'missing', detail: msg });
    errors.push(msg);
  }

  const lcovRel = (props['sonar.javascript.lcov.reportPaths'] ?? '').trim();
  const lcovPath = lcovRel ? resolve(rootDir, lcovRel) : undefined;
  let lcovOk = false;
  if (lcovPath) {
    try {
      const info = await stat(lcovPath);
      if (info.isFile() && info.size > 0) {
        const text = await readFile(lcovPath, 'utf8');
        lcovOk = text.includes('SF:') && text.includes('end_of_record');
      }
    } catch {
      lcovOk = false;
    }
  }
  if (lcovOk && lcovPath) {
    checks.push({
      name: 'lcov',
      status: 'verified',
      detail: `Nonempty LCOV report at ${lcovRel}`,
    });
  } else {
    const msg = `Missing or empty LCOV report at ${lcovRel || '(unset)'}; run npm run test:coverage first`;
    checks.push({ name: 'lcov', status: 'missing', detail: msg });
    errors.push(msg);
  }

  const explicitScanner = (options.scannerCommand ?? sourceEnv.NIGHTSHIFT_SONAR_SCANNER_BIN ?? '').trim();
  const resolvedScanner = await resolveTrustedSonarScanner({
    ...(options.scannerCommand !== undefined ? { scannerCommand: options.scannerCommand } : {}),
    env: sourceEnv,
  });
  const scannerBin = resolvedScanner?.bin;
  if (resolvedScanner) {
    const bootstrapNote =
      resolvedScanner.source === 'bundled'
        ? 'Bundled @sonar/scan (sonar-scanner-npm)'
        : resolvedScanner.source === 'override'
          ? 'Configured scanner override'
          : 'PATH sonar-scanner';
    checks.push({
      name: 'scanner',
      status: 'verified',
      detail: `${bootstrapNote} ready at ${resolvedScanner.bin} (first live run may bootstrap JRE/scanner cache if not cached; offline check does not probe network)`,
    });
  } else {
    const targetDesc = explicitScanner || 'bundled sonar-scanner-npm or PATH sonar-scanner';
    const msg = `Trusted sonar scanner executable not found (${targetDesc}); install project dependencies (npm ci) or set an absolute/PATH NIGHTSHIFT_SONAR_SCANNER_BIN`;
    checks.push({ name: 'scanner', status: 'missing', detail: msg });
    errors.push(msg);
  }

  const tokenPresent = Boolean((sourceEnv.SONAR_TOKEN ?? '').trim());
  if (tokenPresent) {
    checks.push({
      name: 'credentials',
      status: 'configured',
      detail: 'SONAR_TOKEN present in environment (value redacted)',
    });
  } else {
    const msg = 'Missing SONAR_TOKEN environment variable (required only for opt-in live upload)';
    checks.push({ name: 'credentials', status: 'missing', detail: msg });
    errors.push(msg);
  }

  return {
    ok: errors.length === 0,
    rootDir,
    propertiesPath,
    ...(orgErr ? {} : { organization: rawOrg }),
    ...(projErr ? {} : { projectKey: rawProject }),
    ...(sourcesPath ? { sourcesPath } : {}),
    ...(testsPath ? { testsPath } : {}),
    ...(lcovPath ? { lcovPath } : {}),
    ...(scannerBin ? { scannerBin } : {}),
    checks,
    errors,
  };
}

export async function runOrchestratorSonarAnalysis(
  options: RunOrchestratorSonarOptions = {},
): Promise<RunOrchestratorSonarResult> {
  const sourceEnv = options.env ?? process.env;
  const readiness = await checkOrchestratorSonarReadiness(options);
  const allowUpload = options.allowUpload === true || sourceEnv.NIGHTSHIFT_ALLOW_SONAR_UPLOAD === '1';

  if (!allowUpload) {
    return {
      ok: false,
      readiness,
      exitCode: null,
      stdout: '',
      stderr: 'Opt-in upload not enabled: pass --analyze with NIGHTSHIFT_ALLOW_SONAR_UPLOAD=1 to run live SonarQube Cloud analysis.',
    };
  }

  if (!readiness.ok || !readiness.scannerBin || !readiness.projectKey || !readiness.organization) {
    return {
      ok: false,
      readiness,
      exitCode: null,
      stdout: '',
      stderr: readiness.errors.join('; '),
    };
  }

  const execFn = options.execFn ?? execFileSafe;
  const args = [
    `-Dsonar.projectKey=${readiness.projectKey}`,
    `-Dsonar.organization=${readiness.organization}`,
  ];
  const res = await execFn(readiness.scannerBin, args, {
    cwd: readiness.rootDir,
    timeoutMs: DEFAULT_SCANNER_TIMEOUT_MS,
    env: {
      ...sourceEnv,
      SONAR_TOKEN: sourceEnv.SONAR_TOKEN!,
    },
  });

  return {
    ok: res.exitCode === 0 && !res.timedOut,
    readiness,
    exitCode: res.exitCode,
    stdout: redactSecrets(res.stdout, sourceEnv),
    stderr: redactSecrets(res.stderr, sourceEnv),
  };
}
