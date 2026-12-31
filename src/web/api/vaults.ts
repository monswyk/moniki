/**
 * Vault data layer of the web app (card V7, spec 13): the query/mutation
 * bindings behind the "Vaults" area of the left tree and the vault file
 * viewer. The server contract is the HTTP surface of cards V3/V3b/V5; the
 * messages of failed calls arrive translated (docs/spec/03, docs/spec/07)
 * and are shown as-is.
 */

import { useQuery } from '@tanstack/react-query';
import { api, apiUpload } from './client';

export type VaultRole = 'admin' | 'editor' | 'reader';

/** Write gate of spec 13 §6 on the client side: editors and admins write,
 * readers see a row without "+", rename or drag affordances. */
export function canWriteVault(role: VaultRole): boolean {
  return role !== 'reader';
}

/** Vault admins protect folders and rename vaults (spec 13 §6). */
export function isVaultAdmin(role: VaultRole): boolean {
  return role === 'admin';
}

export interface VaultRow {
  id: string;
  key: string;
  name: string;
  position: number;
  role: VaultRole;
}

export interface VaultListResponse {
  vaults: VaultRow[];
}

/** One row of `vaults.tree` — flat with `parentId`, camelCase. */
export interface VaultNodeRow {
  id: string;
  parentId: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  path: string;
  protected: boolean;
  version: number;
  contentHash: string | null;
  mime: string | null;
  size: number | null;
  updatedAt: number;
}

export interface VaultTreeResponse {
  vault: { id: string; key: string; name: string; position: number };
  nodes: VaultNodeRow[];
}

export interface VaultFileResponse {
  id: string;
  parentId: string | null;
  kind: 'file';
  name: string;
  path: string;
  protected: boolean;
  content: string;
  contentHash: string;
  version: number;
  updatedAt: number;
  /** Display name of the last author (card V8 page bar). */
  updatedBy: string | null;
}

/** Result of `vaults.write_file` — the editor keeps these as its new base. */
export interface VaultWriteResult {
  id: string;
  name: string;
  path: string;
  contentHash: string;
  version: number;
  updatedAt: number;
  coalesced: boolean;
}

export interface VaultNodeResult {
  id: string;
  name?: string;
  path?: string;
  version?: number;
  updatedAt?: number;
}

export const vaultsQueryKey = ['vaults'] as const;

export function vaultTreeQueryKey(vaultId: string): readonly string[] {
  return [...vaultsQueryKey, vaultId, 'tree'] as const;
}

export function vaultFileQueryKey(vaultId: string, nodeId: string): readonly string[] {
  return [...vaultsQueryKey, vaultId, 'file', nodeId] as const;
}

/** The tenant's `vaultsEnabled` switch. `tenantSettings.get` answers for every
 * authenticated member (no 403), so the tree gates the real vault list on it:
 * while the switch is off no `/api/vaults` request happens at all — a failed
 * request would log into the browser console on every page (card V7). Shares
 * the ['tenant-settings'] cache entry of the Settings > Vaults page, so the
 * switch flip invalidates both. */
export const tenantSettingsQueryKey = ['tenant-settings'] as const;

export function useVaultsEnabled() {
  return useQuery({
    queryKey: tenantSettingsQueryKey,
    queryFn: () => api<{ settings: { vaultsEnabled?: boolean } }>('/api/tenant/settings'),
    retry: false,
    staleTime: 30_000,
  });
}

/** The vault list behind the "Vaults" area. A failed load simply hides the
 * area — the tree then looks exactly like before card V7, so a failing
 * request must never retry loudly. */
export function useVaults(enabled = true) {
  return useQuery({
    queryKey: vaultsQueryKey,
    queryFn: () => api<VaultListResponse>('/api/vaults'),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
}

/** Lazy per-vault tree (spec 10 §1): only fetched once the branch is open
 * or the route points into it. */
export function useVaultTree(vaultId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: vaultId === undefined ? ['vaults', 'tree', 'none'] : vaultTreeQueryKey(vaultId),
    queryFn: () => api<VaultTreeResponse>(`/api/vaults/${vaultId}/tree`),
    enabled: enabled && vaultId !== undefined,
    retry: false,
    staleTime: 5_000,
  });
}

/** Content of one vault markdown file for the viewer page. */
/** Single read of one file, outside the query cache: the live channel
 * fetches the adopted text this way so the cache cannot re-baseline the
 * page under the adopt (card V9). */
export function fetchVaultFile(vaultId: string, nodeId: string): Promise<VaultFileResponse> {
  return api<VaultFileResponse>(`/api/vaults/${vaultId}/files/${nodeId}`);
}

export function useVaultFile(vaultId: string | undefined, nodeId: string | undefined) {
  return useQuery({
    queryKey:
      vaultId === undefined || nodeId === undefined
        ? ['vaults', 'file', 'none']
        : vaultFileQueryKey(vaultId, nodeId),
    queryFn: () => fetchVaultFile(vaultId as string, nodeId as string),
    enabled: vaultId !== undefined && nodeId !== undefined,
    retry: false,
    staleTime: 5_000,
  });
}

/** Display name: a markdown file shows without its extension (spec 13 §2 —
 * the user sees a document, the `.md` is storage detail); other kinds keep
 * their extension visible. */
export function vaultDisplayName(node: Pick<VaultNodeRow, 'kind' | 'name'>): string {
  return node.kind === 'file' && node.name.toLowerCase().endsWith('.md')
    ? node.name.slice(0, -3)
    : node.name;
}

/** Write name: files are stored with the `.md` extension; typing it in the
 * inline field is not doubled. */
export function vaultWriteName(name: string): string {
  return name.toLowerCase().endsWith('.md') ? name : `${name}.md`;
}

// --- Mutations (plain calls: VaultTree owns the pending flags, the inline
// error rendering and the invalidation, mirroring the spaces tree) ---------

export function createVault(name: string): Promise<VaultNodeResult> {
  return api<VaultNodeResult>('/api/vaults', { method: 'POST', body: { name } });
}

export function createVaultFolder(
  vaultId: string,
  parentId: string | null,
  name: string,
): Promise<VaultNodeResult> {
  return api<VaultNodeResult>(`/api/vaults/${vaultId}/folders`, {
    method: 'POST',
    body: { parentId, name },
  });
}

export function createVaultFile(
  vaultId: string,
  parentId: string | null,
  name: string,
): Promise<VaultNodeResult> {
  return api<VaultNodeResult>(`/api/vaults/${vaultId}/files`, {
    method: 'POST',
    body: { parentId, name, content: '' },
  });
}

/** Stores markdown content for an existing file (card V8): `baseHash` must be
 * the hash the editor read; a stale hash answers ApiError code
 * `version_conflict` (409) whose `details.changed_by` names the winner. */
export function writeVaultFile(
  vaultId: string,
  parentId: string | null,
  name: string,
  content: string,
  baseHash: string,
): Promise<VaultWriteResult> {
  return api<VaultWriteResult>(`/api/vaults/${vaultId}/files`, {
    method: 'POST',
    body: { parentId, name, content, baseHash },
  });
}

/** Uploads one file into a vault folder as an attachment (card V8: pasted
 * and dropped images). The target folder travels as the `parentId` query
 * parameter (omitted: the vault root); the server keeps the name unique in
 * the folder. */
export function uploadVaultAttachment(
  vaultId: string,
  parentId: string | null,
  file: File,
): Promise<VaultNodeResult> {
  const form = new FormData();
  form.append('file', file);
  const query = parentId === null ? '' : `?parentId=${encodeURIComponent(parentId)}`;
  return apiUpload<VaultNodeResult>(`/api/vaults/${vaultId}/attachments${query}`, form);
}

export function renameVaultNode(
  vaultId: string,
  nodeId: string,
  name: string,
): Promise<VaultNodeResult> {
  return api<VaultNodeResult>(`/api/vaults/${vaultId}/nodes/${nodeId}/rename`, {
    method: 'POST',
    body: { name },
  });
}

export function moveVaultNode(
  vaultId: string,
  nodeId: string,
  targetParentId: string | null,
  targetVaultId?: string,
): Promise<VaultNodeResult> {
  return api<VaultNodeResult>(`/api/vaults/${vaultId}/nodes/${nodeId}/move`, {
    method: 'POST',
    body: targetVaultId === undefined ? { targetParentId } : { targetParentId, targetVaultId },
  });
}

/** Restores a trashed node (card V9: the deleted-while-open banner offers
 * "Restore" when the user may write). Same endpoint the trash panel uses. */
export function restoreVaultNode(vaultId: string, nodeId: string): Promise<unknown> {
  return api(`/api/vaults/${vaultId}/nodes/${nodeId}/trash/restore`, {
    method: 'POST',
    body: {},
  });
}

export function deleteVaultNode(vaultId: string, nodeId: string): Promise<unknown> {
  return api<unknown>(`/api/vaults/${vaultId}/nodes/${nodeId}`, { method: 'DELETE' });
}

export function protectVaultNode(
  vaultId: string,
  nodeId: string,
  isProtected: boolean,
): Promise<VaultNodeResult> {
  return api<VaultNodeResult>(`/api/vaults/${vaultId}/nodes/${nodeId}/protect`, {
    method: 'POST',
    body: { protected: isProtected },
  });
}

// --- V8b: versions, backlinks ---------------------------------------------

/** One stored version of a vault file (`vaults.list_versions`, spec 13 §4). */
export interface VaultVersionMeta {
  version: number;
  authorId: string | null;
  /** Display name of the author; null when the author account is gone. */
  authorName: string | null;
  source: 'ui' | 'mcp' | 'import';
  tokenName: string | null;
  createdAt: number;
}

export interface VaultVersionListResponse {
  versions: VaultVersionMeta[];
}

export interface VaultVersionContent extends VaultVersionMeta {
  content: string;
}

export function vaultVersionsQueryKey(vaultId: string, nodeId: string): readonly string[] {
  return [...vaultsQueryKey, vaultId, 'versions', nodeId] as const;
}

export function vaultBacklinksQueryKey(vaultId: string, nodeId: string): readonly string[] {
  return [...vaultsQueryKey, vaultId, 'backlinks', nodeId] as const;
}

/** Version list of one file, newest first (card V8b "Versions" panel). */
export function useVaultVersions(vaultId: string | undefined, nodeId: string | undefined) {
  return useQuery({
    queryKey:
      vaultId === undefined || nodeId === undefined
        ? ['vaults', 'versions', 'none']
        : vaultVersionsQueryKey(vaultId, nodeId),
    queryFn: () =>
      api<VaultVersionListResponse>(`/api/vaults/${vaultId}/versions?nodeId=${nodeId}`),
    enabled: vaultId !== undefined && nodeId !== undefined,
    retry: false,
    staleTime: 5_000,
  });
}

/** One stored version including its Markdown text, for the diff. */
export function fetchVaultVersion(
  vaultId: string,
  nodeId: string,
  version: number,
): Promise<VaultVersionContent> {
  return api<VaultVersionContent>(`/api/vaults/${vaultId}/versions/${version}?nodeId=${nodeId}`);
}

/** Restore writes a NEW version with the old text (spec 13 §4); a file that
 * changed in the meantime answers 409 `version_conflict` like every write. */
export function restoreVaultVersion(
  vaultId: string,
  nodeId: string,
  version: number,
): Promise<VaultWriteResult> {
  return api<VaultWriteResult>(`/api/vaults/${vaultId}/nodes/${nodeId}/restore`, {
    method: 'POST',
    body: { version },
  });
}

/** Backlink row of `vaults.backlinks`: one live file linking to this node. */
export interface VaultBacklinkRow {
  fileId: string;
  name: string;
  path: string;
  targetPath: string;
  anchor: string | null;
}

/** Files that link to this node (card V8b backlinks section). */
export function useVaultBacklinks(vaultId: string | undefined, nodeId: string | undefined) {
  return useQuery({
    queryKey:
      vaultId === undefined || nodeId === undefined
        ? ['vaults', 'backlinks', 'none']
        : vaultBacklinksQueryKey(vaultId, nodeId),
    queryFn: () =>
      api<{ links: VaultBacklinkRow[] }>(`/api/vaults/${vaultId}/nodes/${nodeId}/backlinks`),
    enabled: vaultId !== undefined && nodeId !== undefined,
    retry: false,
    staleTime: 5_000,
  });
}
