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

/** Reads any API response: parses the JSON body when present and maps a
 * non-OK status onto `ApiError` with the server-translated message. */
async function parseApiResponse<T>(response: Response): Promise<T> {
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

/** Calls an API path and returns the parsed JSON body as `T`. */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return parseApiResponse<T>(response);
}

/** POSTs a multipart FormData body (file uploads, card 22b) and returns the
 * parsed JSON body as `T`. No content-type header here: the browser sets it
 * together with the multipart boundary. `signal` (card D10) lets the caller
 * abort an in-flight upload, e.g. when the page is left mid-transcription. */
export async function apiUpload<T>(path: string, form: FormData, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    body: form,
    ...(signal === undefined ? {} : { signal }),
  });
  return parseApiResponse<T>(response);
}
