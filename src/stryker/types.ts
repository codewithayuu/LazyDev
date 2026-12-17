import type { BaselineFingerprint } from './fingerprint.js';

export type StrykerMutantStatus =
  | 'Killed'
  | 'Survived'
  | 'NoCoverage'
  | 'Timeout'
  | 'CompileError'
  | 'Ignored'
  | 'RuntimeError'
  | 'Pending';

export interface StrykerPosition {
  line: number;
  column: number;
}

export interface StrykerLocation {
  start: StrykerPosition;
  end: StrykerPosition;
}

export interface StrykerMutant {
  id: string;
  mutatorName: string;
  replacement: string;
  location: StrykerLocation;
  status: StrykerMutantStatus;
  statusReason?: string | null;
  [key: string]: unknown;
}

export interface StrykerFileResult {
  language?: string;
  source?: string;
  mutants: StrykerMutant[];
  [key: string]: unknown;
}

export interface StrykerReport {
  schemaVersion: string;
  files: Record<string, StrykerFileResult>;
  [key: string]: unknown;
}

export interface ParsedMutant {
  id: string;
  filePath: string;
  mutatorName: string;
  replacement: string;
  original: string | undefined;
  status: StrykerMutantStatus;
  statusReason: string | null | undefined;
  location: StrykerLocation;
}

export interface MutantCluster {
  filePath: string;
  startLine: number;
  endLine: number;
  mutants: ParsedMutant[];
}

export interface StatusCounts {
  total: number;
  actionable: number;
  killed: number;
  survived: number;
  noCoverage: number;
  timeout: number;
  compileError: number;
  ignored: number;
  runtimeError: number;
  pending: number;
  byStatus: Record<StrykerMutantStatus, number>;
}

export interface ParsedMutationReport {
  schemaVersion: string;
  files: Record<string, StrykerFileResult>;
  clusters: MutantCluster[];
  statusCounts: StatusCounts;
  baselineFingerprints?: Record<string, BaselineFingerprint>;
}

export interface StrykerExecOptions {
  cwd: string;
  timeout?: number;
  shell: false;
}

export interface StrykerExecResult {
  stdout: string;
  stderr: string;
  code?: number;
}

export type StrykerExec = (
  command: string,
  args: string[],
  options: StrykerExecOptions,
) => Promise<StrykerExecResult>;

export interface StrykerRunOptions {
  repoPath: string;
  mutate: string;
  lineRange?: { start: number; end: number };
  force?: boolean;
  concurrency?: number;
  timeoutMs?: number;
  reportPath?: string;
  exec?: StrykerExec;
}

export interface StrykerRunResult {
  command: string;
  args: string[];
  reportPath: string;
  report: ParsedMutationReport;
  clusters: MutantCluster[];
  statusCounts: StatusCounts;
  baselineFingerprint?: BaselineFingerprint;
}

export type StrykerErrorCode =
  | 'INVALID_TARGET'
  | 'MISSING_STALE_OUTPUT'
  | 'PROCESS_FAILED'
  | 'MALFORMED_REPORT';

export class StrykerError extends Error {
  readonly code: StrykerErrorCode;

  constructor(code: StrykerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StrykerError';
    this.code = code;
  }
}

export const STRYKER_MUTANT_STATUSES: readonly StrykerMutantStatus[] = [
  'Killed',
  'Survived',
  'NoCoverage',
  'Timeout',
  'CompileError',
  'Ignored',
  'RuntimeError',
  'Pending',
];

export function isActionableStatus(status: StrykerMutantStatus): boolean {
  return status === 'Survived' || status === 'NoCoverage';
}

export function isStrykerMutantStatus(value: unknown): value is StrykerMutantStatus {
  return typeof value === 'string' && STRYKER_MUTANT_STATUSES.includes(value as StrykerMutantStatus);
}

export function toStatusCountKey(status: StrykerMutantStatus): Exclude<keyof StatusCounts, 'total' | 'actionable' | 'byStatus'> {
  switch (status) {
    case 'Killed': return 'killed';
    case 'Survived': return 'survived';
    case 'NoCoverage': return 'noCoverage';
    case 'Timeout': return 'timeout';
    case 'CompileError': return 'compileError';
    case 'Ignored': return 'ignored';
    case 'RuntimeError': return 'runtimeError';
    case 'Pending': return 'pending';
  }
}

export function toMutantStatusCountKey(status: StrykerMutantStatus): StrykerMutantStatus {
  return status;
}

export function toStatusCountKeyRecord(): Record<StrykerMutantStatus, number> {
  return {
    Killed: 0,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    Ignored: 0,
    RuntimeError: 0,
    Pending: 0,
  };
}

export function emptyStatusCounts(): StatusCounts {
  return {
    total: 0,
    actionable: 0,
    killed: 0,
    survived: 0,
    noCoverage: 0,
    timeout: 0,
    compileError: 0,
    ignored: 0,
    runtimeError: 0,
    pending: 0,
    byStatus: toStatusCountKeyRecord(),
  };
}

export function incrementStatusCounts(counts: StatusCounts, status: StrykerMutantStatus): void {
  counts.total += 1;
  counts.byStatus[toMutantStatusCountKey(status)] += 1;
  counts[toStatusCountKey(status)] += 1;
  if (isActionableStatus(status)) counts.actionable += 1;
}

export function asStrykerError(error: unknown, code: StrykerErrorCode, message: string): StrykerError {
  return new StrykerError(code, message, { cause: error });
}

export function isStrykerError(error: unknown, code?: StrykerErrorCode): error is StrykerError {
  return error instanceof StrykerError && (code === undefined || error.code === code);
}

export function normalizeStatusReason(value: unknown): string | null | undefined {
  if (value === undefined || value === null || typeof value === 'string') return value;
  return undefined;
}

export function statusCountsFromStatuses(statuses: readonly StrykerMutantStatus[]): StatusCounts {
  const counts = emptyStatusCounts();
  for (const status of statuses) incrementStatusCounts(counts, status);
  return counts;
}

export function parsedMutantFromStryker(
  filePath: string,
  mutant: StrykerMutant,
  original: string | undefined,
): ParsedMutant {
  return {
    id: mutant.id,
    filePath,
    mutatorName: mutant.mutatorName,
    replacement: mutant.replacement,
    original,
    status: mutant.status,
    statusReason: mutant.statusReason,
    location: mutant.location,
  };
}

export function reportFileFilter(
  files: Record<string, StrykerFileResult>,
  fileFilter?: string,
): Record<string, StrykerFileResult> {
  if (fileFilter === undefined) return files;
  return Object.fromEntries(Object.entries(files).filter(([filePath]) => filePath === fileFilter));
}

export function statusCountsFromFiles(files: Record<string, StrykerFileResult>): StatusCounts {
  const counts = emptyStatusCounts();
  for (const file of Object.values(files)) {
    for (const mutant of file.mutants) incrementStatusCounts(counts, mutant.status);
  }
  return counts;
}

export function clustersFromMutants(mutants: readonly ParsedMutant[]): MutantCluster[] {
  const clusters: MutantCluster[] = [];
  let current: MutantCluster | undefined;

  for (const mutant of mutants) {
    const previous = current?.mutants.at(-1);
    const separated = current === undefined || current.filePath !== mutant.filePath ||
      current.mutants.length >= 4 ||
      mutant.location.start.line - (previous?.location.end.line ?? mutant.location.start.line) > 10;

    if (separated) {
      current = {
        filePath: mutant.filePath,
        startLine: mutant.location.start.line,
        endLine: mutant.location.end.line,
        mutants: [],
      };
      clusters.push(current);
    }

    const cluster = current;
    if (!cluster) continue;
    cluster.mutants.push(mutant);
    cluster.endLine = Math.max(cluster.endLine, mutant.location.end.line);
  }

  return clusters;
}

export function sortParsedMutants(mutants: ParsedMutant[]): ParsedMutant[] {
  return mutants.sort((left, right) =>
    compareText(left.filePath, right.filePath) ||
    left.location.start.line - right.location.start.line ||
    left.location.start.column - right.location.start.column ||
    left.location.end.line - right.location.end.line ||
    left.location.end.column - right.location.end.column ||
    compareText(left.id, right.id));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function lineRangeIsValid(range: { start: number; end: number }): boolean {
  return Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
    range.start >= 1 && range.start <= range.end;
}

export function sourceLocationSnippet(source: string, location: StrykerLocation): string | undefined {
  const boundaries = sourceLineBoundaries(source);
  const start = sourceOffset(boundaries, location.start);
  const end = sourceOffset(boundaries, location.end);
  if (start === undefined || end === undefined || start > end) return undefined;
  return source.slice(start, end);
}

interface SourceLineBoundaries {
  starts: number[];
  ends: number[];
}

function sourceLineBoundaries(source: string): SourceLineBoundaries {
  const starts = [0];
  const ends: number[] = [];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== '\n' && source[index] !== '\r') continue;
    ends.push(index);
    if (source[index] === '\r' && source[index + 1] === '\n') index += 1;
    starts.push(index + 1);
  }
  ends.push(source.length);
  return { starts, ends };
}

function sourceOffset(boundaries: SourceLineBoundaries, position: StrykerPosition): number | undefined {
  const lineIndex = position.line - 1;
  const lineStart = boundaries.starts[lineIndex];
  const lineEnd = boundaries.ends[lineIndex];
  if (lineStart === undefined || lineEnd === undefined || position.column > lineEnd - lineStart + 1) return undefined;
  return lineStart + position.column - 1;
}

export function validateLocation(location: StrykerLocation): boolean {
  const { start, end } = location;
  return Number.isSafeInteger(start.line) && Number.isSafeInteger(start.column) &&
    Number.isSafeInteger(end.line) && Number.isSafeInteger(end.column) &&
    start.line >= 1 && start.column >= 1 && end.line >= 1 && end.column >= 1 &&
    (start.line < end.line || (start.line === end.line && start.column <= end.column));
}

export function ensureValidLineRange(range: { start: number; end: number }): void {
  if (!lineRangeIsValid(range)) {
    throw new StrykerError('INVALID_TARGET', 'Line range must use positive integer lines with start <= end');
  }
}

export function ensureValidSourcePath(filePath: string): void {
  if (!filePath || filePath.includes('\0') || filePath.includes('\\') ||
      filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath) ||
      filePath.split('/').includes('..')) {
    throw new StrykerError('INVALID_TARGET', `Invalid repo-relative source path: ${JSON.stringify(filePath)}`);
  }
}

export function ensureValidRunOptions(options: StrykerRunOptions): void {
  if (!options.repoPath || options.repoPath.includes('\0')) {
    throw new StrykerError('INVALID_TARGET', 'repoPath must be a non-empty valid path');
  }
  if (options.concurrency !== undefined &&
      (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1)) {
    throw new StrykerError('INVALID_TARGET', 'concurrency must be a positive integer');
  }
  if (options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)) {
    throw new StrykerError('INVALID_TARGET', 'timeoutMs must be a positive integer');
  }
}

export function getInlineMutateTarget(mutate: string): {
  filePath: string;
  lineRange?: { start: number; end: number };
} {
  const inline = /^(.*):(\d+)-(\d+)$/.exec(mutate);
  if (inline) {
    const [, filePath, startText, endText] = inline;
    if (!filePath) throw new StrykerError('INVALID_TARGET', 'Mutation target path cannot be empty');
    const lineRange = { start: Number(startText), end: Number(endText) };
    ensureValidLineRange(lineRange);
    return { filePath, lineRange };
  }

  if (/:(?:\d+)(?:-|$)/.test(mutate)) {
    throw new StrykerError('INVALID_TARGET', `Invalid inline line range: ${mutate}`);
  }
  return { filePath: mutate };
}

export function formatMutateArgument(
  filePath: string,
  lineRange?: { start: number; end: number },
): string {
  return lineRange ? `${filePath}:${lineRange.start}-${lineRange.end}` : filePath;
}

export function parseFileFilterFromMutate(mutateArg: string): string {
  return getInlineMutateTarget(mutateArg).filePath;
}

export function getStrykerBinary(repoPath: string): string {
  return resolveStrykerBinaryPath(repoPath);
}

function resolveStrykerBinaryPath(repoPath: string): string {
  return `${repoPath.replace(/[\\/]$/, '')}/node_modules/.bin/stryker`;
}

export function isStrykerProcessTimedOut(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const details = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return details.code === 'ETIMEDOUT' || details.killed === true || details.signal === 'SIGTERM';
}

export function statusCountKey(status: StrykerMutantStatus): Exclude<keyof StatusCounts, 'total' | 'actionable' | 'byStatus'> {
  return toStatusCountKey(status);
}

import { resolve as resolvePath } from 'node:path';

export function resolveStrykerBinary(repoPath: string): string {
  return resolvePath(repoPath, 'node_modules', '.bin', 'stryker');
}

export function parseErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toStrykerPosition(value: unknown): StrykerPosition | undefined {
  if (!isRecord(value) || !Number.isSafeInteger(value.line) || !Number.isSafeInteger(value.column)) return undefined;
  return { line: value.line as number, column: value.column as number };
}

export function toStrykerLocation(value: unknown): StrykerLocation | undefined {
  if (!isRecord(value)) return undefined;
  const start = toStrykerPosition(value.start);
  const end = toStrykerPosition(value.end);
  if (!start || !end) return undefined;
  return { start, end };
}

export function asStrykerMutantStatus(value: unknown): StrykerMutantStatus | undefined {
  return isStrykerMutantStatus(value) ? value : undefined;
}

export function toStrykerMutant(value: unknown): StrykerMutant | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.mutatorName !== 'string' ||
      typeof value.replacement !== 'string' || !isStrykerMutantStatus(value.status)) return undefined;
  const location = toStrykerLocation(value.location);
  if (!location || !validateLocation(location)) return undefined;
  if (value.statusReason !== undefined && value.statusReason !== null && typeof value.statusReason !== 'string') return undefined;
  return {
    ...value,
    id: value.id,
    mutatorName: value.mutatorName,
    replacement: value.replacement,
    location,
    status: value.status,
    statusReason: value.statusReason as string | null | undefined,
  };
}

export function toStrykerFileResult(value: unknown): StrykerFileResult | undefined {
  if (!isRecord(value) || !Array.isArray(value.mutants)) return undefined;
  if (value.source !== undefined && typeof value.source !== 'string') return undefined;
  if (value.language !== undefined && typeof value.language !== 'string') return undefined;
  const mutants = value.mutants.map(toStrykerMutant);
  if (mutants.some(mutant => mutant === undefined)) return undefined;
  const parsedMutants = mutants as StrykerMutant[];
  if (typeof value.source === 'string' && parsedMutants.some(mutant => sourceLocationSnippet(value.source as string, mutant.location) === undefined)) {
    return undefined;
  }
  return { ...value, mutants: parsedMutants };
}

export function toStrykerReport(value: unknown): StrykerReport | undefined {
  if (!isRecord(value) || typeof value.schemaVersion !== 'string' || !isRecord(value.files)) return undefined;
  const files: Record<string, StrykerFileResult> = {};
  for (const [filePath, fileResult] of Object.entries(value.files)) {
    const parsed = toStrykerFileResult(fileResult);
    if (!filePath || !parsed) return undefined;
    files[filePath] = parsed;
  }
  return { ...value, schemaVersion: value.schemaVersion, files };
}
