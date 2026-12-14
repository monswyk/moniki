import { useRef } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { NodeViewWrapper } from '@tiptap/react';
import type { ReactNodeViewProps } from '@tiptap/react';
import { useTranslation } from 'react-i18next';
import { isImageAlignment, readImageWidth } from '../../shared/editor/image';

/**
 * Image NodeView (card 22b, docs/spec/04 "Drag & drop": image edge → resize):
 * corner handles resize the image keeping the aspect ratio (the height
 * follows the width automatically via CSS), an alignment toolbar appears
 * while the node is selected, and a caption input sits below the image.
 * All three update the shared node attributes, so the read view renders the
 * same result through `figure.editor-image` without any of this DOM.
 */

/** Card 22b: images never shrink below 80 px. */
export const MIN_IMAGE_WIDTH_PX = 80;

/**
 * Resize arithmetic: start width plus the pointer delta, clamped to
 * [80 px, content width]. A non-positive `maxContentWidth` (e.g. a detached
 * DOM in tests) means "no upper bound".
 */
export function clampImageWidth(
  startWidth: number,
  deltaPx: number,
  maxContentWidth: number,
): number {
  const upper = maxContentWidth > 0 ? maxContentWidth : Number.POSITIVE_INFINITY;
  return Math.round(Math.min(Math.max(startWidth + deltaPx, MIN_IMAGE_WIDTH_PX), upper));
}

/** Corner handles and the sign their horizontal drag applies to the width. */
const HANDLE_CORNER_SIGNS: ReadonlyArray<{ corner: 'nw' | 'ne' | 'sw' | 'se'; sign: 1 | -1 }> = [
  { corner: 'nw', sign: -1 },
  { corner: 'ne', sign: 1 },
  { corner: 'sw', sign: -1 },
  { corner: 'se', sign: 1 },
];

export function ImageNodeView({
  node,
  editor,
  getPos,
  selected,
  updateAttributes,
}: ReactNodeViewProps) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLDivElement | null>(null);

  const src = typeof node.attrs['src'] === 'string' ? node.attrs['src'] : '';
  const alt = typeof node.attrs['alt'] === 'string' ? node.attrs['alt'] : '';
  const width = readImageWidth(node.attrs['width']);
  const align = isImageAlignment(node.attrs['align']) ? node.attrs['align'] : null;
  const caption = typeof node.attrs['caption'] === 'string' ? node.attrs['caption'] : '';

  const startResize =
    (sign: 1 | -1) =>
    (event: ReactMouseEvent<HTMLButtonElement>): void => {
      event.preventDefault();
      if (getPos() === undefined || !editor.isEditable) {
        return;
      }
      // Aspect ratio: only the width becomes an attribute, the CSS height is
      // auto, so the image keeps its proportions while dragging.
      const startWidth = width ?? frameRef.current?.offsetWidth ?? MIN_IMAGE_WIDTH_PX;
      const startX = event.clientX;
      const onMove = (moveEvent: MouseEvent): void => {
        const contentWidth = editor.view.dom.clientWidth;
        updateAttributes({
          width: clampImageWidth(startWidth, (moveEvent.clientX - startX) * sign, contentWidth),
        });
      };
      const onUp = (): void => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    };

  // Literal t() calls per value — the i18n gate requires literal keys.
  const alignmentButtons = [
    { value: 'left', label: t('editor:alignLeft') },
    { value: 'center', label: t('editor:alignCenter') },
    { value: 'wide', label: t('editor:alignWide') },
    { value: 'full', label: t('editor:alignFull') },
  ] as const;

  return (
    <NodeViewWrapper
      className="editor-image-view"
      data-align={align ?? 'none'}
      data-selected={selected ? 'true' : 'false'}
      data-testid="image-node-view"
    >
      {selected && editor.isEditable ? (
        <div
          className="editor-image-view__toolbar"
          role="toolbar"
          aria-label={t('editor:imageToolbarLabel')}
        >
          {alignmentButtons.map((button) => (
            <button
              key={button.value}
              type="button"
              className="editor-image-view__align"
              aria-pressed={align === button.value}
              onMouseDown={(event) => event.preventDefault() /* keep the node selection */}
              onClick={() =>
                updateAttributes({ align: align === button.value ? null : button.value })
              }
            >
              {button.label}
            </button>
          ))}
        </div>
      ) : null}
      <div
        ref={frameRef}
        className="editor-image-view__frame"
        style={width !== null ? { width: `${width}px` } : undefined}
      >
        <img className="editor-image-view__img" src={src} alt={alt} draggable={false} />
        {editor.isEditable
          ? HANDLE_CORNER_SIGNS.map(({ corner, sign }) => (
              <button
                key={corner}
                type="button"
                aria-label={t('editor:resizeHandle')}
                className={`editor-image-view__handle editor-image-view__handle--${corner}`}
                onMouseDown={startResize(sign)}
              />
            ))
          : null}
      </div>
      <input
        className="editor-image-view__caption"
        value={caption}
        placeholder={t('editor:captionPlaceholder')}
        onChange={(event) =>
          updateAttributes({ caption: event.target.value === '' ? null : event.target.value })
        }
      />
    </NodeViewWrapper>
  );
}
