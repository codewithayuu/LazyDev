import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { isValidBaselineFingerprint, type BaselineFingerprint } from '../stryker/fingerprint.js';

export const MAX_CHECKPOINT_BYTES = 1024 * 1024;

const transitions = {
  PENDING: ['SCANNED'],
  SCANNED: ['TRIAGED', 'NO_ACTIONABLE', 'EQUIVALENT_SKIP', 'DEFERRED_TO_HUMAN'],
  TRIAGED: ['PATCHING', 'NO_ACTIONABLE', 'EQUIVALENT_SKIP', 'DEFERRED_TO_HUMAN'],
  PATCHING: ['VERIFIED', 'DEFERRED_TO_HUMAN', 'PATCHING'],
  NO_ACTIONABLE: [],
  VERIFIED: [],
  EQUIVALENT_SKIP: [],
  DEFERRED_TO_HUMAN: [],
} as const;

export type ShardState = keyof typeof transitions;
export type CheckpointErrorCode =
  | 'CORRUPT_STATE'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_TRANSITION'
  | 'TERMINAL_STATE'
  | 'REPO_MISMATCH'
  | 'STALE_STATE';

export class CheckpointError extends Error {
  readonly code: CheckpointErrorCode;

  constructor(code: CheckpointErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CheckpointError';
    this.code = code;
  }
}

export function isTerminal(state: ShardState): boolean {
  return transitions[state].length === 0;
}

export function assertTransition(from: ShardState, to: ShardState): void {
  if (isTerminal(from)) {
    throw new CheckpointError('TERMINAL_STATE', `Cannot leave ${from}`);
  }
  const allowed: readonly ShardState[] = transitions[from];
  if (!allowed.includes(to)) {
    throw new CheckpointError('INVALID_TRANSITION', `Invalid transition: ${from} -> ${to}`);
  }
}

interface Timestamps {
  createdAt: string;
  updatedAt: string;
}

export interface DiskArtifactRef {
  path: string;
  sha256: string;
  bytes?: number;
}

export interface ShardCheckpoint extends Timestamps {
  id: string;
  state: ShardState;
  clusters: object[];
  clustersRef?: DiskArtifactRef;
  attempts: number;
  revision?: number;
  lastError?: string;
  commitSha?: string;
  statusCounts?: object;
  baselineFingerprint?: BaselineFingerprint;
  baselineFingerprintRef?: DiskArtifactRef;
  triageHandoff?: object;
  triageHandoffRef?: DiskArtifactRef;
  surgeonState?: object;
}

export interface TransitionExpectation {
  revision?: number;
  state?: ShardState;
  attempts?: number;
}

export type ShardUpdate = Partial<Pick<
  ShardCheckpoint,
  'clusters' | 'attempts' | 'lastError' | 'commitSha' | 'statusCounts' | 'baselineFingerprint' | 'triageHandoff' | 'surgeonState'
>>;

export interface PersistedFinalRescanShard {
  statusCounts: {
    total: number;
    killed: number;
    timeout: number;
    survived: number;
    noCoverage: number;
    compileError: number;
    ignored: number;
  };
  sourceSha256: string;
  stableMutantCount: number;
  baselineFingerprintSha256?: string;
  shardState?: ShardState;
  commitSha?: string;
}

export interface PersistedFinalRescan {
  integrationBranch: string;
  integrationHead: string;
  recordedAt: string;
  shards: Record<string, PersistedFinalRescanShard>;
}

export interface Checkpoint extends Timestamps {
  version: 1;
  repoPath?: string;
  liveProvenance?: boolean;
  queueRef?: DiskArtifactRef;
  sealedHoldoutRef?: DiskArtifactRef;
  historicalReplayRef?: DiskArtifactRef;
  verificationRef?: DiskArtifactRef;
  autopsyRef?: DiskArtifactRef;
  draftPrRef?: DiskArtifactRef;
  shards: Record<string, ShardCheckpoint>;
  finalRescan?: PersistedFinalRescan;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function validDiskArtifactRef(value: unknown): boolean {
  if (!record(value)) return false;
  return (
    typeof value.path === 'string' &&
    value.path.length > 0 &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(value.sha256) &&
    (value.bytes === undefined || (typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes >= 0))
  );
}

function validShard(id: string, shard: unknown): boolean {
  return id.length > 0 && record(shard) && shard.id === id &&
    typeof shard.state === 'string' && Object.hasOwn(transitions, shard.state) &&
    Array.isArray(shard.clusters) && shard.clusters.every(record) &&
    (shard.clustersRef === undefined || validDiskArtifactRef(shard.clustersRef)) &&
    typeof shard.attempts === 'number' && Number.isSafeInteger(shard.attempts) && shard.attempts >= 0 &&
    (shard.revision === undefined || (typeof shard.revision === 'number' && Number.isSafeInteger(shard.revision) && shard.revision >= 0)) &&
    (shard.lastError === undefined || typeof shard.lastError === 'string') &&
    (shard.commitSha === undefined || typeof shard.commitSha === 'string') &&
    (shard.statusCounts === undefined || record(shard.statusCounts)) &&
    (shard.baselineFingerprint === undefined || isValidBaselineFingerprint(shard.baselineFingerprint)) &&
    (shard.baselineFingerprintRef === undefined || validDiskArtifactRef(shard.baselineFingerprintRef)) &&
    (shard.triageHandoff === undefined || record(shard.triageHandoff)) &&
    (shard.triageHandoffRef === undefined || validDiskArtifactRef(shard.triageHandoffRef)) &&
    (shard.surgeonState === undefined || record(shard.surgeonState)) &&
    timestamp(shard.createdAt) && timestamp(shard.updatedAt);
}

function parseCheckpoint(text: string): Checkpoint {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (cause) {
    throw new CheckpointError('CORRUPT_STATE', 'Invalid checkpoint JSON', { cause });
  }
  if (!record(data) || !Number.isSafeInteger(data.version)) {
    throw new CheckpointError('CORRUPT_STATE', 'Missing or malformed checkpoint version');
  }
  if (data.version !== 1) {
    throw new CheckpointError('UNSUPPORTED_VERSION', `Unsupported checkpoint version: ${data.version}`);
  }
  if (!timestamp(data.createdAt) || !timestamp(data.updatedAt) || !record(data.shards) ||
      (data.repoPath !== undefined && (typeof data.repoPath !== 'string' || data.repoPath.length === 0)) ||
      (data.liveProvenance !== undefined && typeof data.liveProvenance !== 'boolean') ||
      (data.queueRef !== undefined && !validDiskArtifactRef(data.queueRef)) ||
      (data.sealedHoldoutRef !== undefined && !validDiskArtifactRef(data.sealedHoldoutRef)) ||
      (data.historicalReplayRef !== undefined && !validDiskArtifactRef(data.historicalReplayRef)) ||
      (data.verificationRef !== undefined && !validDiskArtifactRef(data.verificationRef)) ||
      (data.autopsyRef !== undefined && !validDiskArtifactRef(data.autopsyRef)) ||
      (data.draftPrRef !== undefined && !validDiskArtifactRef(data.draftPrRef)) ||
      (data.finalRescan !== undefined && !record(data.finalRescan))) {
    throw new CheckpointError('CORRUPT_STATE', 'Invalid v1 checkpoint');
  }
  for (const [id, shard] of Object.entries(data.shards)) {
    if (!validShard(id, shard)) throw new CheckpointError('CORRUPT_STATE', `Invalid shard: ${id}`);
  }
  return data as unknown as Checkpoint;
}

async function writeAtomicText(filePath: string, text: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const file = await open(tmp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => undefined); // Preserve the original I/O failure.
    throw error;
  }
}

async function writeOffloadedArtifact(
  checkpointPath: string,
  field: string,
  payload: unknown,
): Promise<DiskArtifactRef> {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
  const bytes = Buffer.byteLength(serialized, 'utf8');
  const artifactPath = join(dirname(checkpointPath), 'artifacts', `${field}-${sha256}.json`);

  let exists = false;
  try {
    await stat(artifactPath);
    exists = true;
  } catch {
    exists = false;
  }
  if (!exists) {
    await writeAtomicText(artifactPath, serialized);
  }
  return { path: artifactPath, sha256, bytes };
}

async function assertArtifactPathConfined(checkpointPath: string, refPath: string): Promise<string> {
  const artifactsDir = resolve(dirname(checkpointPath), 'artifacts');
  const resolvedRef = resolve(refPath);
  if (!resolvedRef.startsWith(`${artifactsDir}${sep}`)) {
    throw new CheckpointError('CORRUPT_STATE', `Artifact path escapes checkpoint artifacts dir: ${refPath}`);
  }
  try {
    const linkInfo = await lstat(resolvedRef);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      throw new CheckpointError('CORRUPT_STATE', `Artifact is not a regular file: ${refPath}`);
    }
    const [realDir, realFile] = await Promise.all([realpath(artifactsDir), realpath(resolvedRef)]);
    if (!realFile.startsWith(`${realDir}${sep}`)) {
      throw new CheckpointError('CORRUPT_STATE', `Artifact realpath escapes artifacts dir: ${refPath}`);
    }
    return realFile;
  } catch (error) {
    if (error instanceof CheckpointError) throw error;
    throw new CheckpointError('CORRUPT_STATE', `Missing or unreadable checkpoint artifact: ${refPath}`, { cause: error });
  }
}

async function readVerifiedArtifact<T>(
  checkpointPath: string,
  ref: DiskArtifactRef,
  field: string,
  validate: (value: unknown) => value is T,
): Promise<T> {
  if (ref.bytes === undefined || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) {
    throw new CheckpointError('CORRUPT_STATE', `Artifact ${field} is missing valid byte length`);
  }
  const safePath = await assertArtifactPathConfined(checkpointPath, ref.path);
  let raw: string;
  try {
    raw = await readFile(safePath, 'utf8');
  } catch (error) {
    throw new CheckpointError('CORRUPT_STATE', `Failed to read artifact ${field}: ${ref.path}`, { cause: error });
  }
  const actualBytes = Buffer.byteLength(raw, 'utf8');
  if (actualBytes !== ref.bytes) {
    throw new CheckpointError('CORRUPT_STATE', `Artifact ${field} byte length mismatch (${actualBytes} !== ${ref.bytes})`);
  }
  const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (actualSha !== ref.sha256.toLowerCase()) {
    throw new CheckpointError('CORRUPT_STATE', `Artifact ${field} SHA-256 mismatch`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new CheckpointError('CORRUPT_STATE', `Artifact ${field} contains invalid JSON`, { cause });
  }
  if (!validate(parsed)) {
    throw new CheckpointError('CORRUPT_STATE', `Artifact ${field} failed schema validation`);
  }
  return parsed;
}

function isClusterArray(value: unknown): value is object[] {
  return Array.isArray(value) && value.every(record);
}

async function hydrateShard(checkpointPath: string, shard: ShardCheckpoint): Promise<ShardCheckpoint> {
  const hydrated: ShardCheckpoint = { ...shard };
  if (hydrated.baselineFingerprintRef !== undefined) {
    hydrated.baselineFingerprint = await readVerifiedArtifact(
      checkpointPath,
      hydrated.baselineFingerprintRef,
      'baselineFingerprint',
      isValidBaselineFingerprint,
    );
    delete hydrated.baselineFingerprintRef;
  }
  if (hydrated.triageHandoffRef !== undefined) {
    hydrated.triageHandoff = await readVerifiedArtifact(
      checkpointPath,
      hydrated.triageHandoffRef,
      'triageHandoff',
      record,
    );
    delete hydrated.triageHandoffRef;
  }
  if (hydrated.clustersRef !== undefined) {
    hydrated.clusters = await readVerifiedArtifact(
      checkpointPath,
      hydrated.clustersRef,
      'clusters',
      isClusterArray,
    );
    delete hydrated.clustersRef;
  }
  return hydrated;
}

async function hydrateCheckpoint(checkpointPath: string, checkpoint: Checkpoint): Promise<Checkpoint> {
  const entries = await Promise.all(
    Object.entries(checkpoint.shards).map(async ([id, shard]) => [id, await hydrateShard(checkpointPath, shard)] as const),
  );
  return {
    ...checkpoint,
    shards: Object.fromEntries(entries),
  };
}

async function compactOversizedCheckpoint(path: string, state: Checkpoint): Promise<Checkpoint> {
  const nextShards: Record<string, ShardCheckpoint> = {};
  for (const [id, shard] of Object.entries(state.shards)) {
    const updated: ShardCheckpoint = { ...shard };
    if (updated.baselineFingerprint !== undefined) {
      updated.baselineFingerprintRef = await writeOffloadedArtifact(
        path,
        'baselineFingerprint',
        updated.baselineFingerprint,
      );
      delete updated.baselineFingerprint;
    }
    if (updated.triageHandoff !== undefined) {
      updated.triageHandoffRef = await writeOffloadedArtifact(
        path,
        'triageHandoff',
        updated.triageHandoff,
      );
      delete updated.triageHandoff;
    }
    if (updated.clusters.length > 0) {
      updated.clustersRef = await writeOffloadedArtifact(path, 'clusters', updated.clusters);
      updated.clusters = [];
    }
    nextShards[id] = updated;
  }
  return { ...state, shards: nextShards };
}

async function persist(path: string, state: Checkpoint): Promise<Checkpoint> {
  const inMemorySnapshot = parseCheckpoint(JSON.stringify(state, null, 2) + '\n');
  let diskState = inMemorySnapshot;
  let diskText = JSON.stringify(diskState, null, 2) + '\n';
  if (Buffer.byteLength(diskText, 'utf8') >= MAX_CHECKPOINT_BYTES) {
    diskState = await compactOversizedCheckpoint(path, diskState);
    diskText = JSON.stringify(diskState, null, 2) + '\n';
  }
  if (Buffer.byteLength(diskText, 'utf8') >= MAX_CHECKPOINT_BYTES) {
    throw new CheckpointError(
      'CORRUPT_STATE',
      `Checkpoint meets or exceeds ${MAX_CHECKPOINT_BYTES} byte UTF-8 limit even after artifact offloading`,
    );
  }
  parseCheckpoint(diskText);
  await writeAtomicText(path, diskText);
  return inMemorySnapshot;
}

// Queue the entire read-modify-write, including across stores sharing a path.
const tails = new Map<string, Promise<void>>();

function serialize<T>(path: string, action: () => Promise<T>): Promise<T> {
  const result = (tails.get(path) ?? Promise.resolve()).then(action);
  const tail = result.then(() => undefined, () => undefined);
  tails.set(path, tail);
  return result.finally(() => {
    if (tails.get(path) === tail) tails.delete(path);
  });
}

export class CheckpointStore {
  readonly path: string;

  constructor(path = '.omega/nightshift-state.json') {
    this.path = resolve(path);
  }

  async load(): Promise<Checkpoint | null> {
    try {
      const parsed = parseCheckpoint(await readFile(this.path, 'utf8'));
      return await hydrateCheckpoint(this.path, parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  // Register newly discovered files without replacing existing progress.
  loadOrInit(ids: readonly string[] = [], options?: { repoPath?: string }): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const previous = await this.load();
      const repoPath = options?.repoPath === undefined ? undefined : resolve(options.repoPath);
      if (repoPath !== undefined && previous?.repoPath !== undefined && previous.repoPath !== repoPath) {
        throw new CheckpointError(
          'REPO_MISMATCH',
          `Checkpoint belongs to ${previous.repoPath}, not ${repoPath}`,
        );
      }
      const now = new Date().toISOString();
      const state: Checkpoint = previous ?? { version: 1, createdAt: now, updatedAt: now, shards: {} };
      const additions = ids.filter(id => !Object.hasOwn(state.shards, id));
      const repoPathChanged = repoPath !== undefined && state.repoPath !== repoPath;
      if (previous && !additions.length && !repoPathChanged) return previous;
      const pending = Object.fromEntries(additions.map(id => [id, {
        id, state: 'PENDING' as const, attempts: 0, clusters: [], createdAt: now, updatedAt: now,
      }]));
      const { finalRescan: existingFinalRescan, ...stateWithoutFinalRescan } = state;
      const nextState: Checkpoint = {
        ...stateWithoutFinalRescan,
        ...(additions.length === 0 && existingFinalRescan !== undefined
          ? { finalRescan: existingFinalRescan }
          : {}),
        ...(repoPath === undefined ? {} : { repoPath }),
        updatedAt: now,
        shards: { ...state.shards, ...pending },
      };
      return persist(this.path, nextState);
    });
  }

  transition(
    id: string,
    to: ShardState,
    update: ShardUpdate = {},
    expected?: TransitionExpectation,
  ): Promise<ShardCheckpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state || !Object.hasOwn(state.shards, id)) {
        throw new CheckpointError('INVALID_TRANSITION', `Unregistered shard: ${id}`);
      }
      const shard = state.shards[id];
      const currentRevision = shard.revision ?? 0;
      if (expected !== undefined) {
        if (expected.revision !== undefined && currentRevision !== expected.revision) {
          throw new CheckpointError(
            'STALE_STATE',
            `Shard ${id} revision mismatch (expected ${expected.revision}, actual ${currentRevision})`,
          );
        }
        if (expected.state !== undefined && shard.state !== expected.state) {
          throw new CheckpointError(
            'STALE_STATE',
            `Shard ${id} state mismatch (expected ${expected.state}, actual ${shard.state})`,
          );
        }
        if (expected.attempts !== undefined && shard.attempts !== expected.attempts) {
          throw new CheckpointError(
            'STALE_STATE',
            `Shard ${id} attempts mismatch (expected ${expected.attempts}, actual ${shard.attempts})`,
          );
        }
      }
      assertTransition(shard.state, to);
      const now = new Date().toISOString();
      const { finalRescan: _invalidatedFinalRescan, ...stateWithoutFinalRescan } = state;
      const nextState: Checkpoint = {
        ...stateWithoutFinalRescan,
        updatedAt: now,
        shards: {
          ...state.shards,
          [id]: {
            ...shard, state: to, updatedAt: now,
            revision: currentRevision + 1,
            clusters: update.clusters ?? shard.clusters,
            attempts: update.attempts ?? shard.attempts,
            lastError: update.lastError ?? shard.lastError,
            commitSha: update.commitSha ?? shard.commitSha,
            statusCounts: update.statusCounts ?? shard.statusCounts,
            baselineFingerprint: update.baselineFingerprint ?? shard.baselineFingerprint,
            triageHandoff: update.triageHandoff ?? shard.triageHandoff,
            surgeonState: update.surgeonState ?? shard.surgeonState,
          },
        },
      };
      return (await persist(this.path, nextState)).shards[id];
    });
  }

  saveFinalRescan(finalRescan: PersistedFinalRescan): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot save finalRescan without an existing checkpoint');
      }
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        finalRescan,
      });
    });
  }

  recordLiveProvenance(liveProvenance: boolean): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot record liveProvenance without an existing checkpoint');
      }
      if (state.liveProvenance === liveProvenance) return state;
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        liveProvenance,
      });
    });
  }

  recordQueueRef(queueRef: DiskArtifactRef): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot record queueRef without an existing checkpoint');
      }
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        queueRef,
      });
    });
  }

  recordSealedHoldoutRef(sealedHoldoutRef: DiskArtifactRef): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot record sealedHoldoutRef without an existing checkpoint');
      }
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        sealedHoldoutRef,
      });
    });
  }

  recordHistoricalReplayRef(historicalReplayRef: DiskArtifactRef): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot record historicalReplayRef without an existing checkpoint');
      }
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        historicalReplayRef,
      });
    });
  }

  recordVerificationRef(verificationRef: DiskArtifactRef): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot record verificationRef without an existing checkpoint');
      }
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        verificationRef,
      });
    });
  }

  recordAutopsyRef(autopsyRef: DiskArtifactRef): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot record autopsyRef without an existing checkpoint');
      }
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        autopsyRef,
      });
    });
  }

  recordDraftPrRef(draftPrRef: DiskArtifactRef): Promise<Checkpoint> {
    return serialize(this.path, async () => {
      const state = await this.load();
      if (!state) {
        throw new CheckpointError('CORRUPT_STATE', 'Cannot record draftPrRef without an existing checkpoint');
      }
      const now = new Date().toISOString();
      return persist(this.path, {
        ...state,
        updatedAt: now,
        draftPrRef,
      });
    });
  }
}
