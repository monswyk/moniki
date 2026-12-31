import { api } from './client.js';

/**
 * Card V10: the transfer trio (docs/spec/13 §10). `check` answers what the
 * copy or move would lose or change, `transfer` performs it, and `undo`
 * reverses a finished transfer while the web toast's 10 s window is open.
 * The payloads mirror src/server/services/transfers.ts.
 */

export type TransferSource =
  { kind: 'page'; id: string } | { kind: 'vaultFile'; vaultId: string; nodeId: string };

export type TransferTarget =
  | { kind: 'wiki'; bookId?: string; chapterId?: string; pageId?: string }
  | { kind: 'vault'; vaultId: string; folderId?: string | null };

export const NOTE_CODES = [
  'comments',
  'inlineComments',
  'versionsKept',
  'permissionsKept',
  'columnsStacked',
  'mergedCells',
  'imagesCopied',
  'attachmentsCopied',
  'pageLinksKept',
  'frontmatterDropped',
  'rawAsCode',
  'vaultLinksKept',
  'historyLeftBehind',
  'linksUnresolved',
] as const;

export type TransferNoteCode = (typeof NOTE_CODES)[number];

export interface TransferCheck {
  direction: 'pageToVault' | 'vaultToWiki';
  sourceTitle: string;
  targetTitle: string;
  suggestedName: string;
  hasSubPages: boolean;
  canMove: boolean;
  notes: { code: TransferNoteCode; count?: number }[];
}

export interface TransferUndo {
  createdIds: string[];
  trashed: {
    kind: 'page' | 'vaultNode';
    vaultId: string | null;
    ids: string[];
    deletedAt: number;
  } | null;
}

export interface TransferResult {
  kind: 'vaultNode' | 'page';
  id: string;
  name: string;
  route: string;
  vaultId: string | null;
  moved: boolean;
  undo: TransferUndo;
}

export async function transfersCheck(input: {
  source: TransferSource;
  target: TransferTarget;
}): Promise<TransferCheck> {
  return api<TransferCheck>('/api/transfers/check', { method: 'POST', body: input });
}

export async function transfersTransfer(input: {
  source: TransferSource;
  target: TransferTarget;
  mode: 'copy' | 'move';
  includeSubPages?: boolean;
}): Promise<TransferResult> {
  return api<TransferResult>('/api/transfers', { method: 'POST', body: input });
}

export async function transfersUndo(undo: TransferUndo): Promise<void> {
  await api<{ undone: true }>('/api/transfers/undo', { method: 'POST', body: undo });
}
