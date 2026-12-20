import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { encodeStableMutantIdentity, sha256Hex } from '../stryker/fingerprint.js';
import type { MutantCluster, ParsedMutant } from '../stryker/types.js';
import { safeCall } from '../utils/safeCall.js';

export type HoldoutCallerRole = 'M5_EVALUATOR' | 'M4_REPAIR' | 'SURGEON' | 'TIRION' | 'UNKNOWN';
export type HoldoutBucket = 'dev' | 'sealed_validation' | 'final_unseen';

export class HoldoutBoundaryError extends Error {
  readonly code: 'BOUNDARY_VIOLATION' | 'INTEGRITY_ERROR' | 'WORKSPACE_CONFINEMENT_ERROR';

  constructor(
    code: 'BOUNDARY_VIOLATION' | 'INTEGRITY_ERROR' | 'WORKSPACE_CONFINEMENT_ERROR',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HoldoutBoundaryError';
    this.code = code;
  }
}

export interface HoldoutMutantRecord {
  id: string;
  filePath: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  mutatorName: string;
  replacement: string;
  original?: string;
  status: ParsedMutant['status'];
  fingerprint: string;
  sortKey: string;
  bucket: HoldoutBucket;
}

export interface HoldoutManifestEntry {
  shardId: string;
  filePath: string;
  sha256: string;
  bytes: number;
  totalCount: number;
  devCount: number;
  sealedValidationCount: number;
  finalUnseenCount: number;
  holdoutAdequate: boolean;
  smallSetNote?: string;
}

export interface HoldoutManifest {
  version: 1;
  runId: string;
  createdAt: string;
  updatedAt: string;
  shards: Record<string, HoldoutManifestEntry>;
}

export interface HoldoutManifestRef {
  path: string;
  sha256: string;
  bytes: number;
}

export interface SealedShardHoldout {
  version: 1;
  runId: string;
  shardId: string;
  updatedAt: string;
  totalCount: number;
  devCount: number;
  sealedValidationCount: number;
  finalUnseenCount: number;
  holdoutAdequate: boolean;
  smallSetNote?: string;
  sealedValidation: HoldoutMutantRecord[];
  finalUnseen: HoldoutMutantRecord[];
}

export interface HoldoutSplitCounts {
  total: number;
  dev: number;
  sealedValidation: number;
  finalUnseen: number;
  sealedTotal: number;
}

export interface HoldoutSplitResult {
  shardId: string;
  devClusters: MutantCluster[];
  counts: HoldoutSplitCounts;
  holdoutAdequate: boolean;
  smallSetNote?: string;
  manifestRef: HoldoutManifestRef;
  /** In-memory only for orchestrator no-leak verification; never pass to repair/prompts. */
  guardTokens: string[];
}

export interface PartitionHoldoutInput {
  runId: string;
  runsRoot?: string;
  repoPath: string;
  worktreePath?: string;
  shardId: string;
  missingTestClusters: readonly MutantCluster[];
  expectedManifestSha256?: string;
  now?: () => Date;
}

export interface VerifyHoldoutResumeInput {
  runId: string;
  runsRoot?: string;
  expectedManifestSha256: string;
  expectedManifestBytes?: number;
}

export interface EvaluatorHoldoutData {
  manifest: HoldoutManifest;
  shards: Record<string, SealedShardHoldout>;
}

const HEX64_RE = /^[0-9a-f]{64}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWithinDir(candidatePath: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`) && rel !== '.');
}

function assertNotInsideRepairWorkspace(
  sealedDir: string,
  repoPath: string,
  worktreePath?: string,
): void {
  const worktreesRoot = resolve(repoPath, '.nightshift-worktrees');
  if (isWithinDir(sealedDir, worktreesRoot)) {
    throw new HoldoutBoundaryError(
      'WORKSPACE_CONFINEMENT_ERROR',
      `Sealed holdout directory must not reside inside repair worktrees: ${sealedDir}`,
    );
  }
  if (worktreePath && isWithinDir(sealedDir, worktreePath)) {
    throw new HoldoutBoundaryError(
      'WORKSPACE_CONFINEMENT_ERROR',
      `Sealed holdout directory must not reside inside repair worktree: ${sealedDir}`,
    );
  }
}

export function resolveSealedHoldoutDir(runId: string, runsRoot = 'runs'): string {
  if (!runId || runId.includes('..') || runId.includes('/') || runId.includes('\\')) {
    throw new HoldoutBoundaryError('WORKSPACE_CONFINEMENT_ERROR', `Invalid runId for holdout dir: ${runId}`);
  }
  return resolve(runsRoot, runId, 'sealed_holdout');
}

export function assertRepairBoundaryNotHoldout(callerRole: string): void {
  if (callerRole !== 'M5_EVALUATOR') {
    throw new HoldoutBoundaryError(
      'BOUNDARY_VIOLATION',
      `Access to sealed holdout denied for role "${callerRole}"; only M5_EVALUATOR may read sealed holdout artifacts`,
    );
  }
}

export function computeHoldoutSplitCounts(total: number): {
  dev: number;
  sealedValidation: number;
  finalUnseen: number;
  holdoutAdequate: boolean;
  smallSetNote?: string;
} {
  if (total <= 0) {
    return {
      dev: 0,
      sealedValidation: 0,
      finalUnseen: 0,
      holdoutAdequate: false,
      smallSetNote: 'Empty MISSING_TEST set (0 mutants); no dev or sealed mutants.',
    };
  }
  if (total === 1) {
    return {
      dev: 1,
      sealedValidation: 0,
      finalUnseen: 0,
      holdoutAdequate: false,
      smallSetNote: 'Small set (1 mutant): assigned 1 to dev and 0 to sealed/final to preserve repairability.',
    };
  }
  if (total <= 3) {
    return {
      dev: total - 1,
      sealedValidation: 1,
      finalUnseen: 0,
      holdoutAdequate: false,
      smallSetNote: `Small set (${total} mutants): assigned ${total - 1} to dev and 1 to sealed_validation; too small for distinct final_unseen subset.`,
    };
  }

  const sealedTotal = Math.min(total - 1, Math.max(1, Math.round(total * 0.3)));
  const dev = total - sealedTotal;
  const finalUnseen = sealedTotal >= 2 ? Math.max(1, Math.round(sealedTotal / 3)) : 0;
  const sealedValidation = sealedTotal - finalUnseen;
  return {
    dev,
    sealedValidation,
    finalUnseen,
    holdoutAdequate: true,
  };
}

function buildRankedMutants(
  shardId: string,
  clusters: readonly MutantCluster[],
): Array<{ mutant: ParsedMutant; fingerprint: string; sortKey: string }> {
  const seenFingerprints = new Set<string>();
  const items: Array<{ mutant: ParsedMutant; fingerprint: string; sortKey: string }> = [];

  for (const cluster of clusters) {
    for (const mutant of cluster.mutants) {
      const identity = encodeStableMutantIdentity(
        mutant.filePath,
        mutant.location,
        mutant.mutatorName,
        mutant.replacement,
      );
      const fingerprint = sha256Hex(identity);
      if (seenFingerprints.has(fingerprint)) continue;
      seenFingerprints.add(fingerprint);
      const sortKey = sha256Hex(`${shardId}\0${fingerprint}`);
      items.push({ mutant, fingerprint, sortKey });
    }
  }

  items.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.mutant.id.localeCompare(b.mutant.id));
  return items;
}

function rebuildDevClusters(
  originalClusters: readonly MutantCluster[],
  devFingerprints: ReadonlySet<string>,
  sortOrderByFingerprint: ReadonlyMap<string, string>,
): MutantCluster[] {
  const devClusters: MutantCluster[] = [];
  for (const cluster of originalClusters) {
    const kept = cluster.mutants.filter((m) => {
      const fp = sha256Hex(encodeStableMutantIdentity(m.filePath, m.location, m.mutatorName, m.replacement));
      return devFingerprints.has(fp);
    });
    if (kept.length === 0) continue;
    kept.sort((a, b) => {
      const fpA = sha256Hex(encodeStableMutantIdentity(a.filePath, a.location, a.mutatorName, a.replacement));
      const fpB = sha256Hex(encodeStableMutantIdentity(b.filePath, b.location, b.mutatorName, b.replacement));
      return (sortOrderByFingerprint.get(fpA) ?? fpA).localeCompare(sortOrderByFingerprint.get(fpB) ?? fpB);
    });
    const startLine = Math.min(...kept.map((m) => m.location.start.line));
    const endLine = Math.max(...kept.map((m) => m.location.end.line));
    devClusters.push({
      filePath: cluster.filePath,
      startLine,
      endLine,
      mutants: kept,
    });
  }
  return devClusters;
}

function toHoldoutRecord(
  entry: { mutant: ParsedMutant; fingerprint: string; sortKey: string },
  bucket: HoldoutBucket,
): HoldoutMutantRecord {
  const { mutant, fingerprint, sortKey } = entry;
  return {
    id: mutant.id,
    filePath: mutant.filePath,
    line: mutant.location.start.line,
    column: mutant.location.start.column,
    endLine: mutant.location.end.line,
    endColumn: mutant.location.end.column,
    mutatorName: mutant.mutatorName,
    replacement: mutant.replacement,
    ...(mutant.original === undefined ? {} : { original: mutant.original }),
    status: mutant.status,
    fingerprint,
    sortKey,
    bucket,
  };
}

async function ensureRestrictiveDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const linkInfo = await lstat(dirPath);
  if (linkInfo.isSymbolicLink() || !linkInfo.isDirectory()) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Holdout path is not a regular directory: ${dirPath}`);
  }
  await chmod(dirPath, 0o700);
}

async function writeRestrictiveAtomicJson(
  filePath: string,
  payload: unknown,
): Promise<{ sha256: string; bytes: number }> {
  await ensureRestrictiveDir(dirname(filePath));
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(tmpPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  return {
    sha256: createHash('sha256').update(serialized, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(serialized, 'utf8'),
  };
}

async function assertConfinedRegularFile(
  rootDir: string,
  filePath: string,
): Promise<string> {
  const resolvedRoot = resolve(rootDir);
  const resolvedFile = resolve(filePath);
  if (!resolvedFile.startsWith(`${resolvedRoot}${sep}`)) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Holdout file escapes sealed directory: ${filePath}`);
  }
  let linkInfo;
  try {
    linkInfo = await lstat(resolvedFile);
  } catch (error) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Missing sealed holdout file: ${filePath}`, { cause: error });
  }
  if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Sealed holdout artifact is not a regular file: ${filePath}`);
  }
  const [realRoot, realFile] = await Promise.all([realpath(resolvedRoot), realpath(resolvedFile)]);
  if (!realFile.startsWith(`${realRoot}${sep}`)) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Sealed holdout realpath escapes directory: ${filePath}`);
  }
  const modeBits = linkInfo.mode & 0o077;
  if (modeBits !== 0) {
    throw new HoldoutBoundaryError(
      'INTEGRITY_ERROR',
      `Sealed holdout file ${filePath} has overly permissive mode ${(linkInfo.mode & 0o777).toString(8)}`,
    );
  }
  return realFile;
}

async function readVerifiedHoldoutJson<T>(
  rootDir: string,
  filePath: string,
  expectedSha256?: string,
  expectedBytes?: number,
): Promise<T> {
  const safePath = await assertConfinedRegularFile(rootDir, filePath);
  const raw = await readFile(safePath, 'utf8');
  const actualBytes = Buffer.byteLength(raw, 'utf8');
  if (expectedBytes !== undefined && actualBytes !== expectedBytes) {
    throw new HoldoutBoundaryError(
      'INTEGRITY_ERROR',
      `Holdout byte length mismatch for ${filePath}: ${actualBytes} !== ${expectedBytes}`,
    );
  }
  const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (expectedSha256 !== undefined && actualSha !== expectedSha256.toLowerCase()) {
    throw new HoldoutBoundaryError(
      'INTEGRITY_ERROR',
      `Holdout SHA-256 mismatch for ${filePath}`,
    );
  }
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Corrupt JSON in holdout file ${filePath}`, { cause: error });
  }
}

function validateManifestShape(raw: unknown, expectedRunId: string): raw is HoldoutManifest {
  if (!isRecord(raw)) return false;
  if (raw.version !== 1 || raw.runId !== expectedRunId || !isRecord(raw.shards)) {
    return false;
  }
  for (const [shardId, entry] of Object.entries(raw.shards)) {
    if (!isRecord(entry) || entry.shardId !== shardId || typeof entry.filePath !== 'string') {
      return false;
    }
    if (typeof entry.sha256 !== 'string' || !HEX64_RE.test(entry.sha256)) return false;
    if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) return false;
  }
  return true;
}

async function loadOrInitializeManifest(
  sealedDir: string,
  manifestPath: string,
  runId: string,
  expectedSha256: string | undefined,
  nowIso: string,
): Promise<HoldoutManifest> {
  let exists = false;
  try {
    await stat(manifestPath);
    exists = true;
  } catch {
    exists = false;
  }

  if (!exists) {
    if (expectedSha256) {
      throw new HoldoutBoundaryError(
        'INTEGRITY_ERROR',
        `Expected sealed holdout manifest missing at ${manifestPath}`,
      );
    }
    return {
      version: 1,
      runId,
      createdAt: nowIso,
      updatedAt: nowIso,
      shards: {},
    };
  }

  const parsed = await readVerifiedHoldoutJson<unknown>(sealedDir, manifestPath, expectedSha256);
  if (!validateManifestShape(parsed, runId)) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Malformed sealed holdout manifest at ${manifestPath}`);
  }
  return parsed;
}

function collectGuardTokens(
  sealedDir: string,
  shardFilePath: string,
  sealedValidation: readonly HoldoutMutantRecord[],
  finalUnseen: readonly HoldoutMutantRecord[],
): string[] {
  const tokens = new Set<string>([
    'sealed_holdout',
    sealedDir,
    shardFilePath,
    'sealed_validation',
    'final_unseen',
  ]);
  for (const m of sealedValidation) {
    tokens.add(m.id);
    tokens.add(m.fingerprint);
  }
  for (const m of finalUnseen) {
    tokens.add(m.id);
    tokens.add(m.fingerprint);
  }
  return [...tokens].filter((t) => t.length >= 4);
}

/**
 * Deterministically partitions a file's MISSING_TEST survivors into ~70% dev and ~30% sealed
 * (with a distinct final_unseen subset), persisting sealed artifacts outside the repair workspace.
 */
export async function partitionAndPersistHoldout(
  input: PartitionHoldoutInput,
): Promise<HoldoutSplitResult> {
  const runsRoot = input.runsRoot ?? 'runs';
  const sealedDir = resolveSealedHoldoutDir(input.runId, runsRoot);
  assertNotInsideRepairWorkspace(sealedDir, input.repoPath, input.worktreePath);

  const callResult = await safeCall(async () => {
    await ensureRestrictiveDir(sealedDir);
    const nowIso = (input.now ?? (() => new Date()))().toISOString();
    const manifestPath = join(sealedDir, 'manifest.json');
    const manifest = await loadOrInitializeManifest(
      sealedDir,
      manifestPath,
      input.runId,
      input.expectedManifestSha256,
      nowIso,
    );

    const ranked = buildRankedMutants(input.shardId, input.missingTestClusters);
    const split = computeHoldoutSplitCounts(ranked.length);

    const devItems = ranked.slice(0, split.dev);
    const sealedValItems = ranked.slice(split.dev, split.dev + split.sealedValidation);
    const finalItems = ranked.slice(split.dev + split.sealedValidation);

    const devFingerprints = new Set(devItems.map((item) => item.fingerprint));
    const sortOrderByFingerprint = new Map(ranked.map((item) => [item.fingerprint, item.sortKey]));
    const devClusters = rebuildDevClusters(input.missingTestClusters, devFingerprints, sortOrderByFingerprint);

    const sealedValidation = sealedValItems.map((item) => toHoldoutRecord(item, 'sealed_validation'));
    const finalUnseen = finalItems.map((item) => toHoldoutRecord(item, 'final_unseen'));

    const shardFileName = `${sha256Hex(input.shardId).slice(0, 24)}.json`;
    const shardFilePath = join(sealedDir, shardFileName);
    const shardPayload: SealedShardHoldout = {
      version: 1,
      runId: input.runId,
      shardId: input.shardId,
      updatedAt: nowIso,
      totalCount: ranked.length,
      devCount: devItems.length,
      sealedValidationCount: sealedValidation.length,
      finalUnseenCount: finalUnseen.length,
      holdoutAdequate: split.holdoutAdequate,
      ...(split.smallSetNote ? { smallSetNote: split.smallSetNote } : {}),
      sealedValidation,
      finalUnseen,
    };

    const shardMeta = await writeRestrictiveAtomicJson(shardFilePath, shardPayload);
    manifest.updatedAt = nowIso;
    manifest.shards[input.shardId] = {
      shardId: input.shardId,
      filePath: shardFilePath,
      sha256: shardMeta.sha256,
      bytes: shardMeta.bytes,
      totalCount: ranked.length,
      devCount: devItems.length,
      sealedValidationCount: sealedValidation.length,
      finalUnseenCount: finalUnseen.length,
      holdoutAdequate: split.holdoutAdequate,
      ...(split.smallSetNote ? { smallSetNote: split.smallSetNote } : {}),
    };

    const manifestMeta = await writeRestrictiveAtomicJson(manifestPath, manifest);
    return {
      shardId: input.shardId,
      devClusters,
      counts: {
        total: ranked.length,
        dev: devItems.length,
        sealedValidation: sealedValidation.length,
        finalUnseen: finalUnseen.length,
        sealedTotal: sealedValidation.length + finalUnseen.length,
      },
      holdoutAdequate: split.holdoutAdequate,
      ...(split.smallSetNote ? { smallSetNote: split.smallSetNote } : {}),
      manifestRef: {
        path: manifestPath,
        sha256: manifestMeta.sha256,
        bytes: manifestMeta.bytes,
      },
      guardTokens: collectGuardTokens(sealedDir, shardFilePath, sealedValidation, finalUnseen),
    };
  }, { label: 'holdout-split-persist' });

  if (!callResult.ok) {
    if (callResult.cause instanceof HoldoutBoundaryError) {
      throw callResult.cause;
    }
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', callResult.error, { cause: callResult.cause });
  }
  return callResult.value;
}

/**
 * Verifies sealed_holdout manifest and all referenced shard files on resume.
 */
export async function verifySealedHoldoutIntegrity(
  input: VerifyHoldoutResumeInput,
): Promise<HoldoutManifest> {
  const sealedDir = resolveSealedHoldoutDir(input.runId, input.runsRoot ?? 'runs');
  const manifestPath = join(sealedDir, 'manifest.json');
  const dirInfo = await lstat(sealedDir).catch((error) => {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Missing sealed holdout dir: ${sealedDir}`, { cause: error });
  });
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Invalid sealed holdout dir: ${sealedDir}`);
  }
  if ((dirInfo.mode & 0o077) !== 0) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Insecure permissions on sealed holdout dir: ${sealedDir}`);
  }

  const parsed = await readVerifiedHoldoutJson<unknown>(
    sealedDir,
    manifestPath,
    input.expectedManifestSha256,
    input.expectedManifestBytes,
  );
  if (!validateManifestShape(parsed, input.runId)) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Malformed sealed holdout manifest at ${manifestPath}`);
  }
  for (const entry of Object.values(parsed.shards)) {
    await readVerifiedHoldoutJson<SealedShardHoldout>(
      sealedDir,
      entry.filePath,
      entry.sha256,
      entry.bytes,
    );
  }
  return parsed;
}

/**
 * Evaluator-only access for M5. Rejects any non-evaluator caller (e.g., M4 repair, Surgeon, Tirion).
 */
export async function readSealedHoldoutForEvaluator(input: {
  caller: HoldoutCallerRole;
  runId: string;
  runsRoot?: string;
  expectedManifestSha256?: string;
  expectedManifestBytes?: number;
}): Promise<EvaluatorHoldoutData> {
  assertRepairBoundaryNotHoldout(input.caller);
  const sealedDir = resolveSealedHoldoutDir(input.runId, input.runsRoot ?? 'runs');
  const manifestPath = join(sealedDir, 'manifest.json');
  const manifest = await readVerifiedHoldoutJson<unknown>(
    sealedDir,
    manifestPath,
    input.expectedManifestSha256,
    input.expectedManifestBytes,
  );
  if (!validateManifestShape(manifest, input.runId)) {
    throw new HoldoutBoundaryError('INTEGRITY_ERROR', `Malformed sealed holdout manifest at ${manifestPath}`);
  }
  const shards: Record<string, SealedShardHoldout> = {};
  for (const [shardId, entry] of Object.entries(manifest.shards)) {
    shards[shardId] = await readVerifiedHoldoutJson<SealedShardHoldout>(
      sealedDir,
      entry.filePath,
      entry.sha256,
      entry.bytes,
    );
  }
  return { manifest, shards };
}

/**
 * Asserts that no sealed/final holdout tokens, IDs, or paths leak into repair prompts, logs, or retries.
 */
export function assertNoHoldoutLeak(text: string, guardTokens: readonly string[], contextLabel = 'repair-payload'): void {
  if (!text) return;
  for (const token of guardTokens) {
    if (token.length >= 4 && text.includes(token)) {
      throw new HoldoutBoundaryError(
        'BOUNDARY_VIOLATION',
        `Holdout leak detected in ${contextLabel}: forbidden token "${token.slice(0, 24)}"`,
      );
    }
  }
}

/**
 * Redacts any accidental holdout tokens from repair-visible feedback or log lines.
 */
export function sanitizeRepairText(text: string, guardTokens: readonly string[]): string {
  let sanitized = text;
  for (const token of guardTokens) {
    if (token.length >= 4 && sanitized.includes(token)) {
      sanitized = sanitized.replaceAll(token, '[REDACTED_HOLDOUT]');
    }
  }
  return sanitized;
}
