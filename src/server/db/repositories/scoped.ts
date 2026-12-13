import {
  type DeleteResult,
  type InsertObject,
  type Kysely,
  type DeleteQueryBuilder,
  type SelectQueryBuilder,
  type UpdateQueryBuilder,
  type UpdateResult,
} from 'kysely';
import type { Database } from '../schema.js';

/**
 * Tables that carry `tenant_id` and therefore must never be queried without a
 * tenant filter. `tenants` and `users` are instance-level (docs/spec/03) and
 * are deliberately excluded.
 */
export type TenantScopedTable = {
  [K in keyof Database]: Database[K] extends { tenant_id: string } ? K : never;
}[keyof Database] &
  string;

/** Insert values for a scoped table; `tenant_id` is optional and defaulted. */
export type ScopedInsertValues<T extends TenantScopedTable> = Omit<
  InsertObject<Database, T & keyof Database>,
  'tenant_id'
> & {
  tenant_id?: string;
};

// Kysely's overloaded `where` cannot resolve against a deferred generic table
// alias, so the generic helpers below pass through a concretely typed `any`
// builder for the single filter call. The escape hatch is confined to these
// three one-liners; callers still see fully typed builders for everything
// they chain afterwards.
type AnySelect = SelectQueryBuilder<any, any, any>;
type AnyUpdate = UpdateQueryBuilder<any, any, any, any>;
type AnyDelete = DeleteQueryBuilder<any, any, any>;

/**
 * Tenant boundary for all database access. Every helper returns a Kysely
 * builder that is hard-wired to `tenant_id = tenantId`: selects, updates and
 * deletes can never read or touch rows of another tenant, and inserts are
 * stamped with the bound tenant (a foreign `tenant_id` throws).
 *
 * All access to tenant-scoped data must go through this helper — no direct
 * `db.selectFrom(...)` on tenant tables anywhere else (docs/spec/02, rule g).
 */
export function scoped(db: Kysely<Database>, tenantId: string) {
  return {
    /** Selects from `table`, hard-filtered to the bound tenant. */
    selectFrom<T extends TenantScopedTable>(table: T): SelectQueryBuilder<Database, T, {}> {
      return (db.selectFrom(table) as unknown as AnySelect).where(
        'tenant_id',
        '=',
        tenantId,
      ) as unknown as SelectQueryBuilder<Database, T, {}>;
    },

    /** Inserts into `table` for the bound tenant; foreign tenant_id throws. */
    insertInto<T extends TenantScopedTable>(table: T, values: ScopedInsertValues<T>) {
      const requestedTenant = (values as { tenant_id?: string }).tenant_id;
      if (requestedTenant !== undefined && requestedTenant !== tenantId) {
        throw new Error(
          `tenant mismatch: cannot write into "${table}" with tenant_id "${requestedTenant}" from tenant "${tenantId}"`,
        );
      }
      const stamped = { ...values, tenant_id: tenantId } as InsertObject<
        Database,
        T & keyof Database
      >;
      return db.insertInto(table).values(stamped);
    },

    /** Updates rows of `table`, hard-filtered to the bound tenant. */
    updateTable<T extends TenantScopedTable>(
      table: T,
    ): UpdateQueryBuilder<Database, T, T, UpdateResult> {
      return (db.updateTable(table) as unknown as AnyUpdate).where(
        'tenant_id',
        '=',
        tenantId,
      ) as unknown as UpdateQueryBuilder<Database, T, T, UpdateResult>;
    },

    /** Deletes rows of `table`, hard-filtered to the bound tenant. */
    deleteFrom<T extends TenantScopedTable>(
      table: T,
    ): DeleteQueryBuilder<Database, T, DeleteResult> {
      return (db.deleteFrom(table) as unknown as AnyDelete).where(
        'tenant_id',
        '=',
        tenantId,
      ) as unknown as DeleteQueryBuilder<Database, T, DeleteResult>;
    },
  };
}
