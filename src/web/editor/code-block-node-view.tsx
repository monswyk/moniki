import { NodeViewContent, NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CODE_LANGUAGES,
  ensureLanguage,
  PLAIN_LANGUAGE,
} from '../../shared/editor/code-languages.js';

/**
 * Code block chrome (card 26): while editing the block gets a language
 * picker above the code (docs/spec/04: "codeBlock (language, highlighting
 * via lowlight)"); the read view gets a copy button instead. Picking a
 * language first ensures its lowlight grammar (common set languages are
 * already registered, the rest arrive as small lazy chunks), then writes the
 * `language` attr — the attr change is a document change, so the lowlight
 * plugin recomputes the decorations with the fresh grammar.
 */

/** How long the copy button confirms ("copied") before reverting. */
const COPIED_FEEDBACK_MS = 1500;

export function CodeBlockNodeView({ node, editor, getPos }: ReactNodeViewProps): JSX.Element {
  const { t } = useTranslation();
  const rawLanguage = node.attrs['language'];
  const language = typeof rawLanguage === 'string' ? rawLanguage : '';
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) {
        window.clearTimeout(copiedTimer.current);
      }
    },
    [],
  );

  const applyLanguage = async (next: string): Promise<void> => {
    // "auto" leaves the attr unset — lowlight then runs its detector.
    await ensureLanguage(next);
    setCodeLanguage(editor, getPos, next === '' ? null : next);
  };

  const copy = async (): Promise<void> => {
    await navigator.clipboard.writeText(node.textContent);
    setCopied(true);
    if (copiedTimer.current !== null) {
      window.clearTimeout(copiedTimer.current);
    }
    copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
  };

  const known = CODE_LANGUAGES.some((entry) => entry.id === language);
  // The picker resolves `editor:lang*` keys through the CODE_LANGUAGES map:
  // i18n-keys: editor:langAuto editor:langBash editor:langC editor:langCpp editor:langCsharp editor:langCss editor:langDiff editor:langDockerfile editor:langGo editor:langGraphql editor:langHtml editor:langHttp editor:langIni editor:langJava editor:langJavascript editor:langJson editor:langKotlin editor:langLua editor:langMarkdown editor:langPerl editor:langPhp editor:langPlain editor:langPython editor:langR editor:langRuby editor:langRust editor:langScss editor:langShell editor:langSql editor:langSwift editor:langTypescript editor:langXml editor:langYaml
  // The React node view replaces the extension's renderHTML, so the
  // `language-<id>` class the picker manages goes on the code tag here
  // ('auto' keeps no class and lets the lowlight detector guess).
  const languageClass = language !== '' ? `language-${language}` : undefined;
  return (
    <NodeViewWrapper className="editor-code">
      <div className="editor-code__bar" contentEditable={false}>
        {editor.isEditable ? (
          <select
            className="editor-code__language"
            aria-label={t('editor:codeLanguage')}
            value={known ? language : ''}
            onChange={(event) => void applyLanguage(event.target.value)}
          >
            <option value="">{t('editor:langAuto')}</option>
            {!known && language !== '' ? <option value={language}>{language}</option> : null}
            {CODE_LANGUAGES.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {t(`editor:${entry.labelKey}`)}
              </option>
            ))}
          </select>
        ) : (
          <button type="button" className="editor-code__copy" onClick={() => void copy()}>
            {copied ? t('editor:copiedCode') : t('editor:copyCode')}
          </button>
        )}
      </div>
      <pre data-language={language !== '' ? language : 'auto'}>
        <NodeViewContent<'code'> as="code" className={languageClass} />
      </pre>
    </NodeViewWrapper>
  );
}

/**
 * Write the `language` attr at the node's current position. `null` restores
 * the attribute shape of a freshly typed code block (no language stored,
 * lowlight auto-detects).
 */
function setCodeLanguage(
  editor: ReactNodeViewProps['editor'],
  getPos: ReactNodeViewProps['getPos'],
  language: string | null,
): void {
  const pos = getPos();
  if (typeof pos !== 'number') {
    return;
  }
  const current = editor.state.doc.nodeAt(pos);
  if (current === null || current.type.name !== 'codeBlock') {
    return;
  }
  if (current.attrs['language'] === language) {
    return;
  }
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, language }),
  );
}
