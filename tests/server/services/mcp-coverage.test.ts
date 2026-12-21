import { describe, expect, it } from 'vitest';
import { createRegistry } from '../../../src/server/services/registry.js';
import { attachmentServices } from '../../../src/server/services/attachments/attachments.js';
import { backupServices } from '../../../src/server/services/backup/backup.js';
import { fontServices } from '../../../src/server/services/fonts/fonts.js';
import { coreServices, systemInfoService } from '../../../src/server/services/system.js';

/**
 * Spec 01: every service reachable over REST must make an explicit MCP
 * decision — expose a tool or justify why not. This test is the enforcement
 * point; it guards the registry the app actually builds (core services plus
 * the modules registered directly in app.ts: attachments, fonts).
 */
describe('MCP coverage', () => {
  const registry = createRegistry();
  for (const service of [
    ...coreServices,
    ...attachmentServices,
    ...fontServices,
    ...backupServices,
  ]) {
    registry.register(service);
  }

  it('every HTTP-exposed service declares an MCP tool or a reasoned opt-out', () => {
    const offenders = registry
      .list()
      .filter((service) => service.http !== undefined)
      .filter((service) =>
        service.mcp === false ? !service.mcpReason?.trim() : !service.mcp.tool.trim(),
      )
      .map((service) => service.name);

    expect(offenders).toEqual([]);
  });

  it('has no duplicate MCP tool names', () => {
    const tools = registry
      .list()
      .flatMap((service) => (service.mcp === false ? [] : [service.mcp.tool]));
    expect(new Set(tools).size).toBe(tools.length);
  });

  it('every service description is non-empty (feeds the MCP tool description)', () => {
    for (const service of registry.list()) {
      expect(service.description.trim().length, service.name).toBeGreaterThan(0);
    }
  });

  it('ships the sample service system.info with a public REST route and the system_info tool', () => {
    expect(systemInfoService.name).toBe('system.info');
    expect(systemInfoService.permission.action).toBe('public');
    expect(systemInfoService.http).toEqual({ method: 'GET', path: '/api/system/info' });
    expect(systemInfoService.mcp).toEqual({ tool: 'system_info' });
  });
});
