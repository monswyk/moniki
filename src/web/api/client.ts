/**
 * Thin fetch wrapper for the Moniki REST API. Sends cookies (the session is
 * the auth transport) and maps the server error envelope
 * `{ error: { code, message } }` onto an `ApiError` whose message is already
 * translated by the server (docs/spec/03, docs/spec/07).
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
}

interface ErrorEnvelope {
  error?: { code?: string; message?: string; details?: unknown };
}

/** Calls an API path and returns the parsed JSON body as `T`. */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  const text = await response.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      // A proxy or non-API handler answered with non-JSON; treated as an
      // empty body below so the caller always gets an ApiError on !ok.
      data = null;
    }
  }

  if (!response.ok) {
    const envelope = (data ?? {}) as ErrorEnvelope;
    throw new ApiError(
      response.status,
      envelope.error?.code ?? 'http_error',
      envelope.error?.message ?? response.statusText,
      envelope.error?.details,
    );
  }
  return data as T;
}
