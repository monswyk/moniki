/**
 * Vault Markdown library (spec 13 §3, card V2).
 *
 * Splits a Markdown file into frontmatter + block segments with exact
 * source ranges, converts the constructs Moniki understands into an
 * editor-compatible node model and writes edits back so that every block
 * the user did not change stays byte for byte identical. Frontmatter
 * survives untouched (opaque raw, editable key list); anything else that
 * cannot be modelled safely stays a `raw` source block (V-E6).
 *
 * Runs in browser and server; no DOM, no framework, no editor imports.
 * Parsing uses mdast-util-from-markdown plus the micromark GFM extensions
 * for tables, task-list items, strikethrough and footnotes (all MIT).
 */
export { parseVaultMarkdown, profileStyle } from './parse.js';
export { frontmatterRegions, serializeVaultMarkdown } from './serialize.js';
export { renderNode } from './render.js';
export { canonical } from './utils.js';
export {
  VAULT_CONFLICT_BEGIN,
  VAULT_CONFLICT_END,
  changedVaultBlocks,
  countVaultConflicts,
  findVaultConflicts,
  mergeVaultText,
  parseVaultConflictEndMarker,
  resolveVaultConflict,
  vaultConflictEndMarker,
} from './merge.js';
export type { VaultConflictSpan, VaultMergeResult } from './merge.js';
export type {
  VaultBlock,
  VaultBlockNode,
  VaultEditedDoc,
  VaultFrontmatter,
  VaultFrontmatterLine,
  VaultInline,
  VaultInlineNode,
  VaultListItemNode,
  VaultPropertyList,
  VaultPropertyValue,
  VaultSegments,
  VaultSourceDoc,
  VaultStyle,
  VaultMark,
  VaultTextRun,
} from './types.js';
