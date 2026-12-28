/**
 * Moniki MCPB bridge: a transparent relay between Claude Desktop (MCP over
 * stdio) and a Moniki instance (MCP over Streamable HTTP at <address>/mcp).
 *
 * The bridge contains no Moniki logic: every JSON-RPC message Claude Desktop
 * sends is forwarded to the instance unchanged and the instance's answer is
 * written back unchanged, so tools, resources and annotations always come
 * from the server. The instance may answer as plain JSON or as
 * text/event-stream (SSE data frames); both are unpacked to the JSON-RPC
 * message inside. stdout carries protocol messages only; diagnostics go to
 * stderr and never contain the token.
 */
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const PROTOCOL_VERSION_HEADER = '2025-06-18';

function log(line: string): void {
  process.stderr.write(`moniki-bridge: ${redact(line)}\n`);
}

/** The token must never surface in a log line or an error message. Only
 * whole-word occurrences are replaced so short tokens do not garble the
 * message text. */
function redact(text: string): string {
  if (token === '') return text;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, String.fromCharCode(92, 36) + '&');
  return text.replace(new RegExp(`(?<![0-9A-Za-z])${escaped}(?![0-9A-Za-z])`, 'g'), '[token]');
}

const rawAddress = (process.env.MONIKI_ADDRESS ?? '').trim();
const token = (process.env.MONIKI_TOKEN ?? '').trim();
const caCertPath = (process.env.MONIKI_CA_CERT ?? '').trim();

function fail(message: string): never {
  log(message);
  process.exit(1);
}

/** Accepts the instance address with or without the /mcp suffix. */
function resolveEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail(
      `MONIKI_ADDRESS is not a valid URL ("${raw}"). ` +
        'Enter the address of your Moniki instance, e.g. https://moniki.example.com.',
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail(`MONIKI_ADDRESS must start with http:// or https:// (got "${url.protocol}").`);
  }
  if (url.username !== '' || url.password !== '') {
    fail(
      'MONIKI_ADDRESS must not contain a user name or password — authentication runs over the API token.',
    );
  }
  if (url.pathname === '' || url.pathname === '/') {
    url.pathname = '/mcp';
  } else if (!url.pathname.endsWith('/mcp')) {
    url.pathname = `${url.pathname.replace(/\/$/, '')}/mcp`;
  }
  return url;
}

if (rawAddress === '') {
  fail(
    'MONIKI_ADDRESS is empty. Enter the address of your Moniki instance in the extension settings.',
  );
}
if (token === '') {
  fail(
    'MONIKI_TOKEN is empty. Create an API token in Moniki under Settings > MCP and API and enter it in the extension settings.',
  );
}

const endpoint = resolveEndpoint(rawAddress);

let ca: Buffer | undefined;
if (caCertPath !== '') {
  try {
    ca = readFileSync(caCertPath);
  } catch (error) {
    fail(
      `Cannot read the CA certificate file "${caCertPath}": ${redact(String((error as Error).message))}. ` +
        'Point the CA certificate setting at the certificate file of your internal certificate authority.',
    );
  }
}

interface UpstreamAnswer {
  status: number;
  contentType: string;
  body: string;
}

/** Collects the payloads of the `data:` frames of a text/event-stream body.
 * Comment lines (":...") and frames without data are ignored; the caller
 * skips payloads that are not JSON (e.g. keepalive pings). */
function sseDataPayloads(body: string): string[] {
  const payloads: string[] = [];
  for (const block of body.split(/\r?\n\r?\n/)) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
    }
    if (dataLines.length > 0) payloads.push(dataLines.join('\n'));
  }
  return payloads;
}

/** POSTs one JSON-RPC message body to the instance over http(s). */
function postToInstance(body: string): Promise<UpstreamAnswer> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, 'utf8');
    const transport = endpoint.protocol === 'https:' ? https : http;
    const request = transport.request(
      endpoint,
      {
        method: 'POST',
        ca,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          'mcp-protocol-version': PROTOCOL_VERSION_HEADER,
          'content-length': String(payload.byteLength),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            contentType: String(response.headers['content-type'] ?? '').toLowerCase(),
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

/** Turns a transport-level failure into one clear, token-free sentence. */
function describeTransportError(error: unknown): string {
  const code = String((error as NodeJS.ErrnoException)?.code ?? '');
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO|UNKNOWN_CA|FAILED_SSL|SSL/.test(code)) {
    return (
      `The TLS certificate of ${endpoint.hostname} is not trusted. If Moniki runs with a certificate from your ` +
      'internal certificate authority, set the CA certificate file in the extension settings to that ' +
      'certificate. Never disable certificate checking.'
    );
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  ) {
    return `Cannot reach Moniki at ${endpoint.origin} (${code}). Check the address in the extension settings and your network connection.`;
  }
  return `Cannot reach Moniki at ${endpoint.origin}: ${redact(String((error as Error)?.message ?? error))}`;
}

/** Turns an HTTP-level rejection from the instance into a clear sentence. */
function describeHttpException(status: number, body: string): string {
  let machineCode = '';
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; message?: string } };
    machineCode = parsed.error?.code ?? '';
  } catch {
    /* non-JSON error body */
  }
  if (status === 401) {
    return 'The token was rejected by Moniki (401). Create a new API token under Settings > MCP and API and enter it in the extension settings.';
  }
  if (status === 403) {
    return machineCode === 'forbidden'
      ? 'Moniki refused the request (403). MCP may be switched off for your tenant, or the request came from a wrong origin.'
      : `Moniki refused the request (403): ${redact(machineCode || 'forbidden')}`;
  }
  if (status === 404) {
    return `No MCP endpoint at ${endpoint.href} (404). MCP is disabled for this instance (MCP_ENABLED=false) or the address is wrong.`;
  }
  if (status === 405) {
    return `The address ${endpoint.href} answered 405 — it must be the instance root or its /mcp path.`;
  }
  return `Moniki answered ${status}: ${redact(machineCode || body.slice(0, 200))}`;
}

let nextErrorId = 100_000_000;

function writeLine(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function errorResponse(id: string | number, message: string): void {
  writeLine({
    jsonrpc: '2.0',
    id,
    error: { code: -32000, message },
  });
}

async function relay(message: Record<string, unknown>): Promise<void> {
  const id = message.id as string | number | undefined;
  const isRequest = id !== undefined;
  let answer: UpstreamAnswer;
  try {
    answer = await postToInstance(JSON.stringify(message));
  } catch (error) {
    const text = describeTransportError(error);
    log(text);
    if (isRequest) errorResponse(id, text);
    return;
  }
  if (answer.status === 202 || answer.body.trim() === '') {
    if (isRequest) {
      errorResponse(
        id,
        `Moniki answered ${answer.status} without a result for method ${String(message.method)}.`,
      );
    }
    return;
  }
  if (answer.status < 200 || answer.status >= 300) {
    const text = describeHttpException(answer.status, answer.body);
    log(text);
    if (isRequest) errorResponse(id, text);
    return;
  }
  let parsed: unknown;
  if (answer.contentType.includes('text/event-stream')) {
    const frames = sseDataPayloads(answer.body)
      .map((payload) => {
        try {
          return JSON.parse(payload) as Record<string, unknown>;
        } catch {
          return undefined; // keepalive comments and non-JSON frames are skipped
        }
      })
      .filter((frame): frame is Record<string, unknown> => frame !== undefined);
    parsed =
      frames.find((frame) => frame['id'] === id) ?? (frames.length === 1 ? frames[0] : undefined);
  } else {
    try {
      parsed = JSON.parse(answer.body);
    } catch {
      parsed = undefined;
    }
  }
  if (parsed === undefined) {
    const text = `Moniki returned a non-JSON answer (HTTP ${answer.status}) — is ${endpoint.href} really a Moniki /mcp endpoint?`;
    log(text);
    if (isRequest) errorResponse(id, text);
    return;
  }
  const validated = JSONRPCMessageSchema.safeParse(parsed);
  if (!validated.success) {
    const text = `Moniki returned an invalid MCP message for method ${String(message.method)}.`;
    log(text);
    if (isRequest) errorResponse(id, text);
    return;
  }
  // Unchanged forward: the instance answer goes to stdout verbatim.
  writeLine(parsed);
}

let queue: Promise<void> = Promise.resolve();

process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (line === '') continue;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      writeLine({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: 'Parse error: the bridge received a line that is not JSON.',
        },
      });
      continue;
    }
    const validated = JSONRPCMessageSchema.safeParse(message);
    if (!validated.success) {
      log(
        `Ignoring a message that is not valid JSON-RPC (method: ${String(message['method'] ?? 'unknown')}).`,
      );
      writeLine({
        jsonrpc: '2.0',
        id:
          typeof message['id'] === 'number' || typeof message['id'] === 'string'
            ? message['id']
            : nextErrorId++,
        error: { code: -32600, message: 'Invalid MCP message received by the bridge.' },
      });
      continue;
    }
    // One message at a time keeps the HTTP forward in protocol order.
    queue = queue
      .then(() => relay(message))
      .catch((error: unknown) => {
        log(`Relay failed: ${redact(String((error as Error)?.message ?? error))}`);
      });
  }
});

process.stdin.on('end', () => process.exit(0));

log(`Relaying stdio to ${endpoint.origin}${endpoint.pathname}.`);
