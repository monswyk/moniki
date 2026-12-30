import { Readable } from 'node:stream';
import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import { newId } from '../../db/util.js';
import { sanitizeFilename } from '../attachments/attachments.js';
import { defineService, type AnyServiceDefinition } from '../define.js';
import { FileTooLargeError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import type { StorageAdapter } from '../../storage/types.js';

/**
 * Custom font combinations (card U10, Fonts.dc.html §Eigene Kombination):
 * uploaded woff2/woff/ttf files or a Google Fonts import, stored server-side
 * under `fonts/<id>/` through the storage adapter — a client never requests
 * anything from a font host.
 *
 * Every row carries a `fonts/<id>/manifest.json` listing its files with the
 * face metadata (role, weight, style, subset, unicode-range) the web needs
 * to generate the @font-face rules; the served CSS family is generated
 * (`moniki-custom-<id>-<role>`) so a custom face can never shadow a built-in
 * one, while `originalFamily` keeps the human name for the tile label.
 *
 * Uploads accept two shapes like the attachment services: named multipart
 * parts over REST (`heading`, `body`, optional `code`) and
 * `{ filename, contentBase64 }` objects for the MCP tool. Each file is
 * capped at FONT_MAX_BYTES and its magic bytes must match its extension, so
 * a mislabelled file never reaches the font pipeline. `rightsConfirmed`
 * must be the literal true — uploading licensed fonts without that answer
 * is a 400, not a silent yes.
 *
 * Google import asks css2 with a modern browser User-Agent (that is what
 * makes Google answer with woff2 URLs), keeps only the latin and latin-ext
 * blocks for weights 400/700 and downloads each URL once. The download
 * happens at import time only; afterwards the instance serves the faces
 * itself from `/api/fonts/<id>/<file>` with immutable caching.
 */

const ID_MAX = 64;
const NAME_MAX = 200; // custom_fonts.name is varchar(200)
const BASE64_LINE = /^[A-Za-z0-9+/]*={0,2}$/;
/** Hard per-file cap of this feature — independent of MAX_UPLOAD_MB. */
export const FONT_MAX_BYTES = 2 * 1024 * 1024;
/** A modern Chrome UA: css2 answers woff2 URLs only to clients that claim
 * woff2 support, an old UA would get ttf/other formats back. */
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const GOOGLE_TIMEOUT_MS = 20_000;

/** Font kinds accepted by upload: magic bytes and the matching extension. */
const FONT_KINDS = [
  { kind: 'woff2', extension: '.woff2', mime: 'font/woff2', format: 'woff2' },
  { kind: 'woff', extension: '.woff', mime: 'font/woff', format: 'woff' },
  { kind: 'ttf', extension: '.ttf', mime: 'font/ttf', format: 'truetype' },
] as const;

type FontKind = (typeof FONT_KINDS)[number]['kind'];

const ROLE_NAMES = ['heading', 'body', 'code'] as const;
type FontRole = (typeof ROLE_NAMES)[number];

/** Reads the format magic of the first bytes; undefined for anything else. */
function detectFontKind(bytes: Buffer): FontKind | undefined {
  if (bytes.length >= 4) {
    if (bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46) {
      if (bytes[3] === 0x32) return 'woff2'; // wOF2
      if (bytes[3] === 0x46) return 'woff'; // wOFF
    }
    if (bytes[0] === 0x00 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
      return 'ttf'; // TrueType glyf outline
    }
    if (bytes.subarray(0, 4).toString('latin1') === 'true') {
      return 'ttf'; // TrueType data table variant
    }
  }
  return undefined;
}

function kindOf(kind: FontKind): (typeof FONT_KINDS)[number] {
  const entry = FONT_KINDS.find((candidate) => candidate.kind === kind);
  if (entry === undefined) {
    throw new Error(`unknown font kind "${kind}"`); // unreachable via detectFontKind
  }
  return entry;
}

/** Extension of a client-supplied file name, lower-cased, or ''. */
function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

/** One accepted upload part: filename + bytes, either as multipart data or
 * as base64 (MCP). Sizes are capped after decoding on both paths. */
const uploadPartSchema = z.union([
  z.object({
    filename: z.string().min(1).max(255),
    mimeType: z.string().max(255).optional(),
    data: z.instanceof(Buffer),
  }),
  z.object({
    filename: z.string().min(1).max(255),
    contentBase64: z.string().regex(BASE64_LINE),
  }),
]);

type UploadPart = z.infer<typeof uploadPartSchema>;

function decodePart(part: UploadPart, field: string): { filename: string; bytes: Buffer } {
  if ('contentBase64' in part) {
    // Cap before decoding: 3 bytes become 4 base64 characters, so a longer
    // string cannot hold an acceptable file (card D3 point 4).
    if (part.contentBase64.length > Math.ceil(FONT_MAX_BYTES / 3) * 4) {
      throw new FileTooLargeError(
        `"${part.filename}" decodes to more than ${FONT_MAX_BYTES} bytes (base64 input of ${part.contentBase64.length} characters)`,
      );
    }
  }
  const bytes = 'data' in part ? part.data : Buffer.from(part.contentBase64, 'base64');
  if (bytes.length === 0) {
    throw new ValidationError([{ path: field, message: 'The file is empty' }]);
  }
  if (bytes.length > FONT_MAX_BYTES) {
    throw new FileTooLargeError();
  }
  const filename = sanitizeFilename(part.filename);
  const detected = detectFontKind(bytes);
  if (detected === undefined) {
    throw new ValidationError([
      {
        path: field,
        message: `"${filename}" is not a woff2, woff or ttf font (magic bytes do not match)`,
      },
    ]);
  }
  if (fileExtension(filename) !== kindOf(detected).extension) {
    throw new ValidationError([
      {
        path: field,
        message: `"${filename}" has the wrong extension for its content (expected ${kindOf(detected).extension})`,
      },
    ]);
  }
  return { filename, bytes };
}

/** One face file of a combination as the manifest stores and the API lists
 * it. `family` is the generated CSS family (what @font-face and the font
 * shorthand use); `originalFamily` is the human-readable source name.
 * `weight` may be a single weight or a range ("100 900") for variable
 * faces, so the web emits `font-weight` verbatim. */
const faceFileSchema = z.object({
  name: z.string(),
  role: z.enum(ROLE_NAMES),
  family: z.string(),
  originalFamily: z.string(),
  weight: z.string(),
  style: z.string(),
  subset: z.string().nullable(),
  unicodeRange: z.string().nullable(),
  mime: z.string(),
  format: z.string(),
  size: z.number().int(),
  url: z.string(),
});

const manifestSchema = z.object({ files: z.array(faceFileSchema.omit({ url: true })) });
type Manifest = z.infer<typeof manifestSchema>;

const customFontSchema = z.object({
  id: z.string(),
  name: z.string(),
  shared: z.boolean(),
  mine: z.boolean(),
  headingFamily: z.string(),
  bodyFamily: z.string(),
  codeFamily: z.string().nullable(),
  headingFile: z.string(),
  bodyFile: z.string(),
  codeFile: z.string().nullable(),
  createdAt: z.number().int(),
  files: z.array(faceFileSchema),
});

type CustomFontJson = z.infer<typeof customFontSchema>;

interface CustomFontRow {
  id: string;
  tenant_id: string;
  owner_user_id: string | null;
  name: string;
  shared: boolean;
  heading_file: string;
  body_file: string;
  code_file: string | null;
  heading_family: string;
  body_family: string;
  code_family: string | null;
  created_at: number | bigint;
}

const idSchema = z.string().min(1).max(ID_MAX);

/** Storage directory of one combination (fits the adapter key shape:
 * `fonts`/id/file, see src/server/storage/types.ts). */
function fontKey(id: string, file: string): string {
  return `fonts/${id}/${file}`;
}

const MANIFEST_FILE = 'manifest.json';

/** Generated CSS family name, unique per row and role. */
function cssFamily(id: string, role: FontRole): string {
  return `moniki-custom-${id}-${role}`;
}

/** Display name of an upload: the heading file's name without extension. */
function derivedName(filename: string): string {
  const base = sanitizeFilename(filename);
  const dot = base.lastIndexOf('.');
  const trimmed = (dot > 0 ? base.slice(0, dot) : base).trim();
  return (trimmed === '' ? 'Custom' : trimmed).slice(0, NAME_MAX);
}

/** The row of the current tenant or NotFound (a foreign id answers 404). */
async function fontRow(
  ctx: Parameters<typeof requireTenantContext>[0],
  tenantId: string,
  id: string,
): Promise<CustomFontRow> {
  const row = (await scoped(ctx.db, tenantId)
    .selectFrom('custom_fonts')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()) as CustomFontRow | undefined;
  if (row === undefined) {
    throw new NotFoundError();
  }
  return row;
}

/** Manifest of a combination; a missing or unreadable manifest yields no
 * files — the row columns still describe the primary faces. */
async function readManifest(storage: StorageAdapter, id: string): Promise<Manifest['files']> {
  try {
    if (!(await storage.exists(fontKey(id, MANIFEST_FILE)))) {
      return [];
    }
    const chunks: Buffer[] = [];
    for await (const chunk of storage.get(fontKey(id, MANIFEST_FILE))) {
      chunks.push(chunk as Buffer);
    }
    const parsed = manifestSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    return parsed.success ? parsed.data.files : [];
  } catch {
    return [];
  }
}

function toJson(row: CustomFontRow, userId: string, files: Manifest['files']): CustomFontJson {
  return {
    id: row.id,
    name: row.name,
    shared: Boolean(row.shared),
    mine: row.owner_user_id === userId,
    headingFamily: row.heading_family,
    bodyFamily: row.body_family,
    codeFamily: row.code_family,
    headingFile: row.heading_file,
    bodyFile: row.body_file,
    codeFile: row.code_file,
    createdAt: Number(row.created_at),
    files: files.map((file) => ({ ...file, url: `/api/fonts/${row.id}/${file.name}` })),
  };
}

async function storeFace(
  storage: StorageAdapter,
  id: string,
  name: string,
  bytes: Buffer,
): Promise<void> {
  await storage.put(fontKey(id, name), bytes);
}

async function writeManifest(storage: StorageAdapter, id: string, files: Manifest['files']) {
  const manifest: Manifest = { files };
  await storage.put(fontKey(id, MANIFEST_FILE), Buffer.from(JSON.stringify(manifest), 'utf8'));
}

/** Upload manifest entry: a single static face of the declared role. */
function uploadFace(
  id: string,
  role: FontRole,
  filename: string,
  bytes: Buffer,
): Manifest['files'][number] {
  const kind = kindOf(detectFontKind(bytes)!);
  return {
    name: `${role}${kind.extension}`,
    role,
    family: cssFamily(id, role),
    originalFamily: derivedName(filename),
    weight: role === 'heading' ? '700' : '400',
    style: 'normal',
    subset: null,
    unicodeRange: null,
    mime: kind.mime,
    format: kind.format,
    size: bytes.length,
  };
}

// ---------------------------------------------------------------------------
// Google Fonts css2 parsing
// ---------------------------------------------------------------------------

const CSS_BLOCK = /\/\*\s*([\w-]+)\s*\*\/\s*@font-face\s*\{([^}]*)\}/g;
const FAMILY_LINE = /font-family:\s*'([^']+)'/;
const WEIGHT_LINE = /font-weight:\s*([\d\s]+)/;
const SRC_URL = /src:\s*url\(([^)\s]+)\)/;
const UNICODE_RANGE = /unicode-range:\s*([^;]+);/;
const SUBSETS_KEEP = new Set(['latin', 'latin-ext']);

/** One kept css2 block: a downloadable woff2 for one family/subset/weight. */
interface GoogleFace {
  family: string;
  subset: string;
  weights: string;
  url: string;
  unicodeRange: string | null;
}

/** Parses a css2 response into the latin/latin-ext blocks of `families`;
 * `weights` is the `font-weight` value verbatim (single weight or range). */
export function parseGoogleCss(css: string, families: ReadonlySet<string>): GoogleFace[] {
  const faces: GoogleFace[] = [];
  for (const match of css.matchAll(CSS_BLOCK)) {
    const subset = match[1]!;
    if (!SUBSETS_KEEP.has(subset)) {
      continue;
    }
    const body = match[2]!;
    const family = FAMILY_LINE.exec(body)?.[1];
    const weights = WEIGHT_LINE.exec(body)?.[1]?.trim();
    const url = SRC_URL.exec(body)?.[1];
    if (family === undefined || weights === undefined || url === undefined) {
      continue;
    }
    if (!families.has(family) || !url.endsWith('.woff2')) {
      continue;
    }
    faces.push({
      family,
      subset,
      weights,
      url,
      unicodeRange: UNICODE_RANGE.exec(body)?.[1]?.trim() ?? null,
    });
  }
  return faces;
}

/** Whether a css2 `font-weight` value (single weight or range) covers w. */
function covers(weights: string, weight: number): boolean {
  const numbers = weights.split(/\s+/).map(Number);
  const min = numbers[0]!;
  const max = numbers.length > 1 ? numbers[1]! : min;
  return min <= weight && weight <= max;
}

/** A family name Google accepts: letters, digits, spaces, dots, hyphens. */
const familyNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 .-]*$/, { message: 'Not a valid Google Fonts family name' });

function googleCssUrl(families: readonly string[]): string {
  const specs = families
    .map((family) => `family=${encodeURIComponent(family)}:wght@400;700`)
    .join('&');
  return `https://fonts.googleapis.com/css2?${specs}&display=swap`;
}

async function fetchBytes(url: string, accept: string): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { 'user-agent': BROWSER_USER_AGENT, accept },
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    });
  } catch {
    throw new ValidationError([
      { path: 'headingFamily', message: 'Google Fonts could not be reached' },
    ]);
  }
  if (!response.ok) {
    throw new ValidationError([
      {
        path: 'headingFamily',
        message:
          accept === 'text/css'
            ? 'Google Fonts does not know these families (or lacks weights 400/700)'
            : 'The Google Fonts download failed',
      },
    ]);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > FONT_MAX_BYTES) {
    throw new FileTooLargeError();
  }
  if (bytes.length === 0) {
    // An empty stylesheet means the families/weights are unknown; an empty
    // download is a broken response — both are readable validation errors.
    throw new ValidationError([
      {
        path: 'headingFamily',
        message:
          accept === 'text/css'
            ? 'Google Fonts does not know these families (or lacks weights 400/700)'
            : 'The Google Fonts download failed',
      },
    ]);
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

export const fontsListService = defineService({
  name: 'fonts.list',
  description:
    'Lists the custom font combinations of the current tenant that the caller may use: own combinations plus combinations shared with the tenant, oldest first. Each entry carries the generated CSS family names and the manifest of face files (name, role, weight, style, subset, unicode-range, URL).',
  input: z.object({}),
  output: z.object({ fonts: z.array(customFontSchema) }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/fonts' },
  mcp: { tool: 'list_custom_fonts' },
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx, 'Listing custom fonts');
    const userId = ctx.user!.id;
    const rows = (await scoped(ctx.db, tenantId)
      .selectFrom('custom_fonts')
      .selectAll()
      .where((eb) => eb.or([eb('owner_user_id', '=', userId), eb('shared', '=', true)]))
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()) as CustomFontRow[];
    const fonts: CustomFontJson[] = [];
    for (const row of rows) {
      fonts.push(toJson(row, userId, await readManifest(ctx.runtime.storage, row.id)));
    }
    return { fonts };
  },
});

export const fontsUploadService = defineService({
  name: 'fonts.upload',
  description:
    'Stores a custom font combination from uploaded files: heading and body are required, code is optional. Accepts named multipart parts or { heading, body, code?, rightsConfirmed } with { filename, contentBase64 } per part. Only woff2/woff/ttf (magic bytes must match the extension) up to 2 MB per file; rightsConfirmed must be true — it states the caller may embed these fonts on the web. The combination belongs to the caller and stays private until shared.',
  input: z.object({
    heading: uploadPartSchema,
    body: uploadPartSchema,
    code: uploadPartSchema.optional(),
    rightsConfirmed: z
      .union([z.boolean(), z.string()])
      .refine((value) => value === true || value === 'true', {
        message: 'Confirming the embedding rights is required',
      }),
  }),
  output: customFontSchema,
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/fonts', multipart: true, multipartNamed: true },
  mcp: { tool: 'upload_custom_font' },
  handler: async (ctx, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Uploading custom fonts');
    const heading = decodePart(input.heading, 'heading');
    const body = decodePart(input.body, 'body');
    const code = input.code === undefined ? undefined : decodePart(input.code, 'code');

    const id = newId();
    const files: Manifest['files'] = [];
    const parts: Array<{ role: FontRole; file: { filename: string; bytes: Buffer } }> = [
      { role: 'heading', file: heading },
      { role: 'body', file: body },
    ];
    if (code !== undefined) {
      parts.push({ role: 'code', file: code });
    }
    for (const { role, file } of parts) {
      const face = uploadFace(id, role, file.filename, file.bytes);
      await storeFace(ctx.runtime.storage, id, face.name, file.bytes);
      files.push(face);
    }
    await writeManifest(ctx.runtime.storage, id, files);

    const fileName = (role: FontRole): string => files.find((file) => file.role === role)!.name;
    await scoped(ctx.db, tenantId)
      .insertInto('custom_fonts', {
        id,
        owner_user_id: ctx.user!.id,
        name: derivedName(heading.filename),
        shared: false,
        heading_file: fileName('heading'),
        body_file: fileName('body'),
        code_file: code === undefined ? null : fileName('code'),
        heading_family: cssFamily(id, 'heading'),
        body_family: cssFamily(id, 'body'),
        code_family: code === undefined ? null : cssFamily(id, 'code'),
        created_at: ctx.now().getTime(),
      })
      .execute();
    const row = await fontRow(ctx, tenantId, id);
    return toJson(row, ctx.user!.id, files);
  },
});

export const fontsImportGoogleService = defineService({
  name: 'fonts.importGoogle',
  description:
    'Imports a font combination from Google Fonts: the server fetches the css2 stylesheet for the heading and body family (weights 400/700, latin and latin-ext subsets), downloads every referenced woff2 once and stores them under this instance. After the import no client ever contacts Google Fonts. The combination belongs to the caller and stays private until shared.',
  input: z.object({ headingFamily: familyNameSchema, bodyFamily: familyNameSchema }),
  output: customFontSchema,
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/fonts/google' },
  mcp: { tool: 'import_google_fonts' },
  handler: async (ctx, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Importing Google Fonts');
    const heading = input.headingFamily;
    const body = input.bodyFamily;
    const roleOfFamily = new Map<string, FontRole[]>();
    for (const [family, role] of [
      [heading, 'heading'],
      [body, 'body'],
    ] as const) {
      const roles = roleOfFamily.get(family) ?? [];
      roles.push(role);
      roleOfFamily.set(family, roles);
    }

    const css = (await fetchBytes(googleCssUrl([...roleOfFamily.keys()]), 'text/css')).toString(
      'utf8',
    );
    const faces = parseGoogleCss(css, new Set(roleOfFamily.keys()));
    if (faces.length === 0) {
      throw new ValidationError([
        {
          path: 'headingFamily',
          message:
            'Google Fonts has no latin or latin-ext woff2 faces for these families at weights 400/700',
        },
      ]);
    }

    const id = newId();
    const files: Manifest['files'] = [];
    // One download per distinct URL; both roles share the stored bytes when
    // the same family was chosen for heading and body.
    const bytesByUrl = new Map<string, Promise<Buffer>>();
    for (const face of faces) {
      // Static css2 responses carry one block per weight (font-weight is a
      // single number); variable responses carry one range block ("100 900")
      // whose single file serves both requested weights.
      const staticWeights = [400, 700].filter((weight) => covers(face.weights, weight));
      if (staticWeights.length === 0) {
        continue;
      }
      const range = face.weights.trim().split(/\s+/).length > 1;
      const entries = range
        ? [{ weight: face.weights, suffix: '' }]
        : staticWeights.map((weight) => ({ weight: String(weight), suffix: `-${weight}` }));
      for (const role of roleOfFamily.get(face.family)!) {
        for (const entry of entries) {
          const name = `${role}${entry.suffix}-${face.subset}.woff2`;
          if (files.some((file) => file.name === name)) {
            continue;
          }
          let bytes = bytesByUrl.get(face.url);
          if (bytes === undefined) {
            bytes = fetchBytes(face.url, 'font/woff2');
            bytesByUrl.set(face.url, bytes);
          }
          const buffer = await bytes;
          await storeFace(ctx.runtime.storage, id, name, buffer);
          files.push({
            name,
            role,
            family: cssFamily(id, role),
            originalFamily: face.family,
            weight: entry.weight,
            style: 'normal',
            subset: face.subset,
            unicodeRange: face.unicodeRange,
            mime: 'font/woff2',
            format: 'woff2',
            size: buffer.length,
          });
        }
      }
    }
    const has = (role: FontRole) =>
      files.some((file) => file.role === role && file.subset === 'latin');
    if (!has('heading') || !has('body')) {
      throw new ValidationError([
        {
          path: 'bodyFamily',
          message: 'Google Fonts did not return latin faces for both families at weights 400/700',
        },
      ]);
    }
    await writeManifest(ctx.runtime.storage, id, files);

    const primary = (role: FontRole) =>
      files.find((file) => file.role === role && file.subset === 'latin')!.name;
    await scoped(ctx.db, tenantId)
      .insertInto('custom_fonts', {
        id,
        owner_user_id: ctx.user!.id,
        name: `${heading} / ${body}`.slice(0, NAME_MAX),
        shared: false,
        heading_file: primary('heading'),
        body_file: primary('body'),
        code_file: null,
        heading_family: cssFamily(id, 'heading'),
        body_family: cssFamily(id, 'body'),
        code_family: null,
        created_at: ctx.now().getTime(),
      })
      .execute();
    const row = await fontRow(ctx, tenantId, id);
    return toJson(row, ctx.user!.id, files);
  },
});

export const fontsShareService = defineService({
  name: 'fonts.share',
  description:
    'Tenant admin: shares a custom font combination with the whole tenant or takes the sharing back. Shared combinations appear in every tenant member font list.',
  input: z.object({ id: idSchema, shared: z.boolean() }),
  output: z.object({ id: z.string(), shared: z.boolean() }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'PUT', path: '/api/fonts/:id/share' },
  mcp: { tool: 'share_custom_font' },
  handler: async (ctx, { id, shared }) => {
    const { tenantId } = requireTenantContext(ctx, 'Sharing custom fonts');
    await fontRow(ctx, tenantId, id);
    await scoped(ctx.db, tenantId)
      .updateTable('custom_fonts')
      .set({ shared })
      .where('id', '=', id)
      .execute();
    return { id, shared };
  },
});

export const fontsDeleteService = defineService({
  name: 'fonts.delete',
  description:
    'Removes a custom font combination: the row and every stored file of the combination including its manifest. Allowed for the owner and for tenant admins. A stored preference pointing at the deleted combination falls back to the default like any unknown id.',
  input: z.object({ id: idSchema }),
  output: z.object({ id: z.string() }),
  permission: { action: 'authenticated' },
  http: { method: 'DELETE', path: '/api/fonts/:id' },
  mcp: { tool: 'delete_custom_font' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Deleting custom fonts');
    const row = await fontRow(ctx, tenantId, id);
    if (row.owner_user_id !== ctx.user!.id && ctx.user!.tenantRole !== 'admin') {
      throw new ForbiddenError();
    }
    await scoped(ctx.db, tenantId).deleteFrom('custom_fonts').where('id', '=', id).execute();
    const names = new Set<string>([row.heading_file, row.body_file]);
    if (row.code_file !== null) {
      names.add(row.code_file);
    }
    for (const file of await readManifest(ctx.runtime.storage, id)) {
      names.add(file.name);
    }
    for (const name of names) {
      await ctx.runtime.storage.delete(fontKey(id, name));
    }
    await ctx.runtime.storage.delete(fontKey(id, MANIFEST_FILE));
    return { id };
  },
});

export const fontsFileService = defineService({
  name: 'fonts.file',
  description:
    'Serves one stored file of a custom font combination: over HTTP with its font Content-Type and immutable public caching, over MCP as the file bytes in base64. Only the owner, tenant members for shared combinations and tenant admins reach the bytes; everything else answers 404.',
  input: z.object({ id: idSchema, file: z.string().min(1).max(120) }),
  output: z.object({
    file: z.string(),
    mime: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    stream: z.custom<Readable>().optional(),
    /** Set for MCP calls: base64 of the file (card D3 point 3). */
    content: z.string().optional(),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/fonts/:id/:file', stream: true },
  mcp: { tool: 'get_font_file' },
  handler: async (ctx, { id, file }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading custom font files');
    const row = await fontRow(ctx, tenantId, id);
    // Boolean(): better-sqlite3 hands 0/1 for boolean columns, so a bare
    // `=== true` would hide shared rows on that dialect (card t_11b727d5).
    const visible = row.owner_user_id === ctx.user!.id || Boolean(row.shared);
    if (!visible) {
      // A private combination of someone else does not exist for this caller.
      throw new NotFoundError();
    }
    const files = await readManifest(ctx.runtime.storage, id);
    const entry = files.find((candidate) => candidate.name === file);
    if (entry === undefined) {
      throw new NotFoundError();
    }
    if (!(await ctx.runtime.storage.exists(fontKey(id, entry.name)))) {
      throw new NotFoundError();
    }
    if (ctx.source === 'mcp') {
      if (entry.size > ctx.runtime.maxUploadBytes) {
        throw new FileTooLargeError(
          `"${entry.name}" is ${entry.size} bytes; the limit is ${ctx.runtime.maxUploadBytes} bytes`,
        );
      }
      const chunks: Buffer[] = [];
      for await (const chunk of ctx.runtime.storage.get(fontKey(id, entry.name))) {
        chunks.push(chunk as Buffer);
      }
      return {
        file: entry.name,
        mime: entry.mime,
        content: Buffer.concat(chunks).toString('base64'),
      };
    }
    return {
      file: entry.name,
      mime: entry.mime,
      headers: {
        'content-type': entry.mime,
        'cache-control': 'public, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-length': String(entry.size),
      },
      stream: ctx.runtime.storage.get(fontKey(id, entry.name)),
    };
  },
});

export const fontsCssService = defineService({
  name: 'fonts.css',
  description:
    'Returns the complete @font-face stylesheet for one custom font combination as a { css } string: one rule per stored file with the generated family name, weight, style and unicode-range. Only the owner, tenant members for shared combinations and tenant admins reach it; everything else answers 404.',
  input: z.object({ id: idSchema }),
  output: z.object({ css: z.string() }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/fonts/css/:id' },
  mcp: { tool: 'get_custom_font_css' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading custom font CSS');
    const row = await fontRow(ctx, tenantId, id);
    // Boolean(): better-sqlite3 hands 0/1 for boolean columns, so a bare
    // `=== true` would hide shared rows on that dialect (card t_11b727d5).
    const visible = row.owner_user_id === ctx.user!.id || Boolean(row.shared);
    if (!visible) {
      throw new NotFoundError();
    }
    const files = await readManifest(ctx.runtime.storage, id);
    const css = files
      .map((file) => {
        const lines = [
          `@font-face {`,
          `  font-family: '${file.family}';`,
          `  src: url('/api/fonts/${id}/${file.name}') format('${file.format}');`,
          `  font-weight: ${file.weight};`,
          `  font-style: ${file.style};`,
        ];
        if (file.unicodeRange !== null) {
          lines.push(`  unicode-range: ${file.unicodeRange};`);
        }
        lines.push('}');
        return lines.join('\n');
      })
      .join('\n');
    return { css };
  },
});

/** Custom font services registered with every instance (card U10). */
export const fontServices: readonly AnyServiceDefinition[] = [
  fontsListService,
  fontsUploadService,
  fontsImportGoogleService,
  fontsShareService,
  fontsDeleteService,
  fontsFileService,
  fontsCssService,
];
