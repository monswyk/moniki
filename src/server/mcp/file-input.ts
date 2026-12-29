import { copyFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ServiceRuntime } from '../services/define.js';
import { FileTooLargeError, ValidationError } from '../services/errors.js';
import { SCOPE_TYPES } from '../backup/format.js';

/**
 * File-input adapters for MCP tools whose service consumes a multipart
 * upload (card D3 point 4). MCP cannot carry multipart bodies, so these
 * tools accept a JSON form instead — `{ filename, mimeType, dataBase64 }`
 * for any archive, or `{ backupFile }` naming a file already materialised
 * under `DATA_DIR/backups` (the "existing MCP path": archives produced by
 * `create_backup`). The adapter writes a temporary file in the exact shape
 * the service's `multipartToTemp` input expects, and the route deletes the
 * temporary directory after the call no matter how it ended.
 *
 * The size cap (`runtime.restoreMaxBytes`) is checked on the encoded length
 * before decoding, so an oversized archive never allocates its buffers.
 */

/** A converted tool call: the service input plus the temporary directory
 * the route must remove afterwards (null when nothing was materialised). */
export interface ConvertedToolCall {
  input: Record<string, unknown>;
  tempDir: string | null;
}

export interface McpFileInputAdapter {
  /** Replaces the service input schema in `tools/list` so the client sees
   * the base64 form (card D3 point 4). */
  inputSchema: Tool['inputSchema'];
  toServiceInput(
    args: Record<string, unknown>,
    runtime: ServiceRuntime,
  ): Promise<ConvertedToolCall>;
}

const BASE64_FORM = /^[A-Za-z0-9+/]*={0,2}$/;

const restoreArchiveSchema = {
  type: 'object',
  properties: {
    file: {
      description: 'The archive: base64 content, or a file name under DATA_DIR/backups.',
      anyOf: [
        {
          type: 'object',
          properties: {
            filename: { type: 'string', minLength: 1, maxLength: 255 },
            mimeType: { type: 'string', maxLength: 255 },
            dataBase64: { type: 'string', minLength: 1 },
          },
          required: ['filename', 'dataBase64'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            backupFile: {
              type: 'string',
              minLength: 1,
              maxLength: 255,
              description: 'Name of one file directly inside DATA_DIR/backups.',
            },
          },
          required: ['backupFile'],
          additionalProperties: false,
        },
      ],
    },
    scope_type: { type: 'string', enum: [...SCOPE_TYPES] },
    scope_id: { type: 'string', minLength: 1, maxLength: 64 },
  },
  required: ['file', 'scope_type'],
  additionalProperties: false,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, path: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new ValidationError([{ path, message: `must be a string of 1-${max} characters` }]);
  }
  return value;
}

/** The service takes ownership of the temp file (it renames or deletes it);
 * the returned directory is removed by the route in every case. */
async function newTempDir(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'moniki-mcp-upload-'));
  return { dir, path: join(dir, 'upload.bin') };
}

/** Materialises one `file` argument (base64 or an existing backups file)
 * into the exact shape `multipartToTemp` services expect. Shared by the
 * restore adapter (card BR2) and the vault archive adapters (card V5); the
 * cap is the backup/restore upload limit `runtime.restoreMaxBytes`. */
async function materializeUpload(
  fileArg: unknown,
  runtime: ServiceRuntime,
): Promise<{ filename: string; mimeType: string; path: string; bytes: number; tempDir: string }> {
  if (!isRecord(fileArg)) {
    throw new ValidationError([
      { path: 'file', message: 'expected { filename, mimeType, dataBase64 } or { backupFile }' },
    ]);
  }
  let filename: string;
  let mimeType: string;
  let bytes: number;
  let tempDir: string;
  let tempPath: string;

  if ('dataBase64' in fileArg) {
    filename = requireString(fileArg.filename, 'file.filename', 255);
    const encoded = requireString(fileArg.dataBase64, 'file.dataBase64', 512 * 1024 * 1024);
    if (!BASE64_FORM.test(encoded) || encoded.length % 4 !== 0) {
      throw new ValidationError([{ path: 'file.dataBase64', message: 'not valid base64' }]);
    }
    const maxBytes = runtime.restoreMaxBytes;
    // Cap on the encoded size before decoding (3 bytes -> 4 characters).
    if (encoded.length > Math.ceil(maxBytes / 3) * 4) {
      throw new FileTooLargeError(
        `"${filename}" decodes to more than ${maxBytes} bytes (base64 input of ${encoded.length} characters)`,
      );
    }
    const buffer = Buffer.from(encoded, 'base64');
    if (buffer.length > maxBytes) {
      throw new FileTooLargeError(
        `"${filename}" is ${buffer.length} bytes; the limit is ${maxBytes} bytes`,
      );
    }
    const temp = await newTempDir();
    tempDir = temp.dir;
    tempPath = temp.path;
    await writeFile(tempPath, buffer, { mode: 0o600 });
    bytes = buffer.length;
    mimeType =
      typeof fileArg.mimeType === 'string' && fileArg.mimeType.length <= 255
        ? fileArg.mimeType
        : 'application/zip';
  } else if ('backupFile' in fileArg) {
    const requested = requireString(fileArg.backupFile, 'file.backupFile', 255);
    const name = basename(requested);
    const root = resolve(runtime.dataDir, 'backups');
    const target = resolve(root, name);
    if (name !== requested || !target.startsWith(root + sep)) {
      throw new ValidationError([
        {
          path: 'file.backupFile',
          message: 'must name one file directly inside DATA_DIR/backups',
        },
      ]);
    }
    const info = await stat(target).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new ValidationError([
        { path: 'file.backupFile', message: `"${name}" is not a file under DATA_DIR/backups` },
      ]);
    }
    if (info.size > runtime.restoreMaxBytes) {
      throw new FileTooLargeError(
        `"${name}" is ${info.size} bytes; the limit is ${runtime.restoreMaxBytes} bytes`,
      );
    }
    const temp = await newTempDir();
    tempDir = temp.dir;
    tempPath = temp.path;
    await copyFile(target, tempPath);
    filename = name;
    mimeType = 'application/zip';
    bytes = info.size;
  } else {
    throw new ValidationError([
      {
        path: 'file',
        message: 'expected dataBase64 or backupFile — got neither',
      },
    ]);
  }

  return { filename, mimeType, path: tempPath, bytes, tempDir };
}

const restoreArchiveAdapter: McpFileInputAdapter = {
  inputSchema: restoreArchiveSchema as unknown as Tool['inputSchema'],
  async toServiceInput(args, runtime) {
    const scopeType = requireString(args.scope_type, 'scope_type', 20);
    if (!(SCOPE_TYPES as readonly string[]).includes(scopeType)) {
      throw new ValidationError([{ path: 'scope_type', message: 'unknown scope type' }]);
    }
    const scopeId =
      args.scope_id === undefined || args.scope_id === null
        ? undefined
        : requireString(args.scope_id, 'scope_id', 64);
    const upload = await materializeUpload(args.file, runtime);
    return {
      input: {
        file: {
          filename: upload.filename,
          mimeType: upload.mimeType,
          path: upload.path,
          bytes: upload.bytes,
        },
        scope_type: scopeType,
        ...(scopeId !== undefined ? { scope_id: scopeId } : {}),
      },
      tempDir: upload.tempDir,
    };
  },
};

/** Vault archive uploads (card V5): the same `file` form as restore —
 * deliberately without the multipart scope fields, which only exist for the
 * REST scope_target and are never forwarded here (card V5 review round 1) —
 * plus the free string fields vaultId/folderPath/conflict/name per tool. */
const { file: archiveFileProperty } = restoreArchiveSchema.properties;
function vaultArchiveSchema(extra: Record<string, unknown>) {
  return {
    type: 'object',
    properties: {
      file: archiveFileProperty,
      ...extra,
    },
    required: ['file'],
    additionalProperties: false,
  } as const;
}

/** Free-text optional string fields passed through unchanged. */
const vaultArchiveFields = {
  vaultId: { type: 'string', minLength: 1, maxLength: 64 },
  folderPath: { type: 'string', maxLength: 1000 },
  conflict: { type: 'string', enum: ['skip', 'replace', 'keep-both'] },
  name: { type: 'string', minLength: 1, maxLength: 200 },
} as const;

function vaultArchiveAdapter(
  fieldNames: readonly (keyof typeof vaultArchiveFields)[],
): McpFileInputAdapter {
  const extra = Object.fromEntries(fieldNames.map((f) => [f, vaultArchiveFields[f]]));
  return {
    inputSchema: vaultArchiveSchema(extra) as unknown as Tool['inputSchema'],
    async toServiceInput(args, runtime) {
      const upload = await materializeUpload(args.file, runtime);
      const forwarded: Record<string, unknown> = {};
      for (const field of fieldNames) {
        const value = args[field];
        if (typeof value === 'string' && value.length > 0) {
          forwarded[field] = value;
        }
      }
      return {
        input: {
          file: {
            filename: upload.filename,
            mimeType: upload.mimeType,
            path: upload.path,
            bytes: upload.bytes,
          },
          ...forwarded,
        },
        tempDir: upload.tempDir,
      };
    },
  };
}

/**
 * Adapters by dotted service name. The MCP coverage test asserts that every
 * key here names an existing service with a tool, so a renamed service
 * cannot leave a dead adapter behind.
 */
export const mcpFileInputAdapters: Readonly<Record<string, McpFileInputAdapter>> = {
  'backup.validate_restore': restoreArchiveAdapter,
  'vaults.import_check': vaultArchiveAdapter(['vaultId', 'folderPath', 'conflict']),
  'vaults.import': vaultArchiveAdapter(['vaultId', 'folderPath', 'conflict', 'name']),
};

/** Safety net used by the route; never throws. */
export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
