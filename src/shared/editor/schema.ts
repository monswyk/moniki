import { getSchema, type JSONContent } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { coreExtensions } from './extensions.js';

/**
 * Schema access for consumers without a DOM (docs/spec/04 "Editor schema",
 * card 19): the server validates `pages.content_json` with `validateDoc`
 * before storing it, and the tests build documents against the same schema
 * the web editor uses. `getSchema` only assembles node/mark specs, so this
 * module runs in plain Node and in the browser alike.
 */

let cached: Schema | undefined;

/** The Moniki ProseMirror schema, built once from `coreExtensions()`. */
export function getEditorSchema(): Schema {
  cached ??= getSchema(coreExtensions());
  return cached;
}

/** The canonical empty document — what a page carries until its first
 * publish (spec 04: readers see `content_json`; the stored empty page has no
 * blocks at all, which the web view renders as the "No content yet" hint). */
export function emptyDoc(): JSONContent {
  return { type: 'doc', content: [] };
}

/**
 * Throws when `json` is not a document the schema accepts; returns normally
 * otherwise. Unknown node and mark types, malformed content and non-doc
 * roots all fail. A doc with no blocks is the valid empty state (mirrors
 * `emptyDoc()`), so stored drafts keep passing validation.
 */
export function validateDoc(json: unknown): void {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new Error('Editor content must be a JSON object');
  }
  const doc = json as JSONContent;
  if (doc.type !== 'doc') {
    throw new Error(
      `Editor content must have node type "doc", got ${JSON.stringify(doc.type ?? null)}`,
    );
  }
  if (doc.content === undefined || (Array.isArray(doc.content) && doc.content.length === 0)) {
    return;
  }
  try {
    const node = getEditorSchema().nodeFromJSON(doc);
    // check() enforces the content expressions the constructor skipped, so
    // structurally wrong children (a block where a text is required, list
    // items outside a list, …) fail here too.
    node.check();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Editor content is not a valid document: ${message}`);
  }
}
