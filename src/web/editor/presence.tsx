// Presence UI (card 24): the connection line and the avatar row of the edit
// header, exactly the two blocks Editor.dc.html shows left of «Fertig».
import { useTranslation } from 'react-i18next';
import type { JSX } from 'react';
import { initials, presenceSlotClass, type CollabPeer, type ConnectionState } from './collab';

export function ConnectionIndicator({ status }: { status: ConnectionState }): JSX.Element {
  const { t } = useTranslation(['editor', 'common']);
  // Literal keys (i18n gate); the offline line spells out what happens to
  // changes while disconnected (spec 04).
  const labels: Record<ConnectionState, string> = {
    connected: t('editor:stateConnected'),
    connecting: t('editor:stateConnecting'),
    offline: t('editor:stateOffline'),
  };
  const dotClass =
    status === 'connected'
      ? 'page-edit-status__dot'
      : `page-edit-status__dot page-edit-status__dot--${status}`;
  return (
    <span className="page-edit-status" data-testid="connection-state">
      <span className={dotClass} aria-hidden="true" />
      {labels[status]}
    </span>
  );
}

export function PresenceAvatars({ peers }: { peers: CollabPeer[] }): JSX.Element | null {
  if (peers.length === 0) return null;
  return (
    <div className="presence-avatars" data-testid="presence-avatars">
      {peers.map((peer) => (
        <span
          key={peer.id}
          className={`presence-avatar ${presenceSlotClass(peer.slot)}`}
          title={peer.name}
        >
          {initials(peer.name)}
        </span>
      ))}
    </div>
  );
}
