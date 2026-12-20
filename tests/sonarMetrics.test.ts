import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractRepoRelativePath, fetchSonarTargetMetrics } from '../src/risk/sonarMetrics.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sonar-metrics-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('sonarMetrics', () => {
  it('extracts repo-relative paths from Sonar component keys', () => {
    expect(extractRepoRelativePath('org_proj:src/a.ts', 'org_proj')).toBe('src/a.ts');
    expect(extractRepoRelativePath('src/b.ts', 'org_proj')).toBe('src/b.ts');
  });

  it('paginates component_tree, issues, and hotspots and writes local cache', async () => {
    const dir = await makeTempDir();
    const cachePath = join(dir, 'sonar-cache.json');
    const seenUrls: string[] = [];

    const fetchFn = (async (input: string | URL) => {
      const url = new URL(String(input));
      seenUrls.push(`${url.pathname}?p=${url.searchParams.get('p')}`);
      const page = Number(url.searchParams.get('p') ?? '1');

      if (url.pathname === '/api/measures/component_tree') {
        if (page === 1) {
          return new Response(
            JSON.stringify({
              paging: { pageIndex: 1, pageSize: 500, total: 501 },
              components: [{ key: 'proj:src/a.ts', path: 'src/a.ts', measures: [{ metric: 'cognitive_complexity', value: '14' }] }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            paging: { pageIndex: 2, pageSize: 500, total: 501 },
            components: [{ key: 'proj:src/b.ts', path: 'src/b.ts', measures: [{ metric: 'cognitive_complexity', value: '3' }] }],
          }),
          { status: 200 },
        );
      }

      if (url.pathname === '/api/issues/search') {
        return new Response(
          JSON.stringify({
            paging: { pageIndex: 1, pageSize: 500, total: 2 },
            issues: [{ component: 'proj:src/a.ts' }, { component: 'proj:src/a.ts' }],
          }),
          { status: 200 },
        );
      }

      if (url.pathname === '/api/hotspots/search') {
        return new Response(
          JSON.stringify({
            paging: { pageIndex: 1, pageSize: 500, total: 1 },
            hotspots: [{ component: 'proj:src/b.ts' }],
          }),
          { status: 200 },
        );
      }

      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const result = await fetchSonarTargetMetrics({
      projectKey: 'proj',
      token: 'secret-token',
      targets: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      cachePath,
      fetchFn,
    });

    expect(result.source).toBe('sonar');
    expect(result.fromCache).toBe(false);
    expect(result.byFile['src/a.ts']).toEqual({
      file: 'src/a.ts',
      cognitiveComplexity: 14,
      openIssues: 2,
      hotspots: 0,
    });
    expect(result.byFile['src/b.ts']).toEqual({
      file: 'src/b.ts',
      cognitiveComplexity: 3,
      openIssues: 0,
      hotspots: 1,
    });
    expect(result.byFile['src/c.ts']).toEqual({
      file: 'src/c.ts',
      cognitiveComplexity: 0,
      openIssues: 0,
      hotspots: 0,
    });
    expect(seenUrls).toContain('/api/measures/component_tree?p=1');
    expect(seenUrls).toContain('/api/measures/component_tree?p=2');

    const cachedRaw = JSON.parse(await readFile(cachePath, 'utf8')) as { projectKey: string };
    expect(cachedRaw.projectKey).toBe('proj');

    // Now simulate timeout -> falls back to local cache
    const timeoutFetch = ((_input: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;

    const fallbackResult = await fetchSonarTargetMetrics({
      projectKey: 'proj',
      targets: ['src/a.ts'],
      cachePath,
      timeoutMs: 15,
      fetchFn: timeoutFetch,
    });

    expect(fallbackResult.source).toBe('cache');
    expect(fallbackResult.fromCache).toBe(true);
    expect(fallbackResult.timedOut).toBe(true);
    expect(fallbackResult.byFile['src/a.ts']?.cognitiveComplexity).toBe(14);
  });

  it('returns empty metrics when projectKey is missing or fetch fails without cache', async () => {
    const dir = await makeTempDir();
    const missingKey = await fetchSonarTargetMetrics({ targets: ['src/a.ts'] });
    expect(missingKey.source).toBe('empty');
    expect(missingKey.byFile['src/a.ts']?.cognitiveComplexity).toBe(0);

    const failedFetch = (async () => new Response('Server error', { status: 500 })) as typeof fetch;
    const noCache = await fetchSonarTargetMetrics({
      projectKey: 'proj',
      targets: ['src/a.ts'],
      cachePath: join(dir, 'nonexistent.json'),
      fetchFn: failedFetch,
    });
    expect(noCache.source).toBe('empty');
    expect(noCache.error).toContain('HTTP 500');
  });
});
