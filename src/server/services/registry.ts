import type { AnyServiceDefinition, ServiceDefinition } from './define.js';

/** Name-keyed collection of services with duplicate guards for every address
 * a service can be reached by: name, MCP tool and HTTP method+path. */
export interface ServiceRegistry {
  /** Accepts precisely-typed definitions; generics are erased at storage. */
  register<TInput, TOutput>(def: ServiceDefinition<TInput, TOutput>): void;
  get(name: string): AnyServiceDefinition | undefined;
  /** All services in registration order. */
  list(): readonly AnyServiceDefinition[];
}

export function createRegistry(): ServiceRegistry {
  const byName = new Map<string, AnyServiceDefinition>();
  const toolOwner = new Map<string, string>();
  const routeOwner = new Map<string, string>();

  return {
    register(def) {
      const existing = byName.get(def.name);
      if (existing) {
        throw new Error(`Service "${def.name}" is already registered`);
      }
      if (def.mcp !== false) {
        const owner = toolOwner.get(def.mcp.tool);
        if (owner) {
          throw new Error(
            `MCP tool "${def.mcp.tool}" is already used by service "${owner}" (new service "${def.name}")`,
          );
        }
        toolOwner.set(def.mcp.tool, def.name);
      }
      if (def.http) {
        const routeKey = `${def.http.method} ${def.http.path}`;
        const owner = routeOwner.get(routeKey);
        if (owner) {
          throw new Error(
            `HTTP route "${routeKey}" is already used by service "${owner}" (new service "${def.name}")`,
          );
        }
        routeOwner.set(routeKey, def.name);
      }
      // The generic parameters are erased for storage: the pipeline only ever
      // pairs a definition's own input schema with its own handler, so the
      // heterogeneous map stays sound. This is the single sanctioned cast.
      byName.set(def.name, def as AnyServiceDefinition);
    },
    get(name) {
      return byName.get(name);
    },
    list() {
      return [...byName.values()];
    },
  };
}
