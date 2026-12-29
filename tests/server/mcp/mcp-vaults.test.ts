import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { createApiToken } from '../../../src/server/auth/tokens.js';
import { callTool, connectClient, mintToken, openTest } from './fixtures.js';
import { hashOf, seedWorld, setVaultsEnabled } from '../services/vaults/helpers.js';

/**
 * Card V4: the path-based vault file tools (spec 13 §11) over a real `/mcp`
 * wire — full, read, reader, editor, protected folders, switched-off vaults,
 * byte fidelity, concurrency and the search limits. Every call goes through
 * the SDK client against the listening app; nothing is invoked in-process.
 */

interface ErrorPayload {
  code: string;
  message: string;
  issues?: { path: string; message: string }[];
}

/** Asserts an isError result and returns its machine-readable error payload. */
function errorPayload(result: CallToolResult): ErrorPayload {
  expect(result.isError, JSON.stringify(result.content)).toBe(true);
  const text = (result.content as { type: string; text?: string }[]).find(
    (p) => p.type === 'text',
  )?.text;
  return JSON.parse(text ?? '{}') as ErrorPayload;
}

async function world() {
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-v4-'));
  const test = await openTest({ DATA_DIR: dataDir });
  const w = await seedWorld(test.db);
  const tokens: Record<'admin' | 'editor' | 'reader' | 'tenant', string> = {
    admin: (await mintToken(test.db, w.tenantId, w.vaultAdminId)).token,
    editor: (await mintToken(test.db, w.tenantId, w.editorId)).token,
    reader: (await mintToken(test.db, w.tenantId, w.readerId)).token,
    tenant: (await mintToken(test.db, w.tenantId, w.tenantAdminId)).token,
  };
  const read = await createApiToken(test.db, {
    userId: w.readerId,
    tenantId: w.tenantId,
    name: 'mcp-read',
    access: 'read',
    expiresAt: null,
  });
  return { ...test, ...w, dataDir, tokens, readToken: read.token };
}

/** One world, one connected client for one identity; everything is closed. */
async function session(identity: 'admin' | 'editor' | 'reader' | 'tenant' | 'read') {
  const w = await world();
  const token = identity === 'read' ? w.readToken : w.tokens[identity];
  const client = await connectClient(w.port, token);
  return {
    w,
    client,
    close: async () => {
      await client.close();
      await w.app.close();
      await rm(w.dataDir, { recursive: true, force: true });
    },
  };
}

describe('MCP vault agent tools (card V4)', () => {
  it('tools/list shows the agent tools; a read token never sees writing ones', async () => {
    const full = await session('editor');
    try {
      const names = (await full.client.listTools()).tools.map((t) => t.name);
      for (const name of [
        'list_vaults',
        'vault_list',
        'vault_read',
        'vault_write',
        'vault_edit',
        'vault_append',
        'vault_mkdir',
        'vault_move',
        'vault_delete',
        'vault_restore',
        'vault_purge',
        'vault_search',
        'vault_backlinks',
        'vault_history',
        'vault_read_version',
        'vault_set_role',
        'vault_protect',
      ]) {
        expect(names, name).toContain(name);
      }
    } finally {
      await full.close();
    }
    const read = await session('read');
    try {
      const listed = (await read.client.listTools()).tools.filter((t) =>
        t.name.startsWith('vault_'),
      );
      const names = listed.map((t) => t.name);
      expect(names).toContain('vault_read');
      expect(names).toContain('vault_search');
      expect(names).not.toContain('vault_write');
      expect(names).not.toContain('vault_edit');
      expect(names).not.toContain('vault_delete');
      for (const tool of listed) {
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      }
    } finally {
      await read.close();
    }
  }, 30_000);

  it('a read token can read and search, writing answers token_read_only', async () => {
    const s = await session('read');
    try {
      const read = await callTool(s.client, 'vault_read', { vault: 'Notes', path: 'readme.md' });
      expect(read.result.isError).toBeFalsy();
      expect(read.payload.content).toBe('# Readme\n');
      const searched = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'Readme',
      });
      expect(searched.payload.hits).toEqual([
        { path: 'readme.md', line: 1, text: '# Readme', context: ['# Readme', ''] },
      ]);
      const denied = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'new.md',
        content: '# New\n',
      });
      const err = errorPayload(denied.result);
      expect(err.code).toBe('token_read_only');
    } finally {
      await s.close();
    }
  }, 30_000);

  it('a reader role can read but cannot write; a stranger sees nothing', async () => {
    const s = await session('reader');
    try {
      const read = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: 'notes/alpha.md',
      });
      expect(read.payload.content).toBe('alpha one\n');
      const write = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'nope.md',
        content: 'x',
      });
      expect(errorPayload(write.result).code).toBe('forbidden');
      const list = await callTool(s.client, 'list_vaults', {});
      expect(list.payload.vaults).toMatchObject([{ key: 'notes', name: 'Notes', role: 'reader' }]);
    } finally {
      await s.close();
    }
  }, 30_000);

  it('the full file flow: mkdir, create, replace, edit, append — hashes all the way', async () => {
    const s = await session('admin');
    try {
      const made = await callTool(s.client, 'vault_mkdir', {
        vault: 'notes',
        path: 'projects/2026',
      });
      expect(made.payload).toMatchObject({ path: 'projects/2026', created: true });
      const again = await callTool(s.client, 'vault_mkdir', {
        vault: 'notes',
        path: 'projects/2026',
      });
      expect(again.payload).toMatchObject({ created: false });

      // CRLF, umlauts and the final newline must survive byte for byte
      const content = 'Titel\r\nÄöü und ß bleiben\r\nLetzte Zeile\r\n';
      const created = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        content,
      });
      expect(created.payload).toMatchObject({ path: 'projects/2026/Notiz.md', created: true });
      expect(created.payload.contentHash).toBe(hashOf(content));

      const read = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: 'projects/2026/notiz.md', // path lookup is case-insensitive
      });
      expect(read.payload.content).toBe(content);
      expect(read.payload.contentHash).toBe(hashOf(content));
      expect(read.payload.version).toBe(1);
      const ranged = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        from_line: 2,
        to_line: 2,
      });
      expect((ranged.payload.content as string).replace(/\r/g, '')).toBe('Äöü und ß bleiben');
      expect(ranged.payload.totalLines).toBe(4);

      // a replacement without base_hash names the current hash in its error
      const missingHash = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        content: 'anders\n',
      });
      const missing = errorPayload(missingHash.result);
      expect(missing.code).toBe('validation_error');
      expect(JSON.stringify(missing)).toContain(hashOf(content));

      // replacing with a stale hash answers version_conflict with the current one
      const stale = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        content: 'anders\n',
        base_hash: hashOf('never-read-this'),
      });
      const staleErr = errorPayload(stale.result);
      expect(staleErr.code).toBe('version_conflict');
      expect(staleErr.message).toContain(hashOf(content));

      const replaced = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        content: 'anders\n',
        base_hash: hashOf(content),
      });
      expect(replaced.payload).toMatchObject({ created: false });

      // vault_edit: the exact text is the check, no base_hash needed
      const zero = await callTool(s.client, 'vault_edit', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        edits: [{ old_text: 'Nichts dergleichen', new_text: 'x' }],
      });
      expect(JSON.stringify(errorPayload(zero.result))).toContain('not found');

      const written = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        content: 'apfel\nbanane apfel\ndrin\n',
        base_hash: replaced.payload.contentHash as string,
      });
      // state BEFORE the failing edit — the read afterwards must equal exactly this hash
      const writtenHash = written.payload.contentHash as string;
      const twice = await callTool(s.client, 'vault_edit', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        edits: [{ old_text: 'apfel', new_text: 'APFEL' }],
      });
      const twiceErr = errorPayload(twice.result);
      expect(JSON.stringify(twiceErr)).toContain('2 times');
      expect(JSON.stringify(twiceErr)).toContain('lines 1, 2');
      // nothing was written by the failed edit: the read-back hash is the pre-edit write hash
      const untouched = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
      });
      expect(untouched.payload.contentHash).toBe(writtenHash);

      const unique = await callTool(s.client, 'vault_edit', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        edits: [{ old_text: 'banane apfel', new_text: 'BANANE' }],
      });
      expect(unique.result.isError).toBeFalsy();
      expect(unique.payload.contentHash).toBe(hashOf('apfel\nBANANE\ndrin\n'));

      const all = await callTool(s.client, 'vault_edit', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        edits: [{ old_text: 'apfel', new_text: 'APFEL', replace_all: true }],
      });
      expect(all.payload.contentHash).toBe(hashOf('APFEL\nBANANE\ndrin\n'));

      // vault_append demands the hash it is adding to
      const noHash = await callTool(s.client, 'vault_append', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        text: 'drunter\n',
      });
      const noHashErr = errorPayload(noHash.result);
      expect(JSON.stringify(noHashErr)).toContain(all.payload.contentHash as string);
      const badHash = await callTool(s.client, 'vault_append', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        text: 'drunter\n',
        base_hash: hashOf('alt'),
      });
      expect(errorPayload(badHash.result).code).toBe('version_conflict');
      const appended = await callTool(s.client, 'vault_append', {
        vault: 'notes',
        path: 'projects/2026/Notiz.md',
        text: 'drunter\n',
        base_hash: all.payload.contentHash as string,
      });
      expect(appended.payload.contentHash).toBe(hashOf('APFEL\nBANANE\ndrin\ndrunter\n'));
    } finally {
      await s.close();
    }
  }, 30_000);

  it('two writers, one file: the stale view loses with the current hash to retry', async () => {
    const s = await session('admin');
    try {
      const created = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'konkurrenz.md',
        content: 'v1\n',
      });
      const seen = created.payload.contentHash as string;
      // "agent two" edits first through vault_edit
      await callTool(s.client, 'vault_edit', {
        vault: 'notes',
        path: 'konkurrenz.md',
        edits: [{ old_text: 'v1', new_text: 'v2' }],
      });
      // "agent one" now writes based on its stale read
      const stale = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'konkurrenz.md',
        content: 'v1 von agent eins\n',
        base_hash: seen,
      });
      const err = errorPayload(stale.result);
      expect(err.code).toBe('version_conflict');
      expect(err.message).toContain(hashOf('v2\n'));
    } finally {
      await s.close();
    }
  }, 30_000);

  it('search: text hits with lines and context, filters, limit cursor, safe regex', async () => {
    const s = await session('editor');
    try {
      const dir = await callTool(s.client, 'vault_mkdir', { vault: 'notes', path: 'search' });
      expect(dir.result.isError).toBeFalsy();
      await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'search/a.md',
        content: 'eins\nDie Deadline ist Freitag\ndrei\n',
      });
      await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'search/b.md',
        content: 'nichts\nHIER steht die DEADLINE\n',
      });
      await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'a.md',
        content: 'ausserhalb: Deadline\n',
      });

      const hits = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'deadline',
        folder: 'search',
      });
      expect(hits.result.isError).toBeFalsy();
      const list = hits.payload.hits as { path: string; line: number; context: string[] }[];
      expect(list.map((h) => [h.path, h.line])).toEqual([
        ['search/a.md', 2],
        ['search/b.md', 2],
      ]);
      expect(list[0]!.context).toEqual(['eins', 'Die Deadline ist Freitag', 'drei']);

      const named = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'DEADLINE',
        case_sensitive: true,
      });
      expect((named.payload.hits as { path: string }[]).map((h) => h.path)).toEqual([
        'search/b.md',
      ]);

      const byName = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'deadline',
        name_filter: 'b.md',
      });
      expect((byName.payload.hits as { path: string }[]).map((h) => h.path)).toEqual([
        'search/b.md',
      ]);

      const first = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'deadline',
        folder: 'search',
        limit: 1,
      });
      expect((first.payload.hits as { path: string }[]).map((h) => h.path)).toEqual([
        'search/a.md',
      ]);
      expect(first.payload).toMatchObject({ has_more: true, stopped_by: 'limit' });
      const second = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'deadline',
        folder: 'search',
        limit: 1,
        cursor: first.payload.cursor as string,
      });
      const continued = second.payload.hits as { path: string }[];
      expect(continued.length).toBe(1);
      expect(continued[0]!.path).toBe('search/b.md');
      expect(second.payload).toMatchObject({ has_more: true, stopped_by: 'limit' });
      // the cursor is the scan frontier: continuing past the last hit ends cleanly
      const third = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'deadline',
        folder: 'search',
        limit: 1,
        cursor: second.payload.cursor as string,
      });
      expect((third.payload.hits as unknown[]).length).toBe(0);
      expect(third.payload).toMatchObject({ has_more: false, cursor: null, stopped_by: 'done' });

      const regex = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: 'D\\w+',
        mode: 'regex',
      });
      expect((regex.payload.hits as { path: string }[]).map((h) => h.path)).toContain(
        'search/a.md',
      );

      // review round 1: every catastrophic shape is refused BEFORE the regex ever runs
      for (const catastrophic of [
        '(a+)+$',
        '^(a{2,9})+$',
        '^(a{2,50})+$',
        '(?:a{2,})+',
        '((a)){100}',
        '(a|b){100}',
        '(a|aa)+',
        '(?:a|b){2,}',
        '(see )+(note)',
      ]) {
        const rejected = await callTool(s.client, 'vault_search', {
          vault: 'notes',
          query: catastrophic,
          mode: 'regex',
        });
        const rejectErr = errorPayload(rejected.result);
        expect(rejectErr.code).toBe('validation_error');
        expect(JSON.stringify(rejectErr)).toContain('Pattern rejected');
      }
      // everyday patterns keep working
      for (const safe of ['(a|b)', '(\\d{2,4})', '\\(Deadline\\)']) {
        const ok = await callTool(s.client, 'vault_search', {
          vault: 'notes',
          query: safe,
          mode: 'regex',
        });
        expect(ok.result.isError).toBeFalsy();
      }

      const broken = await callTool(s.client, 'vault_search', {
        vault: 'notes',
        query: '[',
        mode: 'regex',
      });
      expect(JSON.stringify(errorPayload(broken.result))).toContain(
        'not a valid regular expression',
      );
    } finally {
      await s.close();
    }
  }, 30_000);

  it('move renames and relocates, rewriting links and listing them', async () => {
    const s = await session('editor');
    try {
      await callTool(s.client, 'vault_mkdir', { vault: 'notes', path: 'topics' });
      await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'topics/ziel.md',
        content: '# Ziel\n',
      });
      await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'topics/quelle.md',
        content: 'siehe [Ziel](ziel.md)\n',
      });
      const moved = await callTool(s.client, 'vault_move', {
        vault: 'notes',
        path: 'topics/ziel.md',
        new_path: 'topics/umbenannt.md',
      });
      expect(moved.result.isError).toBeFalsy();
      expect(moved.payload.linksUpdated).toEqual([{ path: 'topics/quelle.md' }]);
      const rewritten = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: 'topics/quelle.md',
      });
      expect(rewritten.payload.content).toBe('siehe [Ziel](umbenannt.md)\n');

      const back = await callTool(s.client, 'vault_backlinks', {
        vault: 'notes',
        path: 'topics/umbenannt.md',
      });
      expect((back.payload.links as { path: string }[]).map((l) => l.path)).toEqual([
        'topics/quelle.md',
      ]);

      const taken = await callTool(s.client, 'vault_move', {
        vault: 'notes',
        path: 'topics/quelle.md',
        new_path: 'topics/umbenannt.md',
      });
      expect(errorPayload(taken.result).message).toContain('already exists');
      const noFolder = await callTool(s.client, 'vault_move', {
        vault: 'notes',
        path: 'topics/quelle.md',
        new_path: 'fehlend/quelle.md',
      });
      expect(errorPayload(noFolder.result).message).toContain('vault_mkdir');
    } finally {
      await s.close();
    }
  }, 30_000);

  it('delete goes to trash, restore brings it back, purge demands the admin', async () => {
    const s = await session('editor');
    try {
      await callTool(s.client, 'vault_mkdir', { vault: 'notes', path: 'muell' });
      await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'muell/reste.md',
        content: 'weg\n',
      });
      const deleted = await callTool(s.client, 'vault_delete', {
        vault: 'notes',
        path: 'muell/reste.md',
      });
      expect(deleted.payload.deletedNodes).toBe(1);
      const gone = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: 'muell/reste.md',
      });
      expect(errorPayload(gone.result).code).toBe('not_found');
      const restored = await callTool(s.client, 'vault_restore', {
        vault: 'notes',
        path: 'muell/reste.md',
      });
      expect(restored.payload).toMatchObject({ path: 'muell/reste.md', renamed: false });
      const purgeDenied = await callTool(s.client, 'vault_purge', {
        vault: 'notes',
        path: 'muell/reste.md',
      });
      expect(errorPayload(purgeDenied.result).code).toBe('forbidden');
    } finally {
      await s.close();
    }
    const admin = await session('admin');
    try {
      await callTool(admin.client, 'vault_delete', { vault: 'notes', path: 'readme.md' });
      const purged = await callTool(admin.client, 'vault_purge', {
        vault: 'notes',
        path: 'readme.md',
      });
      expect(purged.payload.purgedNodes).toBe(1);
      const gone = await callTool(admin.client, 'vault_restore', {
        vault: 'notes',
        path: 'readme.md',
      });
      expect(errorPayload(gone.result).code).toBe('not_found');
    } finally {
      await admin.close();
    }
  }, 30_000);

  it('protected folders stay admin-only; protect and set_role need the admin', async () => {
    const editor = await session('editor');
    try {
      const write = await callTool(editor.client, 'vault_write', {
        vault: 'notes',
        path: 'contracts/neu.md',
        content: 'geheim\n',
      });
      const err = errorPayload(write.result);
      expect(err.code).toBe('forbidden');
      expect(err.message.toLowerCase()).toContain('protected');
      const existing = await callTool(editor.client, 'vault_edit', {
        vault: 'notes',
        path: 'contracts/archive/keep.md',
        edits: [{ old_text: 'keep v1', new_text: 'keep v2' }],
      });
      expect(errorPayload(existing.result).code).toBe('forbidden');
      expect(
        errorPayload(
          (
            await callTool(editor.client, 'vault_protect', {
              vault: 'notes',
              path: 'notes',
              protected: true,
            })
          ).result,
        ).code,
      ).toBe('forbidden');
      expect(
        errorPayload(
          (
            await callTool(editor.client, 'vault_set_role', {
              vault: 'notes',
              principal_id: editor.w.groupReaderId,
              role: 'editor',
            })
          ).result,
        ).code,
      ).toBe('forbidden');
      // reading a protected folder is fine
      const read = await callTool(editor.client, 'vault_read', {
        vault: 'notes',
        path: 'contracts/archive/keep.md',
      });
      expect(read.payload.content).toBe('keep v1\n');
    } finally {
      await editor.close();
    }
    const admin = await session('admin');
    try {
      const write = await callTool(admin.client, 'vault_write', {
        vault: 'notes',
        path: 'contracts/neu.md',
        content: 'geheim\n',
      });
      expect(write.result.isError).toBeFalsy();
      const role = await callTool(admin.client, 'vault_set_role', {
        vault: 'notes',
        principal_id: admin.w.groupReaderId,
        role: 'editor',
      });
      expect(role.payload).toMatchObject({ role: 'editor' });
      const protect = await callTool(admin.client, 'vault_protect', {
        vault: 'notes',
        path: 'notes',
        protected: true,
      });
      expect(protect.payload).toMatchObject({ path: 'notes', protected: true });
      const un = await callTool(admin.client, 'vault_protect', {
        vault: 'notes',
        path: 'notes',
        protected: false,
      });
      expect(un.payload).toMatchObject({ protected: false });
    } finally {
      await admin.close();
    }
  }, 30_000);

  it('history and versions show the MCP writes with source and token name', async () => {
    const s = await session('editor');
    try {
      const first = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'journal.md',
        content: 'ein\n',
      });
      await callTool(s.client, 'vault_edit', {
        vault: 'notes',
        path: 'journal.md',
        edits: [{ old_text: 'ein', new_text: 'zwei' }],
      });
      const history = await callTool(s.client, 'vault_history', {
        vault: 'notes',
        path: 'journal.md',
      });
      const versions = history.payload.versions as {
        version: number;
        source: string;
        tokenName: string;
      }[];
      // spec 13 §4: rapid writes of one author and source coalesce — the
      // history shows one version, and it came from this MCP token.
      expect(versions.length).toBe(1);
      expect(versions[0]).toMatchObject({ source: 'mcp', tokenName: 'mcp-test' });
      const old = await callTool(s.client, 'vault_read_version', {
        vault: 'notes',
        path: 'journal.md',
        version: versions[0]!.version,
      });
      expect(old.payload.content).toBe('zwei\n');
      // outside the window a fresh author/source split appears: an admin
      // writing now coalesces too (same source) — assert the list stays readable
      void first;
      const missing = await callTool(s.client, 'vault_read_version', {
        vault: 'notes',
        path: 'journal.md',
        version: 99,
      });
      expect(errorPayload(missing.result).code).toBe('not_found');
    } finally {
      await s.close();
    }
  }, 30_000);

  it('switched-off vaults: every tool answers vaults_disabled', async () => {
    const s = await session('admin');
    try {
      await setVaultsEnabled(s.w.db, s.w.tenantId, false);
      for (const call of [
        ['list_vaults', {}],
        ['vault_read', { vault: 'notes', path: 'readme.md' }],
        ['vault_write', { vault: 'notes', path: 'x.md', content: 'x' }],
        ['vault_search', { vault: 'notes', query: 'x' }],
      ] as [string, Record<string, unknown>][]) {
        const result = await callTool(s.client, call[0], call[1]);
        expect(errorPayload(result.result).code, call[0]).toBe('vaults_disabled');
      }
    } finally {
      await s.close();
    }
  }, 30_000);

  it('the moniki://vault resource serves stored Markdown text', async () => {
    const s = await session('reader');
    try {
      const read = await s.client.readResource({ uri: `moniki://vault/${s.w.vaultId}/readme.md` });
      expect((read.contents[0] as { mimeType: string }).mimeType).toBe('text/markdown');
      expect((read.contents[0] as { text: string }).text).toBe('# Readme\n');
      await expect(
        s.client.readResource({ uri: `moniki://vault/${s.w.vaultId}/fehit.md` }),
      ).rejects.toThrow(/not_found/);
    } finally {
      await s.close();
    }
  }, 30_000);

  it('path errors help the agent continue: similar paths and mkdir hints', async () => {
    const s = await session('editor');
    try {
      const typo = await callTool(s.client, 'vault_read', { vault: 'notes', path: 'readme.mdx' });
      const typoErr = errorPayload(typo.result);
      expect(typoErr.code).toBe('not_found');
      expect(typoErr.message).toContain('readme.md');

      const noParent = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'tief/drin/neu.md',
        content: 'x\n',
      });
      const parentErr = errorPayload(noParent.result);
      expect(parentErr.code).toBe('not_found');
      expect(parentErr.message).toContain('vault_mkdir');

      const wrongVault = await callTool(s.client, 'vault_read', {
        vault: 'note',
        path: 'readme.md',
      });
      const vaultErr = errorPayload(wrongVault.result);
      expect(vaultErr.code).toBe('not_found');
      expect(vaultErr.message).toMatch(/notes/i);

      const dotSegments = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: '../andere.md',
      });
      expect(errorPayload(dotSegments.result).code).toBe('validation_error');
    } finally {
      await s.close();
    }
  }, 30_000);

  it('vault_list shows paths, kinds and dates; depth and folder narrow it', async () => {
    const s = await session('admin');
    try {
      const all = await callTool(s.client, 'vault_list', { vault: 'Notes' });
      expect(all.payload.vault).toMatchObject({ key: 'notes', name: 'Notes' });
      const paths = (all.payload.nodes as { path: string }[]).map((n) => n.path);
      expect(paths).toEqual(
        expect.arrayContaining([
          'readme.md',
          'notes',
          'notes/alpha.md',
          'contracts/archive/keep.md',
        ]),
      );
      const shallow = await callTool(s.client, 'vault_list', { vault: 'notes', depth: 0 });
      const shallowPaths = (shallow.payload.nodes as { path: string }[]).map((n) => n.path);
      expect(shallowPaths).toEqual(expect.arrayContaining(['readme.md', 'notes', 'contracts']));
      expect(shallowPaths).not.toContain('notes/alpha.md');
      const folder = await callTool(s.client, 'vault_list', {
        vault: 'notes',
        folder: 'contracts',
      });
      const folderPaths = (folder.payload.nodes as { path: string }[]).map((n) => n.path);
      expect(folderPaths).toEqual(
        expect.arrayContaining(['contracts', 'contracts/archive', 'contracts/archive/keep.md']),
      );
      expect(folderPaths).not.toContain('readme.md');
      const kinds = all.payload.nodes as { kind: string; updatedAt: number }[];
      expect(kinds.every((n) => typeof n.updatedAt === 'number')).toBe(true);
    } finally {
      await s.close();
    }
  }, 30_000);

  it('umlaut folders work case-insensitively end to end', async () => {
    const s = await session('editor');
    try {
      await callTool(s.client, 'vault_mkdir', { vault: 'notes', path: 'Prüfung' });
      const written = await callTool(s.client, 'vault_write', {
        vault: 'notes',
        path: 'prüfung/Notiz.md',
        content: 'Äöü\n',
      });
      expect(written.result.isError).toBeFalsy();
      const read = await callTool(s.client, 'vault_read', {
        vault: 'notes',
        path: 'PRÜFUNG/notiz.md',
      });
      expect(read.payload.content).toBe('Äöü\n');
      const searched = await callTool(s.client, 'vault_search', { vault: 'notes', query: 'Äöü' });
      expect((searched.payload.hits as { path: string }[]).map((h) => h.path)).toEqual([
        'Prüfung/Notiz.md',
      ]);
    } finally {
      await s.close();
    }
  }, 30_000);
});
