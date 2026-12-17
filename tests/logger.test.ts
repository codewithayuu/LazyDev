import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Logger } from '../src/state/logger.js';

let dir: string;
let logger: Logger;
const date = new Date(2025, 0, 15, 3, 4, 5, 678);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nightshift-log-'));
  logger = new Logger({ path: join(dir, 'runs', 'night-shift.log'), now: () => date });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function entries() {
  const text = readFileSync(logger.path, 'utf8');
  expect(text.endsWith('\n')).toBe(true);
  return text.slice(0, -1).split('\n').map(line => JSON.parse(line));
}

it('creates parent directories and appends ordered JSON lines with local and ISO times', () => {
  const context = { shard: 'a.ts', component: 'Scout', event: 'scan' };
  logger.info('starting', context);
  logger.warn('retry');
  logger.error('scan failed');
  logger.debug('details\ncontinued');

  const time = { timestamp: date.toISOString(), local: '03:04:05' };
  expect(entries()).toStrictEqual([
    { ...time, level: 'INFO', ...context, message: 'starting' },
    { ...time, level: 'WARN', message: 'retry' },
    { ...time, level: 'ERROR', message: 'scan failed' },
    { ...time, level: 'DEBUG', message: 'details\ncontinued' },
  ]);
});

it('redacts assignments, standalone tokens and Bearer credentials', () => {
  logger.warn('token=abc123 api_key="private value" Bearer abc.def ghp_fake123 sk-fake456');
  expect(entries()[0].message).toBe(
    'token=[REDACTED] api_key=[REDACTED] [REDACTED] [REDACTED] [REDACTED]',
  );
});

it('redacts sensitive environment values of at least four characters in messages and context', () => {
  vi.stubEnv('TEST_PASSWORD', 'opaque-value');
  vi.stubEnv('TEST_SECRET', 'xyzw');
  vi.stubEnv('TEST_KEY', '123');
  vi.stubEnv('TEST_TOKEN', '1');
  logger.info('1 of 123: opaque-value xyzw opaque-value', { event: 'seen:opaque-value' });
  expect(entries()[0]).toMatchObject({
    message: '1 of 123: [REDACTED] [REDACTED] [REDACTED]', event: 'seen:[REDACTED]',
  });
});
