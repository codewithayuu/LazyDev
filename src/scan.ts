import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { CheckpointStore, type Checkpoint } from './state/checkpoint.js';
import { Logger } from './state/logger.js';
import { runStryker } from './stryker/runner.js';
import type { StrykerRunResult } from './stryker/types.js';

const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.cts']);
const indexNames = new Set(['index.ts', 'index.tsx', 'index.mts', 'index.cts']);
const globMetacharacters = /[*?[\]{}!]/;

export interface ScanOptions {
  repoPath: string;
  mutate?: string;
  maxShards?: number;
  store?: CheckpointStore;
  logger?: Logger;
  runStryker?: typeof runStryker;
}

export interface ScanResult {
  checkpoint: Checkpoint;
  targets: string[];
  scanned: string[];
  reused: string[];
}

export async function discoverSourceShards(repoPath: string): Promise<string[]> {
  const repoRoot = await realpath(resolve(repoPath));
  const sourceRoot = await resolveSourceRoot(repoRoot);
  if (!sourceRoot) return [];

  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolutePath = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath);
      } else if (entry.isFile() && isScanSource(entry.name)) {
        const path = relative(repoRoot, absolutePath).split(sep).join('/');
        files.push(path);
      }
    }
  }

  await visit(sourceRoot);
  return files.sort(compareText);
}

export async function validateMutateFile(repoPath: string, mutate: string): Promise<string> {
  if (typeof mutate !== 'string' || mutate.length === 0 || mutate.includes('\0') ||
      mutate.includes('\\') || mutate.startsWith('/') || mutate.split('/').includes('..') ||
      mutate.split('/').includes('.') || /^[A-Za-z]:/.test(mutate) ||
      /:\d+(?:-\d*)?$/.test(mutate) || globMetacharacters.test(mutate)) {
    throw new Error(`Invalid repo-relative source file: ${JSON.stringify(mutate)}`);
  }

  const repoRoot = await realpath(resolve(repoPath));
  const sourceRoot = await resolveSourceRoot(repoRoot);
  if (!sourceRoot) {
    throw new Error(`Source directory src/ not found in repository: ${repoRoot}`);
  }

  const lexicalPath = resolve(repoRoot, mutate);
  if (!isWithin(resolve(repoRoot, 'src'), lexicalPath) || lexicalPath === resolve(repoRoot, 'src')) {
    throw new Error(`Mutation target must be a source file under src/: ${JSON.stringify(mutate)}`);
  }

  const filePath = await realpath(lexicalPath);
  if (!isWithin(sourceRoot, filePath) || filePath === sourceRoot) {
    throw new Error(`Mutation target escapes src/ via symlink or alias: ${JSON.stringify(mutate)}`);
  }
  if (!(await stat(filePath)).isFile()) {
    throw new Error(`Mutation target is not a file: ${JSON.stringify(mutate)}`);
  }
  if (!isScanSource(basename(mutate)) || !isScanSource(basename(filePath))) {
    throw new Error(`Mutation target is excluded from scan scope: ${JSON.stringify(mutate)}`);
  }
  return relative(repoRoot, filePath).split(sep).join('/');
}

export async function runScan(options: ScanOptions): Promise<ScanResult> {
  const repoPath = await validateRepoPath(options.repoPath);
  if (options.maxShards !== undefined &&
      (!Number.isSafeInteger(options.maxShards) || options.maxShards < 1)) {
    throw new Error('maxShards must be a positive integer');
  }

  const discovered = options.mutate === undefined
    ? await discoverSourceShards(repoPath)
    : [await validateMutateFile(repoPath, options.mutate)];
  const targets = options.maxShards === undefined ? discovered : discovered.slice(0, options.maxShards);
  const store = options.store ?? new CheckpointStore();
  const logger = options.logger ?? new Logger();
  const scan = options.runStryker ?? runStryker;
  const checkpoint = await store.loadOrInit(targets, { repoPath });
  const scanned: string[] = [];
  const reused: string[] = [];

  for (const id of targets) {
    const shard = checkpoint.shards[id];
    if (shard.state !== 'PENDING') {
      reused.push(id);
      logger.info(`Reusing saved scan for ${shard.state} shard; no new scan run.`, {
        shard: id,
        component: 'Scout',
        event: 'scan-reuse',
      });
      continue;
    }

    let result: StrykerRunResult;
    try {
      result = await scan({ repoPath, mutate: id });
    } catch (error) {
      logger.error(`Scan failed; shard remains PENDING and can be retried: ${errorMessage(error)}`, {
        shard: id,
        component: 'Scout',
        event: 'scan-error',
      });
      throw error;
    }

    const baselineFingerprint = result.baselineFingerprint ?? result.report?.baselineFingerprints?.[id];
    await store.transition(id, 'SCANNED', {
      clusters: result.clusters,
      statusCounts: result.statusCounts,
      ...(baselineFingerprint === undefined ? {} : { baselineFingerprint }),
    });
    scanned.push(id);
    logger.info('Scan-only Stryker scan completed; shard is SCANNED, not verified.', {
      shard: id,
      component: 'Scout',
      event: 'scan-complete',
    });
  }

  return {
    checkpoint: (await store.load()) ?? checkpoint,
    targets,
    scanned,
    reused,
  };
}

async function resolveSourceRoot(repoRoot: string): Promise<string | null> {
  let sourceRoot: string;
  try {
    sourceRoot = await realpath(resolve(repoRoot, 'src'));
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
  if (!isWithin(repoRoot, sourceRoot) || !(await stat(sourceRoot)).isDirectory()) {
    return null;
  }
  return sourceRoot;
}

function isScanSource(fileName: string): boolean {
  return sourceExtensions.has(extname(fileName)) && !indexNames.has(fileName) &&
    !/\.test\./.test(fileName) && !/\.spec\./.test(fileName) &&
    !/\.test-d\./.test(fileName) && !fileName.endsWith('.d.ts');
}

export async function validateRepoPath(repoPath: string): Promise<string> {
  if (typeof repoPath !== 'string' || repoPath.length === 0 || repoPath.includes('\0')) {
    throw new Error('repoPath must be a non-empty path');
  }
  const resolvedPath = await realpath(resolve(repoPath));
  if (!(await stat(resolvedPath)).isDirectory()) {
    throw new Error(`repoPath is not a directory: ${resolvedPath}`);
  }
  return resolvedPath;
}

function isWithin(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
