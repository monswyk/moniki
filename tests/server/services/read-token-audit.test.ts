/**
 * Registry audit for read tokens (card F4): every registered service is
 * classified by the central `serviceChangesData`, no GET service may write
 * (that would be a bug to report), and a `read` token of an instance admin
 * is refused for every changing service — through the real invoker pipeline,
 * so the refusal proves the guard runs before validation and handler. No
 * handler is ever executed for a changing service; the one pure handler
 * (`diagrams.validate`, no database) doubles as the positive control that
 * only the token access level, not the input, decides.
 */
import { describe, expect, it } from 'vitest';
import { appServices } from '../../../src/server/app.js';
import { serviceChangesData } from '../../../src/server/services/access.js';
import { createInvoker, type PermissionChecker } from '../../../src/server/services/invoke.js';
import { ServiceError } from '../../../src/server/services/errors.js';
import { createRegistry } from '../../../src/server/services/registry.js';
import { diagramsValidateService } from '../../../src/server/services/diagrams/validate.js';
import { makeContext } from './helpers.js';

const registry = createRegistry();
for (const service of appServices) {
  registry.register(service);
}
const services = registry.list();

/** Roles never matter here — the guard must fire regardless, so the audit
 * uses a checker that lets every permission through. */
const allowAll: PermissionChecker = {
  can: async () => true,
};
const invoke = createInvoker(registry, { checker: allowAll });

/** An instance admin and tenant admin holding a `read` API token. */
const readTokenAdmin = makeContext({
  user: {
    id: 'u-root',
    email: 'root@example.com',
    name: 'Root',
    isInstanceAdmin: true,
    tenantRole: 'admin',
  },
  tokenName: 'audit-read',
  tokenAccess: 'read' as const,
});

/** The same principal holding a `full` token behaves as before. */
const fullTokenAdmin = makeContext({
  user: {
    id: 'u-root',
    email: 'root@example.com',
    name: 'Root',
    isInstanceAdmin: true,
    tenantRole: 'admin',
  },
  tokenName: 'audit-full',
  tokenAccess: 'full' as const,
});

describe('read-token registry audit (card F4)', () => {
  it('every service is classified and no GET service writes', () => {
    expect(services.length).toBe(appServices.length);
    const changing = services.filter((service) => serviceChangesData(service));
    const reading = services.filter((service) => !serviceChangesData(service));
    expect(changing.length + reading.length).toBe(services.length);
    // Classification is derived from GET vs. non-GET unless the definition
    // overrides it explicitly; an override in the same direction is redundant.
    const misderived = services.filter((service) => {
      const derived = service.http?.method !== 'GET';
      return service.readOnly !== undefined && !service.readOnly === derived;
    });
    expect(misderived.map((service) => service.name)).toEqual([]);
    // A GET service that writes is a bug (card F4 task 4): the audit names it.
    const getWriters = services
      .filter((service) => service.http?.method === 'GET' && serviceChangesData(service))
      .map((service) => service.name);
    expect(getWriters).toEqual([]);
  });

  it('the explicit read-only marks stay exactly the reviewed set', () => {
    const explicit = services
      .filter((service) => service.readOnly === true)
      .map((service) => service.name)
      .sort();
    expect(explicit).toEqual([
      'backup.validate_restore',
      'diagrams.getOnPage',
      'diagrams.listOnPage',
      'diagrams.validate',
      'pages.getContent',
      'speech.transcribe',
      'transfers.check',
      // card V4: the reading vault agent tools have no HTTP GET to derive
      // the mark from, so they carry it explicitly.
      'vaults.agent_backlinks',
      'vaults.agent_history',
      'vaults.agent_list',
      'vaults.agent_read',
      'vaults.agent_read_version',
      'vaults.agent_search',
      'vaults.agent_tree',
      // card V5 review round 1: the export reads vault data and only
      // materialises a download ticket, like create_backup over backup scope.
      'vaults.export',
      // card V5: the import check is a POST without a GET twin to derive
      // the mark from, but it only reads the staged archive.
      'vaults.import_check',
    ]);
  });

  it('a read token of an instance admin is refused for every changing service', async () => {
    const changing = services.filter((service) => serviceChangesData(service));
    expect(changing.length).toBeGreaterThan(30);
    const failures: string[] = [];
    for (const service of changing) {
      // `{}` is invalid input for every changing service; reaching the
      // validation error would mean the guard did not run first, reaching
      // the handler would execute it. Neither must happen.
      const outcome = await invoke(service.name, readTokenAdmin, {}).then(
        () => 'resolved' as const,
        (err: unknown) =>
          err instanceof ServiceError && err.code === 'token_read_only'
            ? ('token_read_only' as const)
            : (`${(err as Error).name}: ${(err as Error).message}` as string),
      );
      if (outcome !== 'token_read_only') {
        failures.push(`${service.name}: ${outcome}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('the guard runs before the permission layer too (unknown service still 404)', async () => {
    // Ordering sanity: an unknown name is not silently answered read-only.
    await expect(invoke('nope.nope', readTokenAdmin, {})).rejects.toThrow(/Unknown service/);
  });

  it('a full token passes the guard: the pure read-only POST handler runs', async () => {
    // Positive control without a database: diagrams.validate only computes.
    const result = (await invoke(diagramsValidateService.name, fullTokenAdmin, {
      type: 'mermaid',
      source: 'graph TD; A-->B;',
    })) as { valid: boolean };
    expect(result.valid).toBe(true);
  });
});
