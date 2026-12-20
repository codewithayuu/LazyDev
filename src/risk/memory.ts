import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  FileMemoryStore,
  type JsonObject,
  type MemoryRecord,
  type MemoryStore,
} from '@future-agi/omega-memory';
import { safeCall } from '../utils/safeCall.js';

const DEFAULT_MEMORY_PATH = '.omega/lazydev-memory.json';
const DEFAULT_MEMORY_TIMEOUT_MS = 5_000;

export interface PatchFingerprintInput {
  mutatorName: string;
  file: string;
  line: number;
  col: number;
  replacement: string;
}

export interface RejectedPatchRecord extends PatchFingerprintInput {
  fingerprint: string;
  reason: string;
  recordedAt: string;
}

export interface CheatViolationRecord {
  id: string;
  file: string;
  rule: string;
  detail: string;
  reason: string;
  valid_from: string;
  invalidated_at: string | null;
  patchHash?: string;
  fingerprint?: string;
  recordedAt: string;
}

export interface SpecQuestionRecord {
  id: string;
  file: string;
  question: string;
  resolved: boolean;
  recordedAt: string;
}

export interface TargetDeadEndRecall {
  file: string;
  rejectedFingerprints: string[];
  rejectedPatches: RejectedPatchRecord[];
  cheatViolations: CheatViolationRecord[];
  unresolvedSpecQuestions: SpecQuestionRecord[];
  shouldSkipTarget: boolean;
  skipReason?: string;
}

export interface RiskMemoryOptions {
  memoryPath?: string;
  workspaceId?: string;
  store?: MemoryStore;
  timeoutMs?: number;
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function computePatchFingerprint(input: PatchFingerprintInput): string {
  const file = normalizePath(input.file);
  const raw = `${input.mutatorName}${file}${input.line}${input.col}${input.replacement}`;
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function metadataString(meta: JsonObject | undefined, key: string): string | undefined {
  const val = meta?.[key];
  return typeof val === 'string' ? val : undefined;
}

function metadataNumber(meta: JsonObject | undefined, key: string): number | undefined {
  const val = meta?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function parseRejectedPatch(record: MemoryRecord): RejectedPatchRecord | null {
  const meta = record.metadata;
  if (metadataString(meta, 'type') !== 'rejected_patch') return null;
  const fingerprint = metadataString(meta, 'fingerprint');
  const mutatorName = metadataString(meta, 'mutatorName');
  const file = metadataString(meta, 'file');
  const line = metadataNumber(meta, 'line');
  const col = metadataNumber(meta, 'col');
  const replacement = metadataString(meta, 'replacement');
  const reason = metadataString(meta, 'reason') ?? record.content;
  if (!fingerprint || !mutatorName || !file || line === undefined || col === undefined || replacement === undefined) {
    return null;
  }
  return {
    fingerprint,
    mutatorName,
    file: normalizePath(file),
    line,
    col,
    replacement,
    reason,
    recordedAt: record.createdAt,
  };
}

function parseCheatViolation(record: MemoryRecord): CheatViolationRecord | null {
  const meta = record.metadata;
  if (metadataString(meta, 'type') !== 'cheat_violation') return null;
  const invalidatedAt = meta?.invalidated_at;
  if (typeof invalidatedAt === 'string' && invalidatedAt.length > 0) {
    return null;
  }
  const file = metadataString(meta, 'file');
  const rule = metadataString(meta, 'rule');
  const detail = metadataString(meta, 'detail') ?? record.content;
  if (!file || !rule) return null;
  const reason = metadataString(meta, 'reason') ?? detail;
  const validFrom = metadataString(meta, 'valid_from') ?? record.createdAt;
  const patchHash = metadataString(meta, 'patchHash');
  const fingerprint = metadataString(meta, 'fingerprint');
  return {
    id: metadataString(meta, 'id') ?? record.id,
    file: normalizePath(file),
    rule,
    detail,
    reason,
    valid_from: validFrom,
    invalidated_at: null,
    ...(patchHash === undefined ? {} : { patchHash }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    recordedAt: record.createdAt,
  };
}

function parseSpecQuestion(record: MemoryRecord): SpecQuestionRecord | null {
  const meta = record.metadata;
  if (metadataString(meta, 'type') !== 'spec_question') return null;
  const file = metadataString(meta, 'file');
  const question = metadataString(meta, 'question') ?? record.content;
  const resolved = meta?.resolved === true;
  if (!file || !question) return null;
  return {
    id: record.id,
    file: normalizePath(file),
    question,
    resolved,
    recordedAt: record.createdAt,
  };
}

export class RiskMemoryClient {
  private readonly store: MemoryStore;
  private readonly workspaceId: string;
  private readonly timeoutMs: number;
  private readonly memoryPath: string;

  constructor(options: RiskMemoryOptions = {}) {
    this.memoryPath = resolve(options.memoryPath ?? DEFAULT_MEMORY_PATH);
    this.workspaceId = options.workspaceId?.trim() || 'default-workspace';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MEMORY_TIMEOUT_MS;
    this.store = options.store ?? new FileMemoryStore(this.memoryPath, { readLog: false });
  }

  private async ensureParentDir(): Promise<void> {
    await mkdir(dirname(this.memoryPath), { recursive: true });
  }

  async recordRejectedPatch(
    input: PatchFingerprintInput & { reason: string },
  ): Promise<RejectedPatchRecord> {
    const file = normalizePath(input.file);
    const fingerprint = computePatchFingerprint({ ...input, file });
    await this.ensureParentDir();
    const saved = await this.store.put(
      {
        kind: 'episodic',
        scope: 'workspace',
        workspaceId: this.workspaceId,
        content: `Rejected patch ${input.mutatorName} at ${file}:${input.line}:${input.col} — ${input.reason}`,
        tags: ['rejected-patch', file, `fp:${fingerprint}`],
        importance: 0.85,
        metadata: {
          type: 'rejected_patch',
          fingerprint,
          mutatorName: input.mutatorName,
          file,
          line: input.line,
          col: input.col,
          replacement: input.replacement,
          reason: input.reason,
        },
      },
      { deduplicate: true },
    );
    return {
      fingerprint,
      mutatorName: input.mutatorName,
      file,
      line: input.line,
      col: input.col,
      replacement: input.replacement,
      reason: input.reason,
      recordedAt: saved.createdAt,
    };
  }

  async recordCheatViolation(input: {
    file: string;
    rule: string;
    detail: string;
    reason?: string;
    validFrom?: string;
    invalidatedAt?: string | null;
    patchHash?: string;
    fingerprint?: string;
  }): Promise<CheatViolationRecord> {
    const file = normalizePath(input.file);
    const validFrom = input.validFrom ?? new Date().toISOString();
    const invalidatedAt = input.invalidatedAt ?? null;
    const reason = input.reason ?? input.detail;
    await this.ensureParentDir();
    const saved = await this.store.put(
      {
        kind: 'procedural',
        scope: 'workspace',
        workspaceId: this.workspaceId,
        content: `Cheat violation (${input.rule}) in ${file}: ${input.detail}`,
        tags: ['cheat-violation', file],
        importance: 0.95,
        metadata: {
          type: 'cheat_violation',
          file,
          rule: input.rule,
          detail: input.detail,
          reason,
          valid_from: validFrom,
          invalidated_at: invalidatedAt,
          ...(input.patchHash === undefined ? {} : { patchHash: input.patchHash }),
          ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
        },
      },
      { deduplicate: true },
    );
    return {
      id: saved.id,
      file,
      rule: input.rule,
      detail: input.detail,
      reason,
      valid_from: validFrom,
      invalidated_at: invalidatedAt,
      ...(input.patchHash === undefined ? {} : { patchHash: input.patchHash }),
      ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
      recordedAt: saved.createdAt,
    };
  }

  async recordSpecQuestion(input: {
    file: string;
    question: string;
    resolved?: boolean;
  }): Promise<SpecQuestionRecord> {
    const file = normalizePath(input.file);
    const resolved = input.resolved === true;
    await this.ensureParentDir();
    const saved = await this.store.put({
      kind: 'working',
      scope: 'workspace',
      workspaceId: this.workspaceId,
      content: `Spec Question for ${file}: ${input.question}`,
      tags: ['spec-question', file, resolved ? 'resolved' : 'unresolved'],
      importance: 0.9,
      metadata: {
        type: 'spec_question',
        file,
        question: input.question,
        resolved,
      },
    });
    return {
      id: saved.id,
      file,
      question: input.question,
      resolved,
      recordedAt: saved.createdAt,
    };
  }

  async resolveSpecQuestion(input: {
    questionId: string;
    file: string;
    decision: string;
    question?: string;
  }): Promise<{ updatedRecords: number; purgedTombstones: number }> {
    const file = normalizePath(input.file);
    const resolvedAt = new Date().toISOString();
    await this.ensureParentDir();

    const searchRes = await safeCall(
      () => this.store.search({
        text: file,
        scopes: ['workspace'],
        workspaceId: this.workspaceId,
        tags: ['spec-question'],
        limit: 200,
      }),
      { timeoutMs: this.timeoutMs, label: `omega-memory-resolve:${input.questionId}` },
    );

    let updatedRecords = 0;
    if (searchRes.ok) {
      for (const hit of searchRes.value) {
        const rec = hit.record;
        const recFile = metadataString(rec.metadata, 'file');
        const recQId = metadataString(rec.metadata, 'questionId');
        const matches = rec.id === input.questionId
          || recQId === input.questionId
          || (recFile !== undefined && normalizePath(recFile) === file
            && (!input.question || metadataString(rec.metadata, 'question') === input.question));
        if (!matches) continue;

        const nextTags = [...rec.tags.filter((t) => t !== 'unresolved'), 'resolved'];
        const storeWithUpdate = this.store as MemoryStore & {
          update?: (id: string, patch: { tags?: string[]; metadata?: JsonObject }) => Promise<unknown>;
        };
        if (typeof storeWithUpdate.update === 'function') {
          await storeWithUpdate.update(rec.id, {
            tags: nextTags,
            metadata: {
              ...(rec.metadata ?? {}),
              questionId: recQId ?? input.questionId,
              resolved: true,
              decision: input.decision,
              resolvedAt,
            },
          });
        }
        updatedRecords += 1;
      }
    }

    if (updatedRecords === 0) {
      await this.store.put({
        kind: 'working',
        scope: 'workspace',
        workspaceId: this.workspaceId,
        content: `Resolved Spec Question ${input.questionId} for ${file}: ${input.decision}`,
        tags: ['spec-question', file, 'resolved'],
        importance: 0.9,
        metadata: {
          type: 'spec_question',
          questionId: input.questionId,
          file,
          question: input.question ?? input.questionId,
          resolved: true,
          decision: input.decision,
          resolvedAt,
        },
      });
      updatedRecords = 1;
    }

    let purgedTombstones = 0;
    const storeWithTombstones = this.store as MemoryStore & {
      listTombstones?: () => Promise<Array<{ id: string }>>;
      purgeTombstones?: (ids?: string[]) => Promise<number>;
    };
    if (typeof storeWithTombstones.listTombstones === 'function' && typeof storeWithTombstones.purgeTombstones === 'function') {
      const tombstones = await storeWithTombstones.listTombstones();
      if (tombstones.length > 0) {
        purgedTombstones = await storeWithTombstones.purgeTombstones(tombstones.map((t) => t.id));
      }
    }

    return { updatedRecords, purgedTombstones };
  }

  async recallDeadEndsForTarget(file: string): Promise<TargetDeadEndRecall> {
    const normalized = normalizePath(file);
    const searchRes = await safeCall(
      () => this.store.search({
        text: normalized,
        scopes: ['workspace'],
        workspaceId: this.workspaceId,
        tags: [normalized],
        limit: 200,
      }),
      { timeoutMs: this.timeoutMs, label: `omega-memory-recall:${normalized}` },
    );

    const rejectedPatches: RejectedPatchRecord[] = [];
    const cheatViolations: CheatViolationRecord[] = [];
    const unresolvedSpecQuestions: SpecQuestionRecord[] = [];
    const seenFingerprints = new Set<string>();

    if (searchRes.ok) {
      for (const hit of searchRes.value) {
        const rec = hit.record;
        const rejected = parseRejectedPatch(rec);
        if (rejected && rejected.file === normalized && !seenFingerprints.has(rejected.fingerprint)) {
          seenFingerprints.add(rejected.fingerprint);
          rejectedPatches.push(rejected);
          continue;
        }
        const cheat = parseCheatViolation(rec);
        if (cheat && cheat.file === normalized) {
          cheatViolations.push(cheat);
          continue;
        }
        const spec = parseSpecQuestion(rec);
        if (spec && spec.file === normalized && !spec.resolved) {
          unresolvedSpecQuestions.push(spec);
        }
      }
    }

    const skipReason = unresolvedSpecQuestions.length > 0
      ? `Unresolved Spec Question: ${unresolvedSpecQuestions[0]?.question}`
      : cheatViolations.length > 0
        ? `Prior cheat violation (${cheatViolations[0]?.rule}): ${cheatViolations[0]?.detail}`
        : undefined;

    return {
      file: normalized,
      rejectedFingerprints: [...seenFingerprints].sort((a, b) => a.localeCompare(b)),
      rejectedPatches,
      cheatViolations,
      unresolvedSpecQuestions,
      shouldSkipTarget: skipReason !== undefined,
      ...(skipReason === undefined ? {} : { skipReason }),
    };
  }

  async recallDeadEnds(files: readonly string[]): Promise<Record<string, TargetDeadEndRecall>> {
    const entries = await Promise.all(
      files.map(async (file) => {
        const recall = await this.recallDeadEndsForTarget(file);
        return [recall.file, recall] as const;
      }),
    );
    return Object.fromEntries(entries);
  }
}
