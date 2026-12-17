import { buildBaselineFingerprint, type BaselineFingerprint } from './fingerprint.js';
import {
  StrykerError,
  clustersFromMutants,
  emptyStatusCounts,
  incrementStatusCounts,
  isActionableStatus,
  parsedMutantFromStryker,
  reportFileFilter,
  sortParsedMutants,
  sourceLocationSnippet,
  toStrykerReport,
  type ParsedMutationReport,
  type ParsedMutant,
  type StrykerFileResult,
  type StrykerMutant,
  type StrykerReport,
} from './types.js';

export function parseMutationReport(raw: unknown, fileFilter?: string): ParsedMutationReport {
  const report = parseReport(raw);
  const files = reportFileFilter(report.files, fileFilter);
  const statusCounts = emptyStatusCounts();
  const actionable: ParsedMutant[] = [];
  const baselineFingerprints: Record<string, BaselineFingerprint> = {};

  for (const [filePath, fileResult] of Object.entries(files)) {
    const fingerprint = buildBaselineFingerprint(filePath, fileResult);
    if (fingerprint) {
      baselineFingerprints[filePath] = fingerprint;
    }
    for (const mutant of fileResult.mutants) {
      incrementStatusCounts(statusCounts, mutant.status);
      if (!isActionableStatus(mutant.status)) continue;
      actionable.push(toParsedMutant(filePath, fileResult, mutant));
    }
  }

  sortParsedMutants(actionable);
  const clusters = clustersFromMutants(actionable);
  return { schemaVersion: report.schemaVersion, files, clusters, statusCounts, baselineFingerprints };
}

function parseReport(raw: unknown): StrykerReport {
  let data = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw) as unknown;
    } catch (cause) {
      throw new StrykerError('MALFORMED_REPORT', 'Invalid Stryker mutation report JSON', { cause });
    }
  }

  const report = toStrykerReport(data);
  if (!report) {
    throw new StrykerError('MALFORMED_REPORT', 'Invalid Stryker mutation report schema');
  }
  return report;
}

function toParsedMutant(
  filePath: string,
  fileResult: StrykerFileResult,
  mutant: StrykerMutant,
): ParsedMutant {
  const original = fileResult.source === undefined
    ? undefined
    : sourceLocationSnippet(fileResult.source, mutant.location);
  if (fileResult.source !== undefined && original === undefined) {
    throw new StrykerError(
      'MALFORMED_REPORT',
      `Mutant ${mutant.id} has a location outside the source for ${filePath}`,
    );
  }

  return parsedMutantFromStryker(filePath, mutant, original);
}
