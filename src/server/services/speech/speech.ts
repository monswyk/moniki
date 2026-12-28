import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';
import { defineService, type AnyServiceDefinition } from '../define.js';
import {
  FileTooLargeError,
  SpeechRejectedError,
  SpeechUnavailableError,
  TooManyRequestsError,
  ValidationError,
} from '../errors.js';

/**
 * Voice-to-text backend (card D9, docs/spec/12 "Voice-to-text").
 *
 * A short browser recording travels as multipart to `speech.transcribe`,
 * is checked in memory and forwarded to an OpenAI-compatible
 * `/v1/audio/transcriptions` endpoint (STT_URL, STT_MODEL, STT_API_KEY).
 * The audio never touches disk, storage or the database and is never
 * logged; neither is the transcript. While STT_URL is empty the feature is
 * off: `speech.status` reports it, and any transcription attempt answers
 * `speech_unavailable`.
 */

/** Hard per-recording cap — independent of MAX_UPLOAD_MB (card D9 point 3). */
export const SPEECH_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** The upstream call is cut off after 120 s (card D9 point 3). */
const SPEECH_TIMEOUT_MS = 120_000;
/** Transcriptions one user may have in flight at the same time. */
export const SPEECH_MAX_PARALLEL = 2;
/** How much of the endpoint's own error body reaches the log. */
const UPSTREAM_ERROR_LOG_CHARS = 300;

/** Accepted audio formats: what the browser may declare, what file-type may
 * detect for the same media (webm and mp4 legitimately answer with a video
 * container mime though there is no video track) and the extension the
 * file part is forwarded under. */
const AUDIO_FORMATS = [
  {
    base: 'audio/webm',
    detections: ['webm'],
    forwardExtension: 'webm',
  },
  {
    base: 'audio/ogg',
    detections: ['ogg', 'oga', 'ogx', 'opus', 'spx'],
    forwardExtension: 'ogg',
  },
  {
    base: 'audio/mp4',
    detections: ['mp4', 'm4a', 'm4b'],
    forwardExtension: 'm4a',
  },
  {
    base: 'audio/mpeg',
    detections: ['mp3'],
    forwardExtension: 'mp3',
  },
  {
    base: 'audio/wav',
    detections: ['wav', 'wave'],
    forwardExtension: 'wav',
  },
] as const;

/** The declared MIME type without parameters (`;codecs=opus` is allowed). */
function declaredBaseType(mimeType: string | undefined): string {
  const [head = ''] = (mimeType ?? '').split(';');
  return head.trim().toLowerCase();
}

/**
 * Verifies that the bytes really are the declared audio kind: the base MIME
 * type must be one of the five accepted values and the magic bytes must
 * detect to the same family (file-type may name the container mime
 * differently, which is fine). Returns the extension to forward under.
 */
async function resolveAudioExtension(mimeType: string | undefined, data: Buffer): Promise<string> {
  const base = declaredBaseType(mimeType);
  const format = AUDIO_FORMATS.find((candidate) => candidate.base === base);
  if (format === undefined) {
    throw new ValidationError([{ path: 'audio', message: `Unsupported audio type "${base}"` }]);
  }
  const detected = await fileTypeFromBuffer(data);
  if (detected !== undefined && (format.detections as readonly string[]).includes(detected.ext)) {
    return format.forwardExtension;
  }
  // An ID3-tagged MP3 whose tag alone is too small for file-type still is a
  // valid recording start; accept the magic the container sniffing misses.
  if (base === 'audio/mpeg' && data.subarray(0, 3).toString('latin1') === 'ID3') {
    return format.forwardExtension;
  }
  throw new ValidationError([
    { path: 'audio', message: 'The file content is not the declared audio format' },
  ]);
}

/**
 * Forwards one recording to the transcription endpoint. Exported so the
 * unit tests can drive timeout and error mapping directly; the route goes
 * through the service below.
 */
export async function requestTranscription(options: {
  endpoint: { url: string; model: string; apiKey: string | null };
  logger: { warn(fields: Record<string, unknown>, message?: string): void };
  data: Buffer;
  extension: string;
  language?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const { endpoint, logger } = options;
  const signals = [AbortSignal.timeout(SPEECH_TIMEOUT_MS)];
  if (options.signal !== undefined) {
    signals.push(options.signal);
  }
  const signal = AbortSignal.any(signals);

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(options.data)], { type: 'application/octet-stream' }),
    `audio.${options.extension}`,
  );
  form.append('model', endpoint.model);
  if (options.language !== undefined) {
    form.append('language', options.language);
  }
  form.append('response_format', 'json');

  const headers: Record<string, string> = {};
  if (endpoint.apiKey !== null) {
    headers['authorization'] = 'Bearer ' + endpoint.apiKey;
  }

  let response: Response;
  try {
    response = await fetch(endpoint.url, {
      method: 'POST',
      headers,
      body: form,
      signal,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    logger.warn({ reason: name }, 'speech endpoint request failed');
    throw new SpeechUnavailableError('The speech endpoint could not be reached or timed out');
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, UPSTREAM_ERROR_LOG_CHARS);
    logger.warn({ status: response.status, detail }, 'speech endpoint answered an error');
    if (response.status >= 500) {
      throw new SpeechUnavailableError('The speech endpoint reported a server error');
    }
    throw new SpeechRejectedError('The speech endpoint rejected the request');
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new SpeechUnavailableError('The speech endpoint returned invalid JSON');
  }
  const text = (payload as { text?: unknown }).text;
  if (text === undefined || text === null) {
    return '';
  }
  if (typeof text !== 'string') {
    throw new SpeechUnavailableError('The speech endpoint returned an unexpected response shape');
  }
  return text.trim();
}

/** In-flight transcriptions per user (card D9 point 3: at most 2). Lives for
 * the process lifetime; every handler releases its slot in a finally block. */
const activeTranscriptions = new Map<string, number>();

/** Test seam: drops the parallel-transcription bookkeeping. */
export function resetSpeechConcurrency(): void {
  activeTranscriptions.clear();
}

const speechStatusService = defineService({
  name: 'speech.status',
  description:
    'Report whether voice-to-text is enabled on this instance and the maximum recording length in seconds.',
  input: z.object({}),
  output: z.object({ enabled: z.boolean(), maxSeconds: z.number().int() }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/speech/status' },
  mcp: false,
  mcpReason: 'browser microphone input; agents write text directly',
  handler: (ctx) => ({
    enabled: ctx.runtime.speech.enabled && ctx.runtime.speech.endpoint !== null,
    maxSeconds: ctx.runtime.speech.maxSeconds,
  }),
});

const transcribeInput = z.looseObject({
  pageId: z.string().min(1).max(64),
  language: z
    .string()
    .regex(/^[a-z]{2}$/i, 'language must be a two-letter code')
    .optional(),
  audio: z.object({
    filename: z.string().max(255),
    mimeType: z.string().max(255).optional(),
    data: z.instanceof(Buffer),
  }),
});

const speechTranscribeService = defineService({
  name: 'speech.transcribe',
  description:
    'Transcribe a short audio recording into text through the configured speech endpoint.',
  input: transcribeInput,
  output: z.object({ text: z.string() }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'page', id: input.pageId }),
  },
  http: {
    method: 'POST',
    path: '/api/speech/transcribe',
    multipart: true,
    multipartNamed: true,
    multipartMaxBytes: SPEECH_MAX_AUDIO_BYTES,
  },
  // Only reads (card F4): returns the transcript and changes no Moniki data,
  // so a read token may call it despite the POST.
  readOnly: true,
  mcp: false,
  mcpReason: 'browser microphone input; agents write text directly',
  handler: async (ctx, input) => {
    const speech = ctx.runtime.speech;
    if (!speech.enabled || speech.endpoint === null) {
      throw new SpeechUnavailableError('Voice-to-text is not configured on this instance');
    }
    // Defense in depth: the HTTP layer already caps the stream, an invoker
    // that bypasses it must not smuggle a bigger recording through.
    if (input.audio.data.length > SPEECH_MAX_AUDIO_BYTES) {
      throw new FileTooLargeError('The recording exceeds the transcription size cap');
    }
    const userKey = `${ctx.tenantId}:${ctx.user?.id ?? ctx.sessionId ?? 'anonymous'}`;
    const inFlight = activeTranscriptions.get(userKey) ?? 0;
    if (inFlight >= SPEECH_MAX_PARALLEL) {
      throw new TooManyRequestsError('Two transcriptions are already running for this user');
    }
    activeTranscriptions.set(userKey, inFlight + 1);
    try {
      const extension = await resolveAudioExtension(input.audio.mimeType, input.audio.data);
      const rawLanguage = input.language;
      const language =
        rawLanguage === undefined || rawLanguage.trim() === ''
          ? undefined
          : rawLanguage.trim().toLowerCase();
      const text = await requestTranscription({
        endpoint: speech.endpoint,
        logger: ctx.logger,
        data: input.audio.data,
        extension,
        language,
        signal: ctx.signal,
      });
      return { text };
    } finally {
      const remaining = (activeTranscriptions.get(userKey) ?? 1) - 1;
      if (remaining <= 0) {
        activeTranscriptions.delete(userKey);
      } else {
        activeTranscriptions.set(userKey, remaining);
      }
    }
  },
});

export const speechServices: AnyServiceDefinition[] = [
  speechStatusService,
  speechTranscribeService,
];
