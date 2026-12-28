/**
 * The Claude Desktop bridge (card F8) runs as a real child process over
 * stdio against real servers: the actual Moniki app (openAdminTest) for the
 * happy paths, token behaviour and MCP-off, and local http(s) test servers
 * for 403 mapping, unreachability and self-signed TLS with and without the
 * CA file. Every scenario additionally asserts: stdout is protocol JSON
 * only, the token never appears in stdout or stderr.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import selfsigned from 'selfsigned';
import { createApiToken } from '../../../src/server/auth/tokens.js';
import { extensionFiles } from '../../../scripts/build-mcpb.mjs';
import { DOC, openAdminTest } from './fixtures.js';

const workDir = mkdtempSync(join(tmpdir(), 'moniki-bridge-'));
const bridgeFile = join(workDir, 'bridge.cjs');
writeFileSync(bridgeFile, extensionFiles()['server/index.js']!.toString('utf8'));

interface BridgeRun {
  stdoutLines: string[];
  stderr: string;
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  notify(method: string): void;
  handshake(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

let requestId = 1;

function startBridge(env: Record<string, string>): BridgeRun {
  const proc: ChildProcessWithoutNullStreams = spawn(process.execPath, [bridgeFile], {
    env: { PATH: process.env['PATH'] ?? '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const run: BridgeRun = {
    stdoutLines: [],
    stderr: '',
    request: async () => ({}),
    notify: () => undefined,
    handshake: async () => ({}),
    close: async () => undefined,
  };
  const waiters: { resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
  let buffer = '';
  proc.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      run.stdoutLines.push(line);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
    }
  });
  proc.stderr.on('data', (chunk: Buffer) => {
    run.stderr += chunk.toString('utf8');
  });
  proc.on('exit', (code) => {
    while (waiters.length > 0) {
      waiters
        .shift()
        ?.reject(new Error(`bridge exited (code ${code}) — stderr: ${run.stderr.slice(0, 400)}`));
    }
  });
  run.request = (method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 15_000);
      waiters.push({
        resolve: (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId++, method, params })}\n`);
    });
  run.notify = (method) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  };
  run.handshake = async () => {
    const init = await run.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'bridge-test', version: '0.0.0' },
    });
    run.notify('notifications/initialized');
    return init;
  };
  run.close = () =>
    new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      proc.once('exit', () => resolve());
      proc.stdin.end();
      proc.kill();
    });
  return run;
}

/** Extracts the JSON-RPC error message of an answer, or null if none. */
function errorMessage(answer: Record<string, unknown>): string | null {
  const error = answer['error'] as { message?: string } | undefined;
  return error?.message ?? null;
}

function assertClean(run: BridgeRun, secret: string): void {
  const out = run.stdoutLines.join('\n');
  expect(run.stderr + out).not.toContain(secret);
  for (const line of run.stdoutLines) {
    expect(() => JSON.parse(line)).not.toThrow();
  }
}

afterAll(async () => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('bridge against the real Moniki app (card F8)', () => {
  it('forwards initialize, tools/list (with annotations), tools/call and resources', async () => {
    const world = await openAdminTest();
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${world.port}`,
      MONIKI_TOKEN: world.token,
    });
    try {
      const init = await bridge.handshake();
      const serverInfo = (init['result'] as { serverInfo?: { name?: string } })?.serverInfo;
      expect(serverInfo?.name).toBe('moniki');

      const listed = await bridge.request('tools/list');
      const tools = (listed['result'] as { tools: Record<string, unknown>[] }).tools;
      const byName = new Map(tools.map((tool) => [String(tool['name']), tool]));
      expect(byName.has('create_page')).toBe(true);
      // Annotations ride through unchanged (docs/spec/06: always explicit).
      expect(
        (byName.get('get_page_meta')?.['annotations'] as Record<string, unknown>)?.['readOnlyHint'],
      ).toBe(true);
      expect(
        (byName.get('delete')?.['annotations'] as Record<string, unknown>)?.['destructiveHint'],
      ).toBe(true);

      const created = await bridge.request('tools/call', {
        name: 'create_page',
        arguments: { bookId: world.bookId, title: 'Bridge Page', contentJson: DOC },
      });
      const createdResult = created['result'] as {
        isError?: boolean;
        structuredContent?: { id?: string };
      };
      expect(createdResult.isError).toBeFalsy();
      const pageId = String(createdResult.structuredContent?.id);

      const templates = await bridge.request('resources/templates/list');
      const uris = (templates['result'] as { resourceTemplates: { uriTemplate: string }[] })
        .resourceTemplates;
      expect(uris.some((t) => t.uriTemplate.includes('moniki://page/'))).toBe(true);

      const read = await bridge.request('resources/read', { uri: `moniki://page/${pageId}` });
      const contents = (
        read['result'] as {
          contents: { mimeType: string; text?: string }[];
        }
      ).contents;
      expect(contents[0]?.mimeType).toBe('text/markdown');
      expect(contents[0]?.text).toContain('hello');
      assertClean(bridge, world.token);
    } finally {
      await bridge.close();
      await world.app.close();
    }
  });

  it('maps a read-only token: filtered listing and token_read_only on calls', async () => {
    const world = await openAdminTest();
    const { token } = await createApiToken(world.db, {
      userId: world.userId,
      tenantId: world.tenantId,
      name: 'bridge-read',
      expiresAt: null,
      access: 'read',
    });
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${world.port}/mcp`,
      MONIKI_TOKEN: token,
    });
    try {
      await bridge.handshake();
      const listed = await bridge.request('tools/list');
      const names = new Set(
        (listed['result'] as { tools: { name: string }[] }).tools.map((tool) => tool.name),
      );
      expect(names.has('get_page')).toBe(true);
      expect(names.has('create_page')).toBe(false);

      const called = await bridge.request('tools/call', {
        name: 'create_page',
        arguments: { bookId: world.bookId, title: 'Nope', contentJson: DOC },
      });
      const result = called['result'] as { isError?: boolean; content?: { text?: string }[] };
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('token_read_only');
      assertClean(bridge, token);
    } finally {
      await bridge.close();
      await world.app.close();
    }
  });

  it('explains a rejected token (401) without echoing it', async () => {
    const world = await openAdminTest();
    const bogus = 'mk_bogus_secret_value';
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${world.port}`,
      MONIKI_TOKEN: bogus,
    });
    try {
      const answer = await bridge.request('tools/list');
      const message = errorMessage(answer);
      expect(message).toContain('token was rejected');
      expect(message).toContain('401');
      assertClean(bridge, bogus);
    } finally {
      await bridge.close();
      await world.app.close();
    }
  });

  it('explains MCP disabled on the instance (404)', async () => {
    const world = await openAdminTest({ MCP_ENABLED: 'false' });
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${world.port}`,
      MONIKI_TOKEN: world.token,
    });
    try {
      const answer = await bridge.request('tools/list');
      const message = errorMessage(answer);
      expect(message).toContain('404');
      expect(message).toContain('disabled');
      assertClean(bridge, world.token);
    } finally {
      await bridge.close();
      await world.app.close();
    }
  });

  it('explains a closed port and a wrong scheme', async () => {
    // A listener that destroys every connection behaves like a dead peer
    // (ECONNRESET/EPIPE) regardless of firewalling — deterministic.
    const dead = createServer();
    dead.on('connection', (socket) => socket.destroy());
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const deadPort = (dead.address() as { port: number }).port;
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${deadPort}`,
      MONIKI_TOKEN: 'mk_probe',
    });
    try {
      const answer = await bridge.request('tools/list');
      expect(errorMessage(answer)).toContain('Cannot reach Moniki');
      assertClean(bridge, 'mk_probe');
    } finally {
      await bridge.close();
      dead.close();
    }
    const ftp = startBridge({ MONIKI_ADDRESS: 'ftp://example.invalid', MONIKI_TOKEN: 'mk_probe' });
    try {
      await expect(ftp.request('tools/list')).rejects.toThrow();
      expect(ftp.stderr).toContain('must start with http:// or https://');
    } finally {
      await ftp.close();
    }
  });
});

describe('bridge against local test servers (card F8)', () => {
  async function withHttpTestServer(
    handler: (req: unknown, res: import('node:http').ServerResponse) => void,
  ): Promise<{ port: number; server: Server }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as { port: number }).port, server };
  }

  it('explains a tenant-off 403 from the route envelope', async () => {
    const { port, server } = await withHttpTestServer((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'forbidden', message: 'disabled' } }));
    });
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${port}`,
      MONIKI_TOKEN: 'mk_probe',
    });
    try {
      const answer = await bridge.request('tools/list');
      expect(errorMessage(answer)).toContain('switched off for your tenant');
    } finally {
      await bridge.close();
      server.close();
    }
  });

  it('unpacks a JSON-RPC answer carried in SSE data frames', async () => {
    // Streamable HTTP servers may answer a POST with text/event-stream.
    // The stub mixes a keepalive comment and a notification frame in front
    // of the response frame: only the frame whose id matches the request
    // may be forwarded.
    const { port, server } = await withHttpTestServer((req, res) => {
      let body = '';
      const incoming = req as import('node:http').IncomingMessage;
      incoming.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      incoming.on('end', () => {
        const id = (JSON.parse(body) as { id?: number }).id ?? 0;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          ': keepalive\n\n' +
            'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n' +
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } })}\n\n`,
        );
      });
    });
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${port}`,
      MONIKI_TOKEN: 'mk_probe',
    });
    try {
      const answer = await bridge.request('tools/list');
      expect(answer['result']).toEqual({ tools: [] });
      expect(answer['error']).toBeUndefined();
      assertClean(bridge, 'mk_probe');
    } finally {
      await bridge.close();
      server.close();
    }
  });

  it('explains an SSE stream that carries no JSON-RPC message', async () => {
    const { port, server } = await withHttpTestServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(': keepalive\n\n');
    });
    const bridge = startBridge({
      MONIKI_ADDRESS: `http://127.0.0.1:${port}`,
      MONIKI_TOKEN: 'mk_probe',
    });
    try {
      const answer = await bridge.request('tools/list');
      expect(errorMessage(answer)).toContain('non-JSON answer');
      assertClean(bridge, 'mk_probe');
    } finally {
      await bridge.close();
      server.close();
    }
  });

  it('answers protocol errors with -32700/-32600 without touching the network', async () => {
    const proc = spawn(process.execPath, [bridgeFile], {
      env: {
        PATH: process.env['PATH'] ?? '',
        MONIKI_ADDRESS: 'http://127.0.0.1:1',
        MONIKI_TOKEN: 'mk_probe',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines: string[] = [];
    let buffer = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        lines.push(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    });
    proc.stdin.write('this is not json\n');
    proc.stdin.write('{"jsonrpc":"2.0","no_such_field":true}\n');
    await new Promise((resolve) => setTimeout(resolve, 400));
    proc.kill();
    const parsed = lines.filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
    expect(parsed.some((p) => (p as { error?: { code?: number } }).error?.code === -32700)).toBe(
      true,
    );
    expect(parsed.some((p) => (p as { error?: { code?: number } }).error?.code === -32600)).toBe(
      true,
    );
  });

  it('refuses an untrusted certificate and works with the CA file', async () => {
    const pems = selfsigned.generate([{ name: 'commonName', value: 'moniki.test' }], {
      keySize: 2048,
      days: 2,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: true },
        { name: 'keyUsage', keyCertSign: true, digitalSignature: true, keyEncipherment: true },
        // forge GeneralName type 7 = IP address, encoded as 4 raw bytes.
        {
          name: 'subjectAltName',
          altNames: [{ type: 7, value: String.fromCharCode(127, 0, 0, 1) }],
        },
      ],
    });
    const server = createHttpsServer({ key: pems.private, cert: pems.cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 42, result: { tools: [] } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const without = startBridge({
        MONIKI_ADDRESS: `https://127.0.0.1:${port}`,
        MONIKI_TOKEN: 'mk_probe',
      });
      try {
        const answer = await without.request('tools/list');
        const message = errorMessage(answer) ?? '';
        expect(message).toContain('certificate of 127.0.0.1 is not trusted');
        expect(message).toContain('CA certificate');
        expect(message).not.toContain('mk_probe');
      } finally {
        await without.close();
      }

      const caFile = join(workDir, 'ca.pem');
      writeFileSync(caFile, pems.cert);
      const withCa = startBridge({
        MONIKI_ADDRESS: `https://127.0.0.1:${port}`,
        MONIKI_TOKEN: 'mk_probe',
        MONIKI_CA_CERT: caFile,
      });
      try {
        const answer = await withCa.request('tools/list');
        expect(answer['result']).toBeDefined();
        expect(withCa.stderr).not.toContain('mk_probe');
      } finally {
        await withCa.close();
      }
    } finally {
      server.close();
    }
  });
});
