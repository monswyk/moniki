import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { renderMermaid, type MermaidRenderResult } from './mermaid-render.js';

/**
 * Mermaid diagram node view (card 26). Editing: a split view — source
 * textarea on the left, rendered preview on the right, the preview re-render
 * debounced by 500 ms so typing does not thrash the layout. Read view:
 * rendered SVG only. The mermaid library loads lazily through
 * `mermaid-render.ts`; a broken source shows an inline message (i18n) and
 * never throws.
 */

const PREVIEW_DEBOUNCE_MS = 500;

function codeOf(node: ReactNodeViewProps['node']): string {
  const code = node.attrs['code'];
  return typeof code === 'string' ? code : '';
}

function Preview({ result }: { result: MermaidRenderResult | null }): JSX.Element | null {
  if (result === null) {
    return null;
  }
  return (
    <div
      className="editor-mermaid__svg"
      // mermaid emits its own markup; securityLevel 'strict' (loader) keeps
      // it label-sanitised.
      dangerouslySetInnerHTML={{ __html: result.svg ?? '' }}
    />
  );
}

export function MermaidNodeView({
  node,
  editor,
  updateAttributes,
}: ReactNodeViewProps): JSX.Element {
  const { t } = useTranslation();
  const code = codeOf(node);
  const [result, setResult] = useState<MermaidRenderResult | null>(null);

  useEffect(() => {
    if (code.trim() === '') {
      setResult(null);
      return;
    }
    // The preview next to the textarea is debounced (card); the read view
    // renders its static source immediately.
    const delay = editor.isEditable ? PREVIEW_DEBOUNCE_MS : 0;
    let active = true;
    const timer = setTimeout(() => {
      void renderMermaid(code).then((next) => {
        if (active) {
          setResult(next);
        }
      });
    }, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [code, editor.isEditable]);

  const error = result?.error === true;

  if (!editor.isEditable) {
    return (
      <NodeViewWrapper className="editor-mermaid editor-mermaid--static">
        {error ? <p className="editor-mermaid__error">{t('editor:mermaidError')}</p> : null}
        {!error && result !== null ? <Preview result={result} /> : null}
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper className="editor-mermaid">
      <div className="editor-mermaid__split" contentEditable={false}>
        <textarea
          className="editor-mermaid__source"
          aria-label={t('editor:mermaidSource')}
          value={code}
          spellCheck={false}
          onChange={(event) => updateAttributes({ code: event.target.value })}
        />
        <div className="editor-mermaid__preview" aria-hidden={error ? undefined : 'true'}>
          {error ? (
            <p className="editor-mermaid__error">{t('editor:mermaidError')}</p>
          ) : (
            <Preview result={result} />
          )}
        </div>
      </div>
    </NodeViewWrapper>
  );
}
