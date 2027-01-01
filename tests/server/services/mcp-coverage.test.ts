import { describe, expect, it } from 'vitest';
import { appServices } from '../../../src/server/app.js';
import { mcpEnabledFor, tenantSettingsSchema } from '../../../src/shared/preferences/schema.js';
import { mcpFileInputAdapters } from '../../../src/server/mcp/file-input.js';
import { buildToolDefinitions } from '../../../src/server/mcp/tools.js';
import { createRegistry } from '../../../src/server/services/registry.js';
import { systemInfoService } from '../../../src/server/services/system.js';

/**
 * The MCP coverage audit (spec 01, card D3 point 1): it runs over
 * `appServices`, the exact list `buildApp` registers — never a hand-kept
 * copy — so adding a service without an MCP decision fails this test.
 * Every service must expose a tool or carry a reasoned opt-out, including
 * services without an HTTP binding.
 */
describe('MCP coverage', () => {
  const registry = createRegistry();
  for (const service of appServices) {
    registry.register(service);
  }
  const services = registry.list();
  const tools = buildToolDefinitions(registry);

  /**
   * Card D3 point 2: the only allowed opt-out grounds are login, session,
   * password and token creation (browser-only transport had its services
   * turned into tools by this card); card D9 added the browser microphone
   * input. An exact set, so any new `mcp: false`
   * trips this assertion until it is reviewed and justified here.
   */
  const ALLOWED_OPT_OUTS: Record<string, string> = {
    'auth.login': 'login',
    'auth.logout': 'session',
    'auth.me': 'session',
    'auth.selectTenant': 'session',
    'tokens.create': 'token creation',
    'transfers.undo': 'the 10-second web toast affordance, not an agent workflow',
    'account.changePassword': 'password',
    // Card E2: the session list and the sign-out button are web-login
    // security controls; agents authenticate with tokens, not sessions,
    // and must never be able to log a human out of the browser.
    'account.sessions': 'session security',
    'account.signOutOthers': 'session security',
    // Card D9: microphone audio can only ever come from a browser;
    // agents write text directly.
    'speech.status': 'browser microphone input',
    'speech.transcribe': 'browser microphone input',
    // Card V4: the path-based agent tools of spec 13 §11
    // (src/server/services/vaults/agent-tools.ts) cover vault file work.
    // The id-based REST services keep their opt-out because a path-twin
    // exists as an MCP tool or the job stays web-UI administration. The
    // streaming `get_vault_attachment` is exempt from the opt-out because
    // every stream service must be callable over MCP (card D3 point 3).
    'vaults.create': 'vault administration is web UI work; agents list and read vaults',
    'vaults.list': 'path-based twin exposed as MCP tool list_vaults',
    'vaults.rename': 'vault renaming is admin work in the web UI',
    'vaults.overview': 'the vaults settings page is admin work in the web UI',
    'vaults.tree': 'path-based twin exposed as MCP tool vault_list',
    'vaults.create_folder': 'path-based twin exposed as MCP tool vault_mkdir',
    'vaults.read_file': 'path-based twin exposed as MCP tool vault_read',
    'vaults.write_file': 'path-based twin exposed as MCP tool vault_write',
    'vaults.rename_node': 'path-based twin exposed as MCP tool vault_move',
    'vaults.move_node': 'path-based twin exposed as MCP tool vault_move',
    'vaults.protect_node': 'exposed as MCP tool vault_protect (admin only)',
    'vaults.list_versions': 'path-based twin exposed as MCP tool vault_history',
    'vaults.get_version': 'path-based twin exposed as MCP tool vault_read_version',
    'vaults.restore_version': 'rebuild via vault_read_version plus vault_write',
    'vaults.backlinks': 'path-based twin exposed as MCP tool vault_backlinks',
    'vaults.broken_links': 'maintenance view stays in the web UI',
    'vaults.upload_attachment': 'binary uploads are not MCP tools (spec 13 §3)',
    'vaults.list_attachments': 'vault_list includes attachment nodes',
    'vaults.delete_node': 'path-based twin exposed as MCP tool vault_delete',
    'vaults.restore_node': 'path-based twin exposed as MCP tool vault_restore',
    'vaults.purge_node': 'path-based twin exposed as MCP tool vault_purge (admin only)',
    'vaults.delete': 'vault deletion is admin work in the web UI',
    'vaults.restore': 'vault-level trash is admin work in the web UI',
    'vaults.purge': 'vault-level trash is admin work in the web UI',
    'vaults.trash_list': 'agents restore by the path they deleted',
    // Card V9: the live channel notifies browsers; agents learn about
    // changes by reading, and the strict MCP write rule stays untouched.
    'vaults.events': 'SSE channel for browsers, not an agent tool',
    // Card V12: the folder copy switch is instance administration; agents
    // never manage where their own writes are mirrored to.
    'vaults.mirror_set': 'the folder copy switch is instance administration in the web UI',
  };

  it('registry audit sees every service buildApp registers', () => {
    // Guards the extraction itself: app.ts must keep using appServices.
    expect(services.length).toBe(appServices.length);
    expect(services.map((service) => service.name)).toContain('backup.validate_restore');
    expect(services.map((service) => service.name)).toContain('backup.access');
  });

  it('every service declares an MCP tool or a reasoned opt-out', () => {
    const offenders = services
      .filter((service) =>
        service.mcp === false ? !service.mcpReason?.trim() : !service.mcp.tool.trim(),
      )
      .map((service) => service.name);
    expect(offenders).toEqual([]);
  });

  it('the opt-out set stays exactly the reviewed allow-list', () => {
    const optOuts = Object.fromEntries(
      services
        .filter((service) => service.mcp === false)
        .map((service) => [service.name, ALLOWED_OPT_OUTS[service.name] ?? 'NOT ALLOWED']),
    );
    expect(optOuts).toEqual(ALLOWED_OPT_OUTS);
  });

  it('has no duplicate MCP tool names and tool names are wire-safe', () => {
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name, name).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('every tool description is non-empty and every input schema is an object', () => {
    for (const tool of tools) {
      expect(tool.description.trim().length, tool.name).toBeGreaterThan(0);
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
  });

  it('every stream service is callable over MCP (card D3 point 3)', () => {
    const streaming = services.filter((service) => service.http?.stream === true);
    expect(streaming.length).toBeGreaterThan(0);
    // Card V9 exemption: `vaults.events` is the browser's SSE channel — a
    // stream by design, deliberately not an agent tool (the reviewed
    // opt-out above pins the reason).
    const browserStreams = ['vaults.events'];
    const missing = streaming
      .filter((service) => service.mcp === false && !browserStreams.includes(service.name))
      .map((service) => service.name);
    expect(missing).toEqual([]);
  });

  it('every multipart service is callable over MCP via base64 or an adapter (card D3 point 4)', () => {
    const multipart = services.filter((service) => service.http?.multipart === true);
    expect(multipart.length).toBe(7); // attachments.upload, fonts.upload, backup.validate_restore, speech.transcribe, vaults.upload_attachment, vaults.import_check, vaults.import
    for (const service of multipart) {
      if (service.mcp === false) {
        // Card D9: speech.transcribe is multipart but deliberately not
        // exposed over MCP; the exact allow-list above covers the choice.
        continue;
      }
      if (mcpFileInputAdapters[service.name] === undefined) {
        // Without an adapter the service's own schema must describe a
        // base64 file property so the client can carry the bytes.
        const tool = tools.find((candidate) => candidate.service === service.name);
        expect(tool, service.name).toBeDefined();
        expect(JSON.stringify(tool!.inputSchema), service.name).toContain('Base64');
      }
    }
  });

  it('every file-input adapter names an existing tool-bearing service', () => {
    for (const name of Object.keys(mcpFileInputAdapters)) {
      const service = services.find((candidate) => candidate.name === name);
      expect(service, name).toBeDefined();
      expect(service!.mcp !== false, name).toBe(true);
      expect(mcpFileInputAdapters[name]!.inputSchema.type, name).toBe('object');
    }
  });

  it('the tenant MCP switch defaults to enabled (card D3 point 6)', () => {
    // Settings stored before the key existed must stay valid and enabled.
    expect(tenantSettingsSchema.parse({ mcpEnabled: false }).mcpEnabled).toBe(false);
    expect(mcpEnabledFor({})).toBe(true);
    expect(mcpEnabledFor(tenantSettingsSchema.parse({}))).toBe(true);
    expect(mcpEnabledFor({ mcpEnabled: true })).toBe(true);
    expect(mcpEnabledFor({ mcpEnabled: false })).toBe(false);
  });

  it('ships the sample service system.info with a public REST route and the system_info tool', () => {
    expect(systemInfoService.name).toBe('system.info');
    expect(systemInfoService.permission.action).toBe('public');
    expect(systemInfoService.http).toEqual({ method: 'GET', path: '/api/system/info' });
    expect(systemInfoService.mcp).toEqual({ tool: 'system_info' });
  });

  it('exposes the V4 vault agent tools with the F4 classification (card V4)', () => {
    // Spec 13 §11: the file tools an agent needs; spec 06: read-only and
    // destructive hints are explicit, never defaulted.
    const expected = [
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
    ];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const name of expected) {
      expect(byName.has(name), name).toBe(true);
    }
    const readOnlyTools = [
      'list_vaults',
      'vault_list',
      'vault_read',
      'vault_search',
      'vault_backlinks',
      'vault_history',
      'vault_read_version',
    ];
    for (const name of readOnlyTools) {
      expect(byName.get(name)!.annotations.readOnlyHint, name).toBe(true);
      expect(byName.get(name)!.annotations.destructiveHint, name).toBe(false);
    }
    for (const name of [
      'vault_write',
      'vault_edit',
      'vault_append',
      'vault_mkdir',
      'vault_move',
      'vault_restore',
    ]) {
      expect(byName.get(name)!.annotations.readOnlyHint, name).toBe(false);
      expect(byName.get(name)!.annotations.destructiveHint, name).toBe(false);
    }
    for (const name of ['vault_delete', 'vault_purge']) {
      expect(byName.get(name)!.annotations.readOnlyHint, name).toBe(false);
      expect(byName.get(name)!.annotations.destructiveHint, name).toBe(true);
    }
    // no HTTP binding: the agent tools exist over MCP only
    for (const service of services.filter((s) => s.name.startsWith('vaults.agent_'))) {
      expect(service.http, service.name).toBeUndefined();
    }
  });

  it('exposes the V5 vault archive tools with the D3 file form (card V5)', () => {
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const name of [
      'vault_import_check',
      'vault_import',
      'vault_import_status',
      'vault_export',
    ]) {
      expect(byName.has(name), name).toBe(true);
    }
    // The uploads use the D3 file-input form (dataBase64 or backupFile).
    for (const name of ['vault_import_check', 'vault_import']) {
      const props = byName.get(name)!.inputSchema as {
        properties?: Record<string, Record<string, unknown>>;
        required?: string[];
      };
      expect(props.properties?.file, name).toBeDefined();
      expect(props.required, name).toContain('file');
      // review round 1: the multipart scope fields are never forwarded for
      // the vault tools — the schema must not advertise them
      expect(props.properties?.scope_type, name).toBeUndefined();
      expect(props.properties?.scope_id, name).toBeUndefined();
    }
    expect(byName.get('vault_import_check')!.annotations.readOnlyHint).toBe(true);
    expect(byName.get('vault_import_check')!.annotations.destructiveHint).toBe(false);
    expect(byName.get('vault_import_status')!.annotations.readOnlyHint).toBe(true);
    expect(byName.get('vault_import')!.annotations.readOnlyHint).toBe(false);
    expect(byName.get('vault_import')!.annotations.destructiveHint).toBe(false);
    // review round 1: the export reads vault data and only materialises the
    // archive — read-only like import_check, and non-destructive
    expect(byName.get('vault_export')!.annotations.readOnlyHint).toBe(true);
    expect(byName.get('vault_export')!.annotations.destructiveHint).toBe(false);
    // The upload services are multipart REST services callable over MCP.
    const multipart = services.filter(
      (s) => s.http !== undefined && 'multipart' in s.http && s.http.multipart === true,
    );
    const callable = multipart.filter(
      (s) => s.mcp !== false && mcpFileInputAdapters[s.name] !== undefined,
    );
    expect(callable.map((s) => s.name).sort()).toEqual([
      'backup.validate_restore',
      'vaults.import',
      'vaults.import_check',
    ]);
  });
});
