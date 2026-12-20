import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { safeCall } from '../utils/safeCall.js';

export const DEFAULT_SONAR_EU_HOST = 'https://sonarcloud.io';
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGES = 50;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface SonarTargetMetrics {
  file: string;
  cognitiveComplexity: number;
  openIssues: number;
  hotspots: number;
}

export interface SonarMetricsResult {
  projectKey: string;
  hostUrl: string;
  source: 'sonar' | 'cache' | 'empty';
  fromCache: boolean;
  timedOut: boolean;
  error?: string;
  fetchedAt: string;
  byFile: Record<string, SonarTargetMetrics>;
}

export interface FetchSonarMetricsOptions {
  projectKey?: string;
  branch?: string;
  hostUrl?: string;
  token?: string;
  targets?: readonly string[];
  cachePath?: string;
  cacheRoot?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

interface SonarCachePayload {
  version: 1;
  projectKey: string;
  branch: string;
  hostUrl: string;
  fetchedAt: string;
  byFile: Record<string, SonarTargetMetrics>;
}

export function resolveSonarCachePath(
  projectKey: string,
  branch?: string,
  cacheRoot = '.omega/sonar-cache',
): string {
  const safeProject = (projectKey.trim() || 'default').replace(/[^A-Za-z0-9._-]/g, '_');
  const safeBranch = (branch?.trim() || 'default').replace(/[^A-Za-z0-9._-]/g, '_');
  return join(resolve(cacheRoot), `${safeProject}--${safeBranch}.json`);
}

interface PagingInfo {
  pageIndex?: number;
  pageSize?: number;
  total?: number;
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function extractRepoRelativePath(componentKey: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  const raw = componentKey.startsWith(prefix) ? componentKey.slice(prefix.length) : componentKey;
  return normalizePath(posix.normalize(raw));
}

function emptyMetrics(file: string): SonarTargetMetrics {
  return { file, cognitiveComplexity: 0, openIssues: 0, hotspots: 0 };
}

function ensureTargetEntry(map: Map<string, SonarTargetMetrics>, file: string): SonarTargetMetrics {
  const normalized = normalizePath(file);
  let entry = map.get(normalized);
  if (!entry) {
    entry = emptyMetrics(normalized);
    map.set(normalized, entry);
  }
  return entry;
}

function hasMorePages(paging: PagingInfo | undefined, page: number, pageSize: number, itemCount: number): boolean {
  if (page >= MAX_PAGES) {
    return false;
  }
  if (paging?.total !== undefined && paging.total >= 0) {
    return page * pageSize < paging.total;
  }
  return itemCount >= pageSize;
}

async function fetchSonarPage<T>(
  fetchFn: typeof fetch,
  url: URL,
  token: string | undefined,
  signal: AbortSignal,
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  const response = await fetchFn(url.toString(), { method: 'GET', headers, signal });
  if (!response.ok) {
    throw new Error(`Sonar API ${url.pathname} failed with HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

interface ComponentTreeResponse {
  paging?: PagingInfo;
  components?: Array<{
    key?: string;
    path?: string;
    measures?: Array<{ metric?: string; value?: string }>;
  }>;
}

async function collectComplexityMeasures(
  fetchFn: typeof fetch,
  hostUrl: string,
  projectKey: string,
  branch: string | undefined,
  token: string | undefined,
  signal: AbortSignal,
  map: Map<string, SonarTargetMetrics>,
): Promise<void> {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = new URL('/api/measures/component_tree', hostUrl);
    url.searchParams.set('component', projectKey);
    url.searchParams.set('metricKeys', 'cognitive_complexity');
    url.searchParams.set('qualifiers', 'FIL');
    url.searchParams.set('ps', String(DEFAULT_PAGE_SIZE));
    url.searchParams.set('p', String(page));
    if (branch) url.searchParams.set('branch', branch);

    const data = await fetchSonarPage<ComponentTreeResponse>(fetchFn, url, token, signal);
    const components = data.components ?? [];
    for (const comp of components) {
      const relPath = comp.path
        ? normalizePath(comp.path)
        : comp.key
          ? extractRepoRelativePath(comp.key, projectKey)
          : '';
      if (!relPath) continue;
      const measure = comp.measures?.find(m => m.metric === 'cognitive_complexity');
      const parsed = measure?.value !== undefined ? Number(measure.value) : 0;
      const entry = ensureTargetEntry(map, relPath);
      entry.cognitiveComplexity = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    }
    if (!hasMorePages(data.paging, page, DEFAULT_PAGE_SIZE, components.length)) break;
  }
}

interface IssuesSearchResponse {
  paging?: PagingInfo;
  issues?: Array<{ component?: string }>;
}

async function collectOpenIssues(
  fetchFn: typeof fetch,
  hostUrl: string,
  projectKey: string,
  branch: string | undefined,
  token: string | undefined,
  signal: AbortSignal,
  map: Map<string, SonarTargetMetrics>,
): Promise<void> {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = new URL('/api/issues/search', hostUrl);
    url.searchParams.set('componentKeys', projectKey);
    url.searchParams.set('resolved', 'false');
    url.searchParams.set('ps', String(DEFAULT_PAGE_SIZE));
    url.searchParams.set('p', String(page));
    if (branch) url.searchParams.set('branch', branch);

    const data = await fetchSonarPage<IssuesSearchResponse>(fetchFn, url, token, signal);
    const issues = data.issues ?? [];
    for (const issue of issues) {
      if (!issue.component) continue;
      const relPath = extractRepoRelativePath(issue.component, projectKey);
      if (!relPath) continue;
      ensureTargetEntry(map, relPath).openIssues += 1;
    }
    if (!hasMorePages(data.paging, page, DEFAULT_PAGE_SIZE, issues.length)) break;
  }
}

interface HotspotsSearchResponse {
  paging?: PagingInfo;
  hotspots?: Array<{ component?: string }>;
}

async function collectHotspots(
  fetchFn: typeof fetch,
  hostUrl: string,
  projectKey: string,
  branch: string | undefined,
  token: string | undefined,
  signal: AbortSignal,
  map: Map<string, SonarTargetMetrics>,
): Promise<void> {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = new URL('/api/hotspots/search', hostUrl);
    url.searchParams.set('projectKey', projectKey);
    url.searchParams.set('status', 'TO_REVIEW');
    url.searchParams.set('ps', String(DEFAULT_PAGE_SIZE));
    url.searchParams.set('p', String(page));
    if (branch) url.searchParams.set('branch', branch);

    const data = await fetchSonarPage<HotspotsSearchResponse>(fetchFn, url, token, signal);
    const hotspots = data.hotspots ?? [];
    for (const hotspot of hotspots) {
      if (!hotspot.component) continue;
      const relPath = extractRepoRelativePath(hotspot.component, projectKey);
      if (!relPath) continue;
      ensureTargetEntry(map, relPath).hotspots += 1;
    }
    if (!hasMorePages(data.paging, page, DEFAULT_PAGE_SIZE, hotspots.length)) break;
  }
}

function projectToTargets(
  rawByFile: Record<string, SonarTargetMetrics>,
  targets: readonly string[] | undefined,
): Record<string, SonarTargetMetrics> {
  if (!targets || targets.length === 0) {
    return rawByFile;
  }
  const out: Record<string, SonarTargetMetrics> = {};
  for (const target of targets) {
    const normalized = normalizePath(target);
    out[normalized] = rawByFile[normalized] ?? emptyMetrics(normalized);
  }
  return out;
}

async function writeCacheAtomic(cachePath: string, payload: SonarCachePayload): Promise<void> {
  const absPath = resolve(cachePath);
  await mkdir(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const handle = await open(tmpPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, absPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function readCacheSafe(
  cachePath: string,
  projectKey: string,
  branch: string,
): Promise<SonarCachePayload | null> {
  try {
    const raw = await readFile(resolve(cachePath), 'utf8');
    const parsed = JSON.parse(raw) as Partial<SonarCachePayload>;
    if (
      parsed.version !== 1 ||
      parsed.projectKey !== projectKey ||
      (parsed.branch ?? '') !== branch ||
      !parsed.byFile ||
      typeof parsed.byFile !== 'object'
    ) {
      return null;
    }
    return parsed as SonarCachePayload;
  } catch {
    return null;
  }
}

export async function fetchSonarTargetMetrics(
  options: FetchSonarMetricsOptions,
): Promise<SonarMetricsResult> {
  const now = options.now ?? (() => new Date());
  const hostUrl = options.hostUrl?.trim() || DEFAULT_SONAR_EU_HOST;
  const projectKey = options.projectKey?.trim() || '';
  const branchKey = options.branch?.trim() || '';
  const cachePath = options.cachePath ?? resolveSonarCachePath(projectKey, branchKey, options.cacheRoot);
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!projectKey) {
    return {
      projectKey: '',
      hostUrl,
      source: 'empty',
      fromCache: false,
      timedOut: false,
      error: 'Missing Sonar projectKey',
      fetchedAt: now().toISOString(),
      byFile: projectToTargets({}, options.targets),
    };
  }

  const callResult = await safeCall(
    async (signal) => {
      const map = new Map<string, SonarTargetMetrics>();
      await collectComplexityMeasures(fetchFn, hostUrl, projectKey, options.branch, options.token, signal, map);
      await collectOpenIssues(fetchFn, hostUrl, projectKey, options.branch, options.token, signal, map);
      await collectHotspots(fetchFn, hostUrl, projectKey, options.branch, options.token, signal, map);
      return Object.fromEntries(map.entries());
    },
    { timeoutMs, label: `sonar-metrics:${projectKey}` },
  );

  if (callResult.ok) {
    const fetchedAt = now().toISOString();
    const payload: SonarCachePayload = {
      version: 1,
      projectKey,
      branch: branchKey,
      hostUrl,
      fetchedAt,
      byFile: callResult.value,
    };
    await safeCall(() => writeCacheAtomic(cachePath, payload), { label: 'write-sonar-cache' });
    return {
      projectKey,
      hostUrl,
      source: 'sonar',
      fromCache: false,
      timedOut: false,
      fetchedAt,
      byFile: projectToTargets(callResult.value, options.targets),
    };
  }

  const cached = await readCacheSafe(cachePath, projectKey, branchKey);
  if (cached) {
    return {
      projectKey,
      hostUrl,
      source: 'cache',
      fromCache: true,
      timedOut: callResult.timedOut,
      error: callResult.error,
      fetchedAt: cached.fetchedAt,
      byFile: projectToTargets(cached.byFile, options.targets),
    };
  }

  return {
    projectKey,
    hostUrl,
    source: 'empty',
    fromCache: false,
    timedOut: callResult.timedOut,
    error: callResult.error,
    fetchedAt: now().toISOString(),
    byFile: projectToTargets({}, options.targets),
  };
}
