import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { usePage, useVersion, useVersionDiff, useVersionsPage } from '../api/queries';
import { blockText, type BlockChange } from '../../shared/editor/diff';
import { buildDiffParam, parseStoredContent } from './versions-state';

/**
 * Diff view of the versions UI — Versions.dc.html is the binding screen:
 * h1 "Compare A with B", the summary stats row, the two version selects and
 * the 76ch article of marked blocks. Added blocks are green (success pair),
 * removed red (removed pair), changed carry a neutral border with the
 * inline word diff in <del>/<ins>; every row label is also a word, so the
 * kinds stay distinguishable without color. Unchanged blocks are collapsed
 * into "n unchanged blocks hidden" strips that expand to the real blocks
 * (the server collapses them to a count; the content itself is identical in
 * both documents, so the `to` document provides the expanded text).
 */

type StreamRow =
  { kind: 'gap'; start: number; count: number } | { kind: 'change'; change: BlockChange };

/** One rendered entry with its position in the `to` document; removed rows
 * sit between their from-side predecessor's target and the next block. */
interface StreamEntry {
  target: number;
  change: BlockChange;
}

function streamEntries(changes: BlockChange[]): StreamEntry[] {
  const pairs = changes
    .filter(
      (c): c is Extract<BlockChange, { kind: 'changed' | 'moved' }> =>
        c.kind === 'changed' || c.kind === 'moved',
    )
    .map((c) => ({ from: c.from, to: c.to }));
  return changes
    .map((change): StreamEntry => {
      if (change.kind === 'added') {
        return { target: change.index, change };
      }
      if (change.kind === 'removed') {
        let previous = -1;
        for (const pair of pairs) {
          if (pair.from < change.index && pair.to > previous) previous = pair.to;
        }
        return { target: previous + 0.5, change };
      }
      return { target: change.to, change };
    })
    .sort((a, b) => a.target - b.target);
}

/** Interleave the changes with the collapsed-unchanged gap rows (the sum of
 * all gaps equals the server's `unchanged` count). */
function buildStream(changes: BlockChange[], toBlockCount: number): StreamRow[] {
  const rows: StreamRow[] = [];
  let previousTarget = -1;
  for (const entry of streamEntries(changes)) {
    if (Number.isInteger(entry.target)) {
      if (entry.target > previousTarget + 1) {
        rows.push({
          kind: 'gap',
          start: previousTarget + 1,
          count: entry.target - previousTarget - 1,
        });
      }
      previousTarget = entry.target;
    }
    rows.push({ kind: 'change', change: entry.change });
  }
  const tail = toBlockCount - previousTarget - 1;
  if (tail > 0) {
    rows.push({ kind: 'gap', start: previousTarget + 1, count: tail });
  }
  return rows;
}

export function DiffView({
  pageId,
  from,
  to,
}: {
  pageId: string;
  from: number;
  to: number | 'live';
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const page = usePage(pageId);
  const detail = useVersion(pageId, to === 'live' ? undefined : to);
  const diff = useVersionDiff(pageId, from, to);
  const versions = useVersionsPage(pageId);

  const toBlocks = useMemo(
    () =>
      parseStoredContent(
        to === 'live' ? (page.data?.contentJson ?? null) : (detail.data?.contentJson ?? null),
      ).content ?? [],
    [to, page.data?.contentJson, detail.data?.contentJson],
  );

  const [openGaps, setOpenGaps] = useState<Set<number>>(new Set());
  const toggleGap = (start: number): void =>
    setOpenGaps((prev) => {
      const next = new Set(prev);
      if (next.has(start)) next.delete(start);
      else next.add(start);
      return next;
    });

  const latestVersion = versions.data?.pages[0]?.items[0]?.version;
  const unpublished =
    page.data !== undefined && page.data.status === 'draft' && (page.data.contentJson ?? '') !== '';

  const sideLabel = (side: number | 'live'): string =>
    typeof side === 'number'
      ? t('history:versionTitle', { version: side })
      : unpublished
        ? t('history:unpublishedEntry')
        : t('history:liveWord');

  const goToDiff = (nextFrom: number, nextTo: number | 'live'): void => {
    if (typeof nextTo === 'number') {
      if (nextTo === nextFrom) {
        navigate(`${location.pathname}?version=${nextFrom}`);
        return;
      }
      const [older, newer] = nextTo < nextFrom ? [nextTo, nextFrom] : [nextFrom, nextTo];
      navigate(`${location.pathname}?${buildDiffParam(older, newer)}`);
      return;
    }
    navigate(`${location.pathname}?${buildDiffParam(nextFrom, 'live')}`);
  };

  /** Short human label of an attribute-change key. `text` is already
   * visible as the inline word diff and is left out entirely. */
  const keyLabel = (key: string, toIndex: number): string | null => {
    if (key === 'text') {
      return null;
    }
    if (key === 'type') {
      return t('history:keyType');
    }
    if (key === 'marks') {
      return t('history:keyMarks');
    }
    if (key === 'content') {
      return t('history:keyContent');
    }
    if (key === 'table.cells') {
      return t('history:keyTableCells');
    }
    if (key.endsWith('.level')) {
      const level = toBlocks[toIndex]?.attrs?.['level'];
      return typeof level === 'number'
        ? t('history:keyHeadingLevel', { level })
        : t('history:keyLevel');
    }
    // Unknown attribute key (server emits `<type>.<attr>`): show the
    // attribute itself, e.g. "kind" for panel.kind.
    const last = key.slice(key.lastIndexOf('.') + 1);
    return last.charAt(0).toUpperCase() + last.slice(1);
  };

  const renderChange = (change: BlockChange, index: number) => {
    if (change.kind === 'added') {
      return (
        <div key={`c${index}`} className="diff-row diff-row--added">
          <span className="diff-row__label diff-row__label--added">{t('history:kindAdded')}</span>
          <p className="diff-row__text">{change.block.text}</p>
        </div>
      );
    }
    if (change.kind === 'removed') {
      return (
        <div key={`c${index}`} className="diff-row diff-row--removed">
          <span className="diff-row__label diff-row__label--removed">
            {t('history:kindRemoved')}
          </span>
          <p className="diff-row__text">{change.block.text}</p>
        </div>
      );
    }
    if (change.kind === 'moved') {
      return (
        <div key={`c${index}`} className="diff-row diff-row--moved">
          <span className="diff-row__label">{t('history:kindMoved')}</span>
          <p className="diff-row__text">
            {blockText(toBlocks[change.to] ?? { type: 'paragraph' })}
            <span className="diff-row__keys">
              {t('history:movedDetail', { from: change.from + 1, to: change.to + 1 })}
            </span>
          </p>
        </div>
      );
    }
    const toBlock = toBlocks[change.to];
    const keys = change.keys
      .map((key) => keyLabel(key, change.to))
      .filter((label): label is string => label !== null)
      .join(' · ');
    return (
      <div key={`c${index}`} className="diff-row diff-row--changed">
        <span className="diff-row__label">{t('history:kindChanged')}</span>
        <p className="diff-row__text">
          {change.textDiff !== undefined
            ? change.textDiff.map((op, opIndex) =>
                op.type === 'delete' ? (
                  <del key={opIndex}>{op.text}</del>
                ) : op.type === 'insert' ? (
                  <ins key={opIndex}>{op.text}</ins>
                ) : (
                  op.text
                ),
              )
            : toBlock !== undefined
              ? blockText(toBlock)
              : (change.blockId ?? '')}
          {keys !== '' && <span className="diff-row__keys">{keys}</span>}
        </p>
      </div>
    );
  };

  const article = (() => {
    if (diff.isPending) {
      return <p className="history-panel__note">{t('tree:loading')}</p>;
    }
    if (diff.isError) {
      return (
        <p className="dialog__error" role="alert">
          {diff.error.message}
        </p>
      );
    }
    const rows = buildStream(diff.data.changes, toBlocks.length);
    return (
      <article className="diff-article">
        {rows.map((row, index) => {
          if (row.kind === 'gap') {
            const open = openGaps.has(row.start);
            return (
              <div key={`g${row.start}-${index}`}>
                <div className="diff-strip">
                  {row.count === 1
                    ? t('history:hiddenBlockOne', { count: row.count })
                    : t('history:hiddenBlockOther', { count: row.count })}{' '}
                  ·{' '}
                  <button
                    type="button"
                    className="diff-strip__link"
                    aria-expanded={open}
                    onClick={() => toggleGap(row.start)}
                  >
                    {open ? t('history:hideAction') : t('history:showAction')}
                  </button>
                </div>
                {open &&
                  toBlocks.slice(row.start, row.start + row.count).map((block, blockIndex) => (
                    <div key={`p${row.start}-${blockIndex}`} className="diff-row diff-row--plain">
                      <p className="diff-row__text">{blockText(block)}</p>
                    </div>
                  ))}
              </div>
            );
          }
          return renderChange(row.change, index);
        })}
      </article>
    );
  })();

  const counts = (() => {
    const empty = { added: 0, removed: 0, changed: 0, unchanged: 0 };
    if (diff.data === undefined) {
      return empty;
    }
    for (const change of diff.data.changes) {
      if (change.kind === 'added') empty.added += 1;
      if (change.kind === 'removed') empty.removed += 1;
      if (change.kind === 'changed') empty.changed += 1;
    }
    return { ...empty, unchanged: diff.data.unchanged };
  })();

  const versionOptions = (versions.data?.pages.flatMap((list) => list.items) ?? []).map((item) => (
    <option key={item.version} value={String(item.version)}>
      {item.version === latestVersion
        ? `${t('history:versionTitle', { version: item.version })}${t('history:currentSuffix')}`
        : t('history:versionTitle', { version: item.version })}
    </option>
  ));

  return (
    <div className="diff-screen">
      <div className="diff-head">
        <div className="diff-head__title">
          <h1 className="diff-title">
            {t('history:diffTitle', { from: sideLabel(from), to: sideLabel(to) })}
          </h1>
          <div className="diff-stats">
            <span>
              <strong className="diff-stat--added">+ {counts.added}</strong>{' '}
              {t('history:statAdded')}
            </span>
            <span>
              <strong className="diff-stat--removed">− {counts.removed}</strong>{' '}
              {t('history:statRemoved')}
            </span>
            <span>
              <strong>{counts.changed}</strong> {t('history:statChanged')}
            </span>
            <span>
              {counts.unchanged} {t('history:statUnchanged')}
            </span>
          </div>
        </div>
        <div className="diff-head__controls">
          <label className="diff-select-label" htmlFor="versions-from">
            {t('history:fromLabel')}
          </label>
          <select
            id="versions-from"
            value={String(from)}
            onChange={(event) => {
              const value = Number(event.target.value);
              goToDiff(value, to);
            }}
          >
            {versionOptions}
          </select>
          <label className="diff-select-label" htmlFor="versions-to">
            {t('history:toLabel')}
          </label>
          <select
            id="versions-to"
            value={to === 'live' ? 'live' : String(to)}
            onChange={(event) => {
              const value = event.target.value;
              goToDiff(from, value === 'live' ? 'live' : Number(value));
            }}
          >
            {versionOptions}
            <option value="live">{sideLabel('live')}</option>
          </select>
          <button type="button" className="diff-close" onClick={() => navigate(location.pathname)}>
            {t('common:closePanel')}
          </button>
        </div>
      </div>
      {article}
    </div>
  );
}
