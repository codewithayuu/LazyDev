import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runScoutPhase } from '../src/crew/scout.js';
import { CheckpointStore } from '../src/state/checkpoint.js';
import { Logger } from '../src/state/logger.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('runScoutPhase', () => {
  it('marks shards with Stryker "No tests were executed" ConfigError as SCANNED with 0 mutants instead of aborting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nightshift-scout-'));
    tempDirs.push(root);
    const repo = join(root, 'repo');
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'typesOnly.ts'), 'export interface Foo { bar: string }\n', 'utf8');

    const store = new CheckpointStore(join(root, '.omega', 'nightshift-state.json'));
    const logger = new Logger({ path: join(root, 'runs', 'night-shift.log') });

    const result = await runScoutPhase({
      repoPath: repo,
      store,
      logger,
      runStrykerFn: async () => {
        throw new Error('Stryker process failed: ConfigError: No tests were executed. Stryker will exit prematurely.');
      },
    });

    expect(result.scanned).toEqual(['src/typesOnly.ts']);
    const loaded = await store.load();
    expect(loaded?.shards['src/typesOnly.ts']?.state).toBe('SCANNED');
    expect(loaded?.shards['src/typesOnly.ts']?.clusters).toEqual([]);
    expect((loaded?.shards['src/typesOnly.ts']?.statusCounts as { total?: number } | undefined)?.total).toBe(0);
  });
});
