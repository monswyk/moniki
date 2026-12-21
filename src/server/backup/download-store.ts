/**
 * One-shot download tokens for the MCP materialised backups
 * (docs/spec/11-backup-restore.md section 10). An MCP `create_backup` cannot
 * return binary content, so it writes the archive under `<dataDir>/backups/`
 * and hands back a single-use URL; this module is the server-side receipt
 * list. Entries live only in this process — a restart simply invalidates the
 * pending links, which the spec accepts for the MCP path.
 */
import { randomBytes } from 'node:crypto';

/** How long a materialised download stays claimable. */
const TTL_MS = 60 * 60 * 1000;

interface DownloadTicket {
  /** Absolute path of the materialised archive. */
  path: string;
  /** The caller `backup.download` must present again. */
  userId: string;
  expiresAt: number;
}

const tickets = new Map<string, DownloadTicket>();

/** Registers one archive for download and returns its one-shot ticket. */
export function registerBackupDownload(
  path: string,
  userId: string,
  now: number,
): { token: string; expiresAt: number } {
  sweepExpired(now);
  const token = randomBytes(32).toString('hex');
  const expiresAt = now + TTL_MS;
  tickets.set(token, { path, userId, expiresAt });
  return { token, expiresAt };
}

/**
 * Claims a ticket: it must exist, be unexpired and belong to the caller, and
 * it is consumed here so a second call can never succeed.
 */
export function claimBackupDownload(
  token: string,
  userId: string,
  now: number,
): DownloadTicket | undefined {
  const ticket = tickets.get(token);
  if (ticket === undefined) {
    return undefined;
  }
  tickets.delete(token);
  if (ticket.expiresAt <= now || ticket.userId !== userId) {
    return undefined;
  }
  return ticket;
}

/** Drops expired tickets; runs on every registration. */
function sweepExpired(now: number): void {
  for (const [token, ticket] of tickets) {
    if (ticket.expiresAt <= now) {
      tickets.delete(token);
    }
  }
}
