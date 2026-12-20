export interface SafeCallOptions {
  timeoutMs?: number;
  label?: string;
  signal?: AbortSignal;
  onError?: (failure: SafeCallFailure) => void;
}

export interface SafeCallSuccess<T> {
  ok: true;
  value: T;
  durationMs: number;
}

export interface SafeCallFailure {
  ok: false;
  error: string;
  timedOut: boolean;
  durationMs: number;
  cause?: unknown;
}

export type SafeCallResult<T> = SafeCallSuccess<T> | SafeCallFailure;

export interface SafeCallFallbackResult<T> {
  value: T;
  usedFallback: boolean;
  error?: string;
  timedOut: boolean;
  durationMs: number;
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

function validateTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, received ${String(timeoutMs)}`);
  }
  return Math.floor(timeoutMs);
}

function linkExternalSignal(
  external: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!external) {
    return () => undefined;
  }
  if (external.aborted) {
    controller.abort(external.reason);
    return () => undefined;
  }
  const onAbort = (): void => {
    controller.abort(external.reason);
  };
  external.addEventListener('abort', onAbort, { once: true });
  return () => {
    external.removeEventListener('abort', onAbort);
  };
}

export async function safeCall<T>(
  fn: (signal: AbortSignal) => Promise<T> | T,
  options: SafeCallOptions = {},
): Promise<SafeCallResult<T>> {
  const startedAt = Date.now();
  const timeoutMs = validateTimeoutMs(options.timeoutMs);
  const label = options.label?.trim() || 'operation';
  const controller = new AbortController();
  const unlink = linkExternalSignal(options.signal, controller);

  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;

  try {
    const work = Promise.resolve().then(() => fn(controller.signal));
    const value = timeoutMs === undefined
      ? await work
      : await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              const timeoutError = new Error(`Operation "${label}" timed out after ${timeoutMs}ms`);
              controller.abort(timeoutError);
              reject(timeoutError);
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);

    return {
      ok: true,
      value,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (error) {
    const failure: SafeCallFailure = {
      ok: false,
      error: formatError(error),
      timedOut,
      durationMs: Math.max(0, Date.now() - startedAt),
      cause: error,
    };
    options.onError?.(failure);
    return failure;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    unlink();
  }
}

export async function safeCallOrFallback<T>(
  fn: (signal: AbortSignal) => Promise<T> | T,
  fallback: T | ((failure: SafeCallFailure) => Promise<T> | T),
  options: SafeCallOptions = {},
): Promise<SafeCallFallbackResult<T>> {
  const result = await safeCall(fn, options);
  if (result.ok) {
    return {
      value: result.value,
      usedFallback: false,
      timedOut: false,
      durationMs: result.durationMs,
    };
  }

  const resolvedFallback = typeof fallback === 'function'
    ? await (fallback as (failure: SafeCallFailure) => Promise<T> | T)(result)
    : fallback;

  return {
    value: resolvedFallback,
    usedFallback: true,
    error: result.error,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
  };
}
