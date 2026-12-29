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
    // Card V3: the vault data model ships without MCP tools; the file tools
    // of spec 13 §11 are card V4 and replace these opt-outs then.
    'vaults.create': 'MCP tools follow in V4',
    'vaults.list': 'MCP tools follow in V4',
    'vaults.rename': 'MCP tools follow in V4',
    'vaults.tree': 'MCP tools follow in V4',
    'vaults.create_folder': 'MCP tools follow in V4',
    'vaults.read_file': 'MCP tools follow in V4',
    'vaults.write_file': 'MCP tools follow in V4',
    'vaults.rename_node': 'MCP tools follow in V4',
    'vaults.move_node': 'MCP tools follow in V4',
    'vaults.protect_node': 'MCP tools follow in V4',
    'vaults.list_versions': 'MCP tools follow in V4',
    'vaults.get_version': 'MCP tools follow in V4',
    'vaults.restore_version': 'MCP tools follow in V4',
    // Card V3b: links, attachments and trash ship without MCP tools; the
    // file tools of spec 13 §11 (card V4) replace these opt-outs then. The
    // streaming `get_vault_attachment` is exempt from the opt-out because
    // every stream service must be callable over MCP (card D3 point 3).
    'vaults.backlinks': 'MCP tools follow in V4',
    'vaults.broken_links': 'MCP tools follow in V4',
    'vaults.upload_attachment': 'MCP tools follow in V4',
    'vaults.list_attachments': 'MCP tools follow in V4',
    'vaults.delete_node': 'MCP tools follow in V4',
    'vaults.restore_node': 'MCP tools follow in V4',
    'vaults.purge_node': 'MCP tools follow in V4',
    'vaults.delete': 'MCP tools follow in V4',
    'vaults.restore': 'MCP tools follow in V4',
    'vaults.purge': 'MCP tools follow in V4',
    'vaults.trash_list': 'MCP tools follow in V4',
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
    const missing = streaming
      .filter((service) => service.mcp === false)
      .map((service) => service.name);
    expect(missing).toEqual([]);
  });

  it('every multipart service is callable over MCP via base64 or an adapter (card D3 point 4)', () => {
    const multipart = services.filter((service) => service.http?.multipart === true);
    expect(multipart.length).toBe(5); // attachments.upload, fonts.upload, backup.validate_restore, speech.transcribe, vaults.upload_attachment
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
});
