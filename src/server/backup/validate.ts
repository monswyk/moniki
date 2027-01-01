/**
 * Runtime validators for restore (card BR2, docs/spec/11 section 7 point 2).
 * The JSON Schemas are the single format definition: they live in
 * `docs/spec/backup-schema/` and are mirrored byte-identically into
 * `src/server/backup/schemas/` because the runtime image ships only `dist/`
 * (see Dockerfile). The parity gate is the describe block "packaged schemas
 * mirror the spec directory" in
 * `tests/server/services/backup/restore-rejections.test.ts`; it fails the
 * gate whenever the two copies drift, so the runtime validation is provably
 * the schema validation the spec demands.
 *
 * `date-time` follows the BR1 test doctrine: the format is annotation-only
 * (no ajv-formats dependency), timestamps are validated where they matter —
 * restore re-derives epoch milliseconds from them and rejects NaN.
 */
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import attachmentsSchema from './schemas/attachments.schema.json' with { type: 'json' };
import booksSchema from './schemas/books.schema.json' with { type: 'json' };
import chaptersSchema from './schemas/chapters.schema.json' with { type: 'json' };
import commentsSchema from './schemas/comments.schema.json' with { type: 'json' };
import groupMembersSchema from './schemas/group_members.schema.json' with { type: 'json' };
import groupsSchema from './schemas/groups.schema.json' with { type: 'json' };
import manifestSchema from './schemas/manifest.schema.json' with { type: 'json' };
import spacesSchema from './schemas/spaces.schema.json' with { type: 'json' };
import pageVersionsSchema from './schemas/page_versions.schema.json' with { type: 'json' };
import pagesSchema from './schemas/pages.schema.json' with { type: 'json' };
import permissionsSchema from './schemas/permissions.schema.json' with { type: 'json' };
import vaultsSchema from './schemas/vaults.schema.json' with { type: 'json' };
import vaultNodesSchema from './schemas/vault_nodes.schema.json' with { type: 'json' };
import vaultFileVersionsSchema from './schemas/vault_file_versions.schema.json' with { type: 'json' };
import vaultLinksSchema from './schemas/vault_links.schema.json' with { type: 'json' };
import vaultSettingsSchema from './schemas/vault_settings.schema.json' with { type: 'json' };
import projectsSchema from './schemas/projects.schema.json' with { type: 'json' };
import tenantMembersSchema from './schemas/tenant_members.schema.json' with { type: 'json' };
import tenantsSchema from './schemas/tenants.schema.json' with { type: 'json' };
import usersSchema from './schemas/users.schema.json' with { type: 'json' };
import type { BackupManifest } from './format.js';

const ajv = new Ajv2020({ strict: true });
// Strict Ajv rejects unknown formats outright; `date-time` stays
// annotation-only here (no ajv-formats dependency, same doctrine as the BR1
// tests). Timestamps are validated where they actually matter: the restore
// layer rejects values the database cannot store (`BackupRowValueError`).
ajv.addFormat('date-time', {
  type: 'string',
  validate: (value: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value),
});

/** The manifest validator (spec 11 section 2.1). */
export const manifestValidator: ValidateFunction = ajv.compile(manifestSchema);

const ENTITY_SCHEMAS: Readonly<Record<string, object>> = {
  tenants: tenantsSchema,
  spaces: spacesSchema,
  projects: projectsSchema,
  books: booksSchema,
  chapters: chaptersSchema,
  pages: pagesSchema,
  page_versions: pageVersionsSchema,
  comments: commentsSchema,
  attachments: attachmentsSchema,
  users: usersSchema,
  tenant_members: tenantMembersSchema,
  groups: groupsSchema,
  group_members: groupMembersSchema,
  permissions: permissionsSchema,
  vaults: vaultsSchema,
  vault_nodes: vaultNodesSchema,
  vault_file_versions: vaultFileVersionsSchema,
  vault_links: vaultLinksSchema,
  vault_settings: vaultSettingsSchema,
};

const entityValidators = new Map<string, ValidateFunction>();

function entityValidator(key: string): ValidateFunction | undefined {
  const cached = entityValidators.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const schema = ENTITY_SCHEMAS[key];
  if (schema === undefined) {
    return undefined;
  }
  const validator = ajv.compile(schema);
  entityValidators.set(key, validator);
  return validator;
}

/** Human-readable one-line list of ajv errors (plain words for the UI,
 * card BR3: "errors from validation shown in plain words"). */
export function ajvErrorLines(error: {
  instancePath: string;
  message?: string;
  params?: Record<string, unknown>;
}): string {
  const where = error.instancePath === '' ? '' : `${error.instancePath}: `;
  return `${where}${error.message ?? 'invalid'}`;
}

export type ManifestParse =
  { ok: true; manifest: BackupManifest } | { ok: false; errors: string[] };

/** Parses and schema-validates the manifest text of an archive. */
export function parseBackupManifest(text: string): ManifestParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['manifest.json is not valid JSON'] };
  }
  if (!manifestValidator(parsed)) {
    return {
      ok: false,
      errors: (manifestValidator.errors ?? []).map(
        (e) => `manifest.json ${ajvErrorLines(e as never)}`,
      ),
    };
  }
  return { ok: true, manifest: parsed as BackupManifest };
}

export type RowValidation =
  { ok: true; row: Record<string, unknown> } | { ok: false; errors: string[] };

/** Validates one parsed NDJSON line of entity `key` against its schema. */
export function validateEntityRow(key: string, value: unknown): RowValidation {
  const validator = entityValidator(key);
  if (validator === undefined) {
    return { ok: false, errors: [`unknown backup entity "${key}"`] };
  }
  if (!validator(value)) {
    return {
      ok: false,
      errors: (validator.errors ?? []).map((e) => `${key} ${ajvErrorLines(e as never)}`),
    };
  }
  return { ok: true, row: value as Record<string, unknown> };
}

/** The entity keys this version can restore (schema set of format_version 1). */
export function restoreEntityKeys(): string[] {
  return Object.keys(ENTITY_SCHEMAS);
}
