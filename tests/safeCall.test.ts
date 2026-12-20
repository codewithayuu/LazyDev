import { describe, expect, it, vi } from 'vitest';
import { safeCall, safeCallOrFallback } from '../src/utils/safeCall.js';

describe('safeCall', () => {
  it('returns success value for sync and async functions', async () => {
    const syncRes = await safeCall(() => 42, { label: 'sync' });
    expect(syncRes.ok).toBe(true);
    if (syncRes.ok) expect(syncRes.value).toBe(42);

    const asyncRes = await safeCall(async () => 'hello', { label: 'async', timeoutMs: 500 });
    expect(asyncRes.ok).toBe(true);
    if (asyncRes.ok) expect(asyncRes.value).toBe('hello');
  });

  it('captures thrown errors and invokes onError', async () => {
    const onError = vi.fn();
    const res = await safeCall(() => {
      throw new Error('boom');
    }, { onError });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.timedOut).toBe(false);
      expect(res.error).toBe('boom');
    }
    expect(onError).toHaveBeenCalledTimes(1);

    const nonError = await safeCall(() => Promise.reject('string-err'));
    expect(nonError.ok).toBe(false);
    if (!nonError.ok) {
      expect(nonError.error).toBe('string-err');
    }
  });

  it('aborts and marks timedOut when timeoutMs elapses', async () => {
    let signalAborted = false;
    const res = await safeCall(
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            signalAborted = true;
          });
          setTimeout(() => resolve('late'), 200);
        }),
      { timeoutMs: 15, label: 'slow-op' },
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.timedOut).toBe(true);
      expect(res.error).toContain('slow-op');
      expect(res.error).toContain('15ms');
    }
    expect(signalAborted).toBe(true);
  });

  it('propagates external AbortSignal and validates timeoutMs', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    const abortedRes = await safeCall(
      (signal) => {
        expect(signal.aborted).toBe(true);
        throw new Error('aborted');
      },
      { signal: controller.signal },
    );
    expect(abortedRes.ok).toBe(false);

    await expect(safeCall(() => 1, { timeoutMs: 0 })).rejects.toThrow(RangeError);
    await expect(safeCall(() => 1, { timeoutMs: -5 })).rejects.toThrow(RangeError);
  });

  it('supports safeCallOrFallback with value and callback fallback', async () => {
    const okRes = await safeCallOrFallback(async () => 'primary', 'fallback');
    expect(okRes).toMatchObject({ value: 'primary', usedFallback: false, timedOut: false });

    const fbVal = await safeCallOrFallback(
      async () => {
        throw new Error('fail');
      },
      'fallback-val',
    );
    expect(fbVal).toMatchObject({ value: 'fallback-val', usedFallback: true, error: 'fail' });

    const fbFn = await safeCallOrFallback(
      async () => {
        throw new Error('fail-2');
      },
      (failure) => `recovered:${failure.error}`,
    );
    expect(fbFn).toMatchObject({ value: 'recovered:fail-2', usedFallback: true });
  });
});
