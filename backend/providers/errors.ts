/**
 * Provider error classification shared by every adapter. The model router decides whether
 * to retry, fall back or give up purely from `kind`, so vendors stay interchangeable.
 */

export type ProviderErrorKind =
  | 'not_configured'
  | 'auth'
  | 'rate_limit'
  | 'quota_exhausted'
  | 'timeout'
  | 'overloaded'
  | 'server'
  | 'network'
  | 'invalid_request'
  | 'model_not_found'
  | 'refusal'
  | 'invalid_output'
  | 'aborted'
  | 'unknown';

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly provider: string;
  readonly model: string;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(params: {
    kind: ProviderErrorKind;
    provider: string;
    model: string;
    message: string;
    status?: number;
    retryAfterMs?: number;
    cause?: unknown;
  }) {
    super(params.message);
    this.name = 'ProviderError';
    this.kind = params.kind;
    this.provider = params.provider;
    this.model = params.model;
    this.status = params.status;
    this.retryAfterMs = params.retryAfterMs;
    if (params.cause !== undefined) (this as any).cause = params.cause;
  }
}

/** Transient on the same model: worth one more attempt before moving on. */
export function isTransient(kind: ProviderErrorKind): boolean {
  return kind === 'network' || kind === 'server' || kind === 'overloaded';
}

/**
 * How long a model is taken out of rotation after a failure of this kind.
 * 0 = no circuit-breaking (the failure says nothing about the next request).
 */
export function circuitOpenMs(kind: ProviderErrorKind, retryAfterMs?: number): number {
  switch (kind) {
    case 'not_configured':
    case 'auth':
      return 10 * 60 * 1000;
    case 'model_not_found':
      return 60 * 60 * 1000;
    case 'quota_exhausted':
      return retryAfterMs && retryAfterMs > 0 ? Math.min(retryAfterMs, 6 * 60 * 60 * 1000) : 60 * 60 * 1000;
    case 'rate_limit':
      return retryAfterMs && retryAfterMs > 0 ? Math.min(retryAfterMs, 5 * 60 * 1000) : 30 * 1000;
    case 'overloaded':
      return 15 * 1000;
    default:
      return 0;
  }
}

export function classifyHttpStatus(status: number | undefined, message: string): ProviderErrorKind {
  const lower = (message || '').toLowerCase();
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'model_not_found';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) {
    return /quota|billing|exceeded your current|resource_exhausted.*(day|daily)|per day/.test(lower) ? 'quota_exhausted' : 'rate_limit';
  }
  if (status === 529 || status === 503) return 'overloaded';
  if (status === 400 || status === 422 || status === 413) return 'invalid_request';
  if (status !== undefined && status >= 500) return 'server';
  if (/deadline|timed? ?out/.test(lower)) return 'timeout';
  if (/abort/.test(lower)) return 'aborted';
  if (/fetch failed|econnreset|enotfound|econnrefused|socket|network|eai_again/.test(lower)) return 'network';
  if (/api key|unauthori[sz]ed|permission/.test(lower)) return 'auth';
  return 'unknown';
}
