const renameMock = vi.hoisted(() => vi.fn());

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  renameMock.mockImplementation(actual.rename);
  return { ...actual, rename: renameMock };
});

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  CheckpointError, CheckpointStore, type CheckpointErrorCode, type ShardState,
} from '../src/state/checkpoint.js';

const id = 'src/a.ts';
let dir: string;
let store: CheckpointStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nightshift-state-'));
  store = new CheckpointStore(join(dir, 'state.json'));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

async function expectFailure(operation: Promise<unknown>, code: CheckpointErrorCode) {
  await expect(operation).rejects.toBeInstanceOf(CheckpointError);
  await expect(operation).rejects.toMatchObject({ code });
}

it('round trips shard progress and timestamps across store instances', async () => {
  const createdAt = '2025-01-01T00:00:00.000Z';
  const updatedAt = '2025-01-01T01:00:00.000Z';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(createdAt));
  const initial = await store.loadOrInit([id, 'src/b.ts']);
  expect(initial.shards[id].state).toBe('PENDING');
  const clusters = [{ lines: [3, 5], mutants: [{ id: '42', status: 'Survived' }] }];
  await store.transition(id, 'SCANNED', { clusters });
  await store.transition(id, 'TRIAGED');
  await store.transition(id, 'PATCHING', { attempts: 2, lastError: 'first attempt failed' });
  vi.setSystemTime(new Date(updatedAt));
  await store.transition(id, 'VERIFIED', { commitSha: 'abc1234' });

  expect(await new CheckpointStore(store.path).load()).toStrictEqual({
    version: 1, createdAt, updatedAt,
    shards: {
      'src/b.ts': initial.shards['src/b.ts'],
      [id]: {
        id, state: 'VERIFIED', createdAt, updatedAt, clusters, attempts: 2,
        revision: 4,
        lastError: 'first attempt failed', commitSha: 'abc1234',
      },
    },
  });
});

it.each([
  ['PENDING', 'TRIAGED'], ['PENDING', 'VERIFIED'], ['SCANNED', 'PATCHING'],
] as const)('rejects %s -> %s', async (from, to) => {
  await store.loadOrInit([id]);
  if (from === 'SCANNED') await store.transition(id, from);
  await expectFailure(store.transition(id, to), 'INVALID_TRANSITION');
});

it('rejects an unregistered shard', async () => {
  await store.loadOrInit([id]);
  await expectFailure(store.transition('unknown.ts', 'SCANNED'), 'INVALID_TRANSITION');
});

it.each(['VERIFIED', 'EQUIVALENT_SKIP', 'DEFERRED_TO_HUMAN'] as const)(
  'protects %s against every subsequent transition', async terminal => {
    await store.loadOrInit([id]);
    await store.transition(id, 'SCANNED');
    if (terminal === 'VERIFIED') {
      await store.transition(id, 'TRIAGED');
      await store.transition(id, 'PATCHING');
    }
    await store.transition(id, terminal);
    const states: ShardState[] = [
      'PENDING', 'SCANNED', 'TRIAGED', 'PATCHING', 'VERIFIED', 'EQUIVALENT_SKIP', 'DEFERRED_TO_HUMAN',
    ];
    for (const state of states) await expectFailure(store.transition(id, state), 'TERMINAL_STATE');
  },
);

it('returns null for a missing checkpoint', async () => {
  expect(await store.load()).toBeNull();
});

it.each([
  ['invalid JSON', 'CORRUPT_STATE'],
  ['negative attempts', 'CORRUPT_STATE'],
  ['future version', 'UNSUPPORTED_VERSION'],
] as const)('does not reset a checkpoint with %s', async (damage, code) => {
  const state = await store.loadOrInit([id]);
  if (damage === 'negative attempts') state.shards[id].attempts = -1;
  const version = damage === 'future version' ? 2 : 1;
  const text = damage === 'invalid JSON' ? '{' : JSON.stringify({ ...state, version });
  await writeFile(store.path, text);
  await expectFailure(store.load(), code);
  await expectFailure(store.loadOrInit(['new.ts']), code);
  expect(await readFile(store.path, 'utf8')).toBe(text);
});

it('ignores a partial temporary write and preserves the last checkpoint byte for byte', async () => {
  const prior = await store.loadOrInit([id]);
  const bytes = await readFile(store.path);
  await writeFile(`${store.path}.interrupted.tmp`, '{"version":1,');
  expect(await new CheckpointStore(store.path).loadOrInit([id])).toStrictEqual(prior);
  expect(await readFile(store.path)).toEqual(bytes);
});

it('preserves the old checkpoint and cleans up when rename fails before the next queued write', async () => {
  await store.loadOrInit([id]);
  const priorBytes = await readFile(store.path);
  renameMock.mockRejectedValueOnce(new Error('simulated rename failure'));

  await expect(store.transition(id, 'SCANNED')).rejects.toThrow('simulated rename failure');
  expect(await readFile(store.path)).toEqual(priorBytes);
  expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);

  const next = await store.transition(id, 'SCANNED');
  expect(next.state).toBe('SCANNED');
  expect((await new CheckpointStore(store.path).load())?.shards[id]).toMatchObject({ state: 'SCANNED' });
  expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
});

it('serializes overlapping updates across stores sharing the same file', async () => {
  const ids = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
  await store.loadOrInit(ids);
  const other = new CheckpointStore(store.path);
  const updates = await Promise.all(ids.map((name, index) =>
    (index % 2 ? other : store).transition(name, 'SCANNED', { clusters: [{ index }] }),
  ));
  const saved = await new CheckpointStore(store.path).load();
  expect(saved?.shards).toStrictEqual(Object.fromEntries(ids.map((name, i) => [name, updates[i]])));
});
