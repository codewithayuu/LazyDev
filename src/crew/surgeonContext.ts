import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  sourceLocationSnippet,
  type MutantCluster,
  type ParsedMutant,
} from '../stryker/types.js';
import { TriageError, assertRepoRelativePath } from './triage.js';

export interface SurgeonContextOptions {
  repoPath: string;
  sourcePath: string;
  testPath: string;
  cluster: MutantCluster;
  contextLines?: number;
  maxExcerptLines?: number;
  maxPromptChars?: number;
}

export interface SurgeonMutantSpec {
  id: string;
  status: ParsedMutant['status'];
  mutatorName: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  original: string;
  replacement: string;
}

export interface SurgeonContext {
  sourcePath: string;
  testPath: string;
  startLine: number;
  endLine: number;
  excerptStartLine: number;
  excerptEndLine: number;
  numberedExcerpt: string;
  mutants: SurgeonMutantSpec[];
  prompt: string;
}

export async function buildSurgeonContext(
  options: SurgeonContextOptions,
): Promise<SurgeonContext> {
  assertRepoRelativePath(options.sourcePath, 'INVALID_SOURCE_PATH');
  assertRepoRelativePath(options.testPath, 'INVALID_SOURCE_PATH');
  if (options.cluster.filePath !== options.sourcePath) {
    throw new TriageError(
      'STALE_SOURCE',
      `Cluster filePath ${options.cluster.filePath} does not match sourcePath ${options.sourcePath}`,
    );
  }
  if (options.cluster.mutants.length === 0) {
    throw new TriageError('INVALID_CLUSTERS', 'Cannot build Surgeon context for an empty cluster');
  }

  const repoRoot = await realpath(resolve(options.repoPath));
  const absSource = await resolveSafeRegularFile(repoRoot, options.sourcePath);
  await resolveSafeRegularFile(repoRoot, options.testPath);

  const sourceText = await readFile(absSource, 'utf8');
  const mutants: SurgeonMutantSpec[] = [];

  for (const mutant of options.cluster.mutants) {
    if (mutant.original === undefined) {
      throw new TriageError(
        'STALE_SOURCE',
        `Mutant ${mutant.id} is missing original snippet for ${options.sourcePath}`,
      );
    }
    const liveOriginal = sourceLocationSnippet(sourceText, mutant.location);
    if (liveOriginal === undefined || liveOriginal !== mutant.original) {
      throw new TriageError(
        'STALE_SOURCE',
        `Source mismatch for mutant ${mutant.id} in ${options.sourcePath} at line ${mutant.location.start.line}`,
      );
    }
    mutants.push({
      id: mutant.id,
      status: mutant.status,
      mutatorName: mutant.mutatorName,
      startLine: mutant.location.start.line,
      startColumn: mutant.location.start.column,
      endLine: mutant.location.end.line,
      endColumn: mutant.location.end.column,
      original: mutant.original,
      replacement: mutant.replacement,
    });
  }

  const contextLines = options.contextLines ?? 15;
  const maxExcerptLines = options.maxExcerptLines ?? 80;
  const lines = sourceText.split(/\r?\n/);

  const rawStart = Math.max(1, options.cluster.startLine - contextLines);
  const rawEnd = Math.min(lines.length, options.cluster.endLine + contextLines);
  const excerptEndLine = Math.min(rawEnd, rawStart + maxExcerptLines - 1);
  const excerptStartLine = rawStart;

  const numberedLines: string[] = [];
  for (let lineNumber = excerptStartLine; lineNumber <= excerptEndLine; lineNumber += 1) {
    numberedLines.push(`${String(lineNumber).padStart(4, ' ')} | ${lines[lineNumber - 1] ?? ''}`);
  }
  const numberedExcerpt = numberedLines.join('\n');

  const prompt = formatSurgeonPrompt({
    sourcePath: options.sourcePath,
    testPath: options.testPath,
    excerptStartLine,
    excerptEndLine,
    numberedExcerpt,
    mutants,
    maxPromptChars: options.maxPromptChars ?? 6000,
  });

  return {
    sourcePath: options.sourcePath,
    testPath: options.testPath,
    startLine: options.cluster.startLine,
    endLine: options.cluster.endLine,
    excerptStartLine,
    excerptEndLine,
    numberedExcerpt,
    mutants,
    prompt,
  };
}

function formatSurgeonPrompt(input: {
  sourcePath: string;
  testPath: string;
  excerptStartLine: number;
  excerptEndLine: number;
  numberedExcerpt: string;
  mutants: SurgeonMutantSpec[];
  maxPromptChars: number;
}): string {
  const mutantBlocks = input.mutants.map((mutant) => [
    `- Mutant ${mutant.id} (${mutant.status}, ${mutant.mutatorName}) at L${mutant.startLine}:C${mutant.startColumn}-L${mutant.endLine}:C${mutant.endColumn}`,
    `  original: ${JSON.stringify(mutant.original)}`,
    `  replacement: ${JSON.stringify(mutant.replacement)}`,
  ].join('\n'));

  const sections = [
    `Kill surviving mutants in ${input.sourcePath} by editing ONLY ${input.testPath}.`,
    '',
    `Source excerpt (${input.sourcePath}:${input.excerptStartLine}-${input.excerptEndLine}):`,
    '```ts',
    input.numberedExcerpt,
    '```',
    '',
    'Surviving / uncovered mutants:',
    ...mutantBlocks,
    '',
    'Rules:',
    `- Edit ONLY ${input.testPath}. Do NOT modify ${input.sourcePath}, config files, or any other file.`,
    '- Only append a new test(...) block at the end of the existing describe(...) block without modifying, removing, or moving existing tests or setup statements.',
    '- Add minimal, idiomatic Vitest test cases targeting the exact mutants above.',
    '- When testing time-dependent logic (Date, setTimeout, setInterval, timers), use vi.useFakeTimers() and restore with vi.useRealTimers() to avoid flaky tests.',
    '- Do NOT weaken existing assertions, use .skip/.only, or add suppression comments (eslint-disable, @ts-expect-error, @ts-ignore, vitest-disable, NOSONAR).',
  ];

  const prompt = sections.join('\n');
  if (prompt.length > input.maxPromptChars) {
    throw new TriageError(
      'INVALID_CLUSTERS',
      `Surgeon prompt exceeded ${input.maxPromptChars} chars (${prompt.length})`,
    );
  }
  return prompt;
}

async function resolveSafeRegularFile(repoRoot: string, relPath: string): Promise<string> {
  const absPath = resolve(repoRoot, relPath);
  if (!isWithin(repoRoot, absPath)) {
    throw new TriageError('INVALID_SOURCE_PATH', `Path escapes repository: ${relPath}`);
  }
  let linkInfo;
  try {
    linkInfo = await lstat(absPath);
  } catch {
    throw new TriageError('STALE_SOURCE', `File not found: ${relPath}`);
  }
  if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
    throw new TriageError('INVALID_SOURCE_PATH', `Path must be a regular non-symlink file: ${relPath}`);
  }
  const canonical = await realpath(absPath);
  if (!isWithin(repoRoot, canonical)) {
    throw new TriageError('INVALID_SOURCE_PATH', `Canonical path escapes repository: ${relPath}`);
  }
  return canonical;
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
