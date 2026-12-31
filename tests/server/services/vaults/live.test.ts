/**
 * Card V9 — the live vault channel. Covers the stream contract over HTTP
 * (hello frame, per-event rights check, replay through `?since`) and the
 * tenant bus semantics the stream is built on (gap on a too-old resume
 * position, failing access checks dropping exactly one event).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';

import { hashOf, openTest, seedGrant, signIn, seedWorld, type TestApp } from './helpers.js';
import {
  publishVaultLive,
  subscribeVaultLive,
  vaultLiveReplay,
  vaultLiveSeq,
  type VaultLiveEvent,
  closeVaultEventStreams,
  resetVaultEventStreams,
} from '../../../../src/server/services/vaults/live.js';

let handle: Awaited<ReturnType<typeof openTest>>['handle'];
let db: Awaited<ReturnType<typeof openTest>>['db'];
let app: TestApp;
let base: string;
let world: Awaited<ReturnType<typeof seedWorld>>;
const cookies: { reader: string; editor: string; nobody: string } = {
  reader: '',
  editor: '',
  nobody: '',
};

interface Frame {
  event: string;
  id: string | null;
  data: Record<string, unknown>;
}

/** SSE reader session of one stream. Heartbeat comments do not count as
 * frames; the deadline makes "nothing arrives" testable. One reader per
 * stream — the tests share the session across reads. */
class Sse {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';

  constructor(res: Response) {
    const body = res.body;
    if (body === null) {
      throw new Error('no stream body');
    }
    this.reader = body.getReader();
  }

  async frames(count: number, timeoutMs = 4000): Promise<Frame[]> {
    const frames: Frame[] = [];
    const deadline = Date.now() + timeoutMs;
    while (frames.length < count && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining)),
      ]);
      if (chunk === null || chunk.done) {
        break;
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
      let split = this.buffer.indexOf('\n\n');
      while (split !== -1) {
        const raw = this.buffer.slice(0, split);
        this.buffer = this.buffer.slice(split + 2);
        split = this.buffer.indexOf('\n\n');
        if (raw.startsWith(':')) {
          continue; // heartbeat comment
        }
        const frame: Frame = { event: 'message', id: null, data: {} };
        for (const line of raw.split('\n')) {
          if (line.startsWith('event: ')) {
            frame.event = line.slice(7).trim();
          } else if (line.startsWith('id: ')) {
            frame.id = line.slice(4).trim();
          } else if (line.startsWith('data: ')) {
            frame.data = JSON.parse(line.slice(6)) as Record<string, unknown>;
          }
        }
        frames.push(frame);
      }
    }
    return frames;
  }

  cancel(): void {
    void this.reader.cancel().catch(() => undefined);
  }
}

async function openStream(cookie: string, since?: number): Promise<Sse> {
  const url =
    since === undefined ? `${base}/api/vaults/events` : `${base}/api/vaults/events?since=${since}`;
  const res = await fetch(url, { headers: { cookie } });
  expect(res.status).toBe(200);
  return new Sse(res);
}

async function currentHash(): Promise<string> {
  const response = await fetch(`${base}/api/vaults/${world.vaultId}/files/${world.readmeId}`, {
    headers: { cookie: cookies.editor },
  });
  return ((await response.json()) as { contentHash: string }).contentHash;
}

async function write(cookie: string, content: string, baseHash: string): Promise<number> {
  const response = await fetch(`${base}/api/vaults/${world.vaultId}/files`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ parentId: null, name: 'readme.md', content, baseHash }),
  });
  return response.status;
}

beforeAll(async () => {
  const test = await openTest();
  handle = test.handle;
  db = test.db;
  app = test.app;
  world = await seedWorld(db);
  cookies.editor = await signIn(app, 'editor@example.com');
  cookies.reader = await signIn(app, 'reader@example.com');
  cookies.nobody = await signIn(app, 'nobody@example.com');
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  // SSE sockets are long-lived: closing must not wait for the graceful drain
  const closing = app.close();
  app.server.closeAllConnections();
  await closing;
  await handle.destroy();
});

describe('the vault event stream over HTTP', () => {
  it('sends hello, then one event per write with author and version and no content', async () => {
    const stream = await openStream(cookies.reader);
    const hello = await stream.frames(1);
    expect(hello[0]?.event).toBe('hello');
    expect(typeof hello[0]?.data.seq).toBe('number');

    expect(await write(cookies.editor, '# Readme two\n', hashOf('# Readme\n'))).toBe(200);
    const frames = await stream.frames(1);
    const frame = frames[0];
    expect(frame?.event).toBe('vault');
    expect(frame?.data).toMatchObject({
      vaultId: world.vaultId,
      nodeId: world.readmeId,
      kind: 'changed',
      path: 'readme.md',
      version: 2,
      author: 'Editor',
      authorId: world.editorId,
    });
    // card V9: events never carry file content
    expect(Object.keys(frame?.data ?? {}).sort()).toEqual(
      ['at', 'author', 'authorId', 'kind', 'nodeId', 'path', 'source', 'vaultId', 'version'].sort(),
    );
    stream.cancel();
  });

  it('stays silent for a member without any grant', async () => {
    const stream = await openStream(cookies.nobody);
    await stream.frames(1); // hello
    expect(await write(cookies.editor, '# Readme three\n', await currentHash())).toBe(200);
    const frames = await stream.frames(1, 600);
    expect(frames.filter((item) => item.event === 'vault')).toEqual([]);
    stream.cancel();
  });

  it('stops delivering the moment the read grant is removed', async () => {
    const stream = await openStream(cookies.reader);
    await stream.frames(1); // hello
    expect(await write(cookies.editor, '# Readme four\n', await currentHash())).toBe(200);
    const first = await stream.frames(1);
    expect(first[0]?.event).toBe('vault');

    await db
      .deleteFrom('permissions')
      .where('object_type', '=', 'vault')
      .where('object_id', '=', world.vaultId)
      .where('principal_id', '=', world.readerId)
      .execute();

    expect(await write(cookies.editor, '# Readme five\n', await currentHash())).toBe(200);
    const after = await stream.frames(1, 700);
    expect(after.filter((item) => item.event === 'vault')).toEqual([]);
    stream.cancel();

    // reconnecting with a resume position replays nothing either: the
    // per-event check guards the replay window as well
    const sneaky = await openStream(cookies.reader, 0);
    const frames = await sneaky.frames(1, 700);
    expect(frames.filter((item) => item.event === 'vault')).toEqual([]);
    sneaky.cancel();
  });

  it('replays missed events for a recent since and flags a beyond-the-stream one', async () => {
    // this test re-grants what the previous test revoked
    await seedGrant(db, world.tenantId, world.vaultId, 'user', world.readerId, 'reader');
    const opened = await openStream(cookies.reader);
    const hello = await opened.frames(1);
    expect(hello[0]?.event).toBe('hello');
    const openedSeq = vaultLiveSeq(world.tenantId);
    opened.cancel();

    const written = await fetch(`${base}/api/vaults/${world.vaultId}/files`, {
      method: 'POST',
      headers: { cookie: cookies.editor, 'content-type': 'application/json' },
      body: JSON.stringify({
        parentId: null,
        name: 'readme.md',
        content: '# Readme six\n',
        baseHash: await currentHash(),
      }),
    });
    expect(written.status).toBe(200);
    const version = ((await written.json()) as { version: number }).version;

    // reconnect from the position the client actually saw: the missed write
    // arrives without an explicit reload request
    const resumed = await openStream(cookies.reader, openedSeq);
    const replayed = await resumed.frames(1);
    expect(replayed[0]?.event).toBe('vault');
    expect(replayed[0]?.data).toMatchObject({ version, nodeId: world.readmeId });
    resumed.cancel();

    // a resume position beyond the stream (a restarted server counts as
    // one): the gap frame tells the client to reload everything
    const future = await openStream(cookies.reader, vaultLiveSeq(world.tenantId) + 5);
    const flagged = await future.frames(1);
    expect(flagged[0]?.event).toBe('gap');
    future.cancel();
  });

  it('publishes created, renamed, deleted and restored as structural events', async () => {
    const stream = await openStream(cookies.reader);
    await stream.frames(1); // hello

    const createdResponse = await fetch(`${base}/api/vaults/${world.vaultId}/folders`, {
      method: 'POST',
      headers: { cookie: cookies.editor, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: null, name: 'renamed-me' }),
    });
    expect(createdResponse.status).toBe(200);
    const created = (await createdResponse.json()) as { id: string };
    const createdFrames = await stream.frames(1);
    expect(createdFrames[0]?.data).toMatchObject({ kind: 'created', path: 'renamed-me' });

    const renamed = await fetch(`${base}/api/vaults/${world.vaultId}/nodes/${created.id}/rename`, {
      method: 'POST',
      headers: { cookie: cookies.editor, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'renamed-now' }),
    });
    expect(renamed.status).toBe(200);
    const renamedFrames = await stream.frames(1);
    expect(renamedFrames[0]?.data).toMatchObject({ kind: 'renamed', path: 'renamed-now' });

    const deleted = await fetch(`${base}/api/vaults/${world.vaultId}/nodes/${created.id}`, {
      method: 'DELETE',
      headers: { cookie: cookies.editor },
    });
    expect(deleted.status).toBe(200);
    const deletedFrames = await stream.frames(1);
    expect(deletedFrames[0]?.data).toMatchObject({ kind: 'deleted', nodeId: created.id });

    const restored = await fetch(
      `${base}/api/vaults/${world.vaultId}/nodes/${created.id}/trash/restore`,
      { method: 'POST', headers: { cookie: cookies.editor } },
    );
    expect(restored.status).toBe(200);
    const restoredFrames = await stream.frames(1);
    expect(restoredFrames[0]?.data).toMatchObject({ kind: 'restored', nodeId: created.id });
    stream.cancel();
  });

  it('says bye to every stream when the app drains, and stays quiet for late joins', async () => {
    const stream = await openStream(cookies.reader);
    await stream.frames(1); // hello
    closeVaultEventStreams(); // the app's preClose drain
    const drained = await stream.frames(1, 1500);
    expect(drained[0]?.event).toBe('bye');

    // a browser reconnecting into the shutdown gets a quiet goodbye too —
    // an error status would make EventSource (and the e2e error sinks) rage
    const late = await openStream(cookies.reader);
    const lateFrames = await late.frames(1, 1500);
    expect(lateFrames[0]?.event).toBe('bye');

    // the next server in this process serves normally again
    resetVaultEventStreams();
    const fresh = await openStream(cookies.reader);
    expect((await fresh.frames(1))[0]?.event).toBe('hello');
    fresh.cancel();
    resetVaultEventStreams();
  });
});

describe('the tenant bus', () => {
  function event(vaultId: string, nodeId: string): VaultLiveEvent {
    return {
      vaultId,
      nodeId,
      kind: 'changed',
      path: 'x.md',
      version: 1,
      author: 'Agent',
      authorId: null,
      source: 'mcp',
      at: Date.now(),
    };
  }

  it('drops the event of a failing or negative access check without killing the subscriber', async () => {
    const tenantId = randomUUID();
    const pushed: VaultLiveEvent[] = [];
    const detach = subscribeVaultLive(
      tenantId,
      async (vaultId) => vaultId !== 'secret',
      (queued) => {
        pushed.push(queued.event);
      },
    );
    publishVaultLive(tenantId, event('open', 'a'));
    publishVaultLive(tenantId, event('secret', 'b'));
    const failing = subscribeVaultLive(
      tenantId,
      () => Promise.reject(new Error('grant lookup failed')),
      () => expect.unreachable('never pushes'),
    );
    publishVaultLive(tenantId, event('broken', 'c'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // subscriber one: 'open' and 'broken' pass, 'secret' is denied
    expect(pushed.map((item) => item.vaultId)).toEqual(['open', 'broken']);
    // subscriber two (the failing check) never pushed — see expect.unreachable
    detach();
    failing();
  });

  it('answers a too-old resume position with gap after the ring overran', () => {
    const tenantId = randomUUID();
    for (let index = 0; index < 520; index += 1) {
      publishVaultLive(tenantId, event('v', `node-${index}`));
    }
    expect(vaultLiveSeq(tenantId)).toBe(520);
    const replay = vaultLiveReplay(tenantId, 1);
    expect(replay.gap).toBe(true);
    const recent = vaultLiveReplay(tenantId, 519);
    expect(recent.gap).toBe(false);
    expect(recent.events.map((item) => item.event.nodeId)).toEqual(['node-519']);
  });
});
