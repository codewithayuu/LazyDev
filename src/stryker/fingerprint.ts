import { createHash } from 'node:crypto';
import type { StrykerFileResult, StrykerLocation } from './types.js';

export interface BaselineFingerprint {
  sourceSha256: string;
  identities: string[];
}

export type FingerprintComparison =
  | { ok: true }
  | { ok: false; reason: 'SOURCE_MISMATCH' | 'IDENTITY_MISMATCH'; detail: string };

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function isValidPosition(pos: unknown): pos is { line: number; column: number } {
  if (!pos || typeof pos !== 'object') return false;
  const p = pos as Record<string, unknown>;
  return (
    typeof p.line === 'number' && Number.isSafeInteger(p.line) && p.line >= 1 &&
    typeof p.column === 'number' && Number.isSafeInteger(p.column) && p.column >= 1
  );
}

function isValidLocation(loc: unknown): loc is StrykerLocation {
  if (!loc || typeof loc !== 'object') return false;
  const l = loc as Record<string, unknown>;
  return isValidPosition(l.start) && isValidPosition(l.end);
}

export function encodeStableMutantIdentity(
  filePath: string,
  location: StrykerLocation,
  mutatorName: string,
  replacement: string,
): string {
  return JSON.stringify([
    filePath,
    location.start.line,
    location.start.column,
    location.end.line,
    location.end.column,
    mutatorName,
    replacement,
  ]);
}

export function buildBaselineFingerprint(
  filePath: string,
  fileResult: StrykerFileResult,
): BaselineFingerprint | undefined {
  if (typeof fileResult.source !== 'string') {
    return undefined;
  }
  const identities: string[] = [];
  for (const mutant of fileResult.mutants) {
    if (
      typeof mutant.mutatorName !== 'string' ||
      typeof mutant.replacement !== 'string' ||
      !isValidLocation(mutant.location)
    ) {
      return undefined;
    }
    identities.push(
      encodeStableMutantIdentity(filePath, mutant.location, mutant.mutatorName, mutant.replacement),
    );
  }
  identities.sort((a, b) => a.localeCompare(b));
  return {
    sourceSha256: sha256Hex(fileResult.source),
    identities,
  };
}

export function isValidBaselineFingerprint(raw: unknown): raw is BaselineFingerprint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const fp = raw as Record<string, unknown>;
  return (
    typeof fp.sourceSha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(fp.sourceSha256) &&
    Array.isArray(fp.identities) &&
    fp.identities.every((entry) => typeof entry === 'string')
  );
}

export function computeFingerprintDigest(fp: BaselineFingerprint): string {
  const canonical = {
    sourceSha256: fp.sourceSha256,
    identities: [...fp.identities].sort((a, b) => a.localeCompare(b)),
  };
  return sha256Hex(JSON.stringify(canonical));
}

export function compareBaselineFingerprints(
  filePath: string,
  expected: BaselineFingerprint,
  actual: BaselineFingerprint,
): FingerprintComparison {
  if (expected.sourceSha256 !== actual.sourceSha256) {
    return {
      ok: false,
      reason: 'SOURCE_MISMATCH',
      detail: `Final rescan source hash for ${filePath} (${actual.sourceSha256}) does not match baseline (${expected.sourceSha256})`,
    };
  }
  const expectedSorted = [...expected.identities].sort((a, b) => a.localeCompare(b));
  const actualSorted = [...actual.identities].sort((a, b) => a.localeCompare(b));
  if (expectedSorted.length !== actualSorted.length) {
    return {
      ok: false,
      reason: 'IDENTITY_MISMATCH',
      detail: `Final rescan mutant count (${actualSorted.length}) for ${filePath} does not match baseline fingerprint (${expectedSorted.length})`,
    };
  }
  for (let i = 0; i < expectedSorted.length; i += 1) {
    if (expectedSorted[i] !== actualSorted[i]) {
      return {
        ok: false,
        reason: 'IDENTITY_MISMATCH',
        detail: `Mutant identity mismatch in ${filePath}: expected ${expectedSorted[i]}, got ${actualSorted[i]}`,
      };
    }
  }
  return { ok: true };
}
