/**
 * Deadline helper shared by provider adapters: one AbortSignal that fires on either the
 * per-attempt timeout or the caller's own cancellation, and can tell the two apart.
 */
export interface Deadline {
  signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
}

export function createDeadline(timeoutMs: number, external?: AbortSignal): Deadline {
  const controller = new AbortController();
  let didTimeOut = false;

  const timer = setTimeout(() => {
    didTimeOut = true;
    controller.abort(new Error(`Model call exceeded ${timeoutMs}ms`));
  }, timeoutMs);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();

  const onExternalAbort = () => controller.abort((external as any)?.reason);
  if (external) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeOut,
    dispose: () => {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onExternalAbort);
    }
  };
}
