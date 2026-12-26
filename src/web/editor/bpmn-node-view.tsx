import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import type BpmnViewer from 'bpmn-js/lib/NavigatedViewer';
import { api } from '../api/client';
import { createBpmnViewer } from './bpmn-render';

/**
 * BPMN diagram node view (card D7, docs/spec/12 "BPMN block"). Read view:
 * the diagram fitted into a box of content width and capped height; the
 * mouse wheel scrolls the page, only Ctrl/Cmd + wheel zooms. Edit view: the
 * same split layout as mermaid — source textarea left, live preview right.
 *
 * Source editing follows the card: the textarea holds a LOCAL draft, 500 ms
 * after the last keystroke the server validates it, and only a valid answer
 * is written into the document — as one undoable attribute transaction,
 * never replacing the text under the cursor while the user keeps typing.
 * Stale answers (a newer draft is already in flight) are dropped; blur
 * adopts the normalised source the document holds. Invalid drafts show
 * message and line below the source while the document keeps its last
 * valid state; collaborators and MCP therefore never see a broken source.
 */

const VALIDATE_DEBOUNCE_MS = 500;

interface DiagramValidationError {
  message: string;
  line?: number;
}

interface DiagramValidationResult {
  valid: boolean;
  errors: DiagramValidationError[];
  source?: string;
}

/** The diagram-js canvas subset this view drives (typed instead of `any`). */
interface CanvasApi {
  zoom(scale?: number | string, center?: { x: number; y: number }): number;
}

function xmlOf(node: ReactNodeViewProps['node']): string {
  const xml = node.attrs['xml'];
  return typeof xml === 'string' ? xml : '';
}

export function BpmnNodeView({ node, editor, updateAttributes }: ReactNodeViewProps): JSX.Element {
  const { t } = useTranslation();
  const xml = xmlOf(node);
  const editable = editor.isEditable;

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [viewer, setViewer] = useState<BpmnViewer | null>(null);
  const viewerRef = useRef<BpmnViewer | null>(null);
  const [renderFailed, setRenderFailed] = useState(false);
  const [themeTick, setThemeTick] = useState(0);

  const [draft, setDraft] = useState(xml);
  const dirtyRef = useRef(false);
  const [error, setError] = useState<DiagramValidationError | null>(null);
  /** Rising on every keystroke/blur: answers of older requests lose. */
  const seqRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const xmlRef = useRef(xml);

  // The document drives the view — until a local draft is open (card):
  // remote editors and MCP writes appear immediately for clean viewers.
  useEffect(() => {
    xmlRef.current = xml;
    if (!dirtyRef.current) {
      setDraft(xml);
    }
  }, [xml]);

  // bpmn-js reads its renderer colors at construction, so a theme switch
  // re-creates the viewer; the MutationObserver watches the theme attribute
  // the provider owns (docs/spec/design: `data-theme` on <html>).
  useEffect(() => {
    const observer = new MutationObserver(() => setThemeTick((tick) => tick + 1));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => {
      observer.disconnect();
    };
  }, []);

  // One viewer per container and theme; destroyed on unmount (card point 6).
  useEffect(() => {
    const container = canvasRef.current;
    if (container === null) {
      return;
    }
    let active = true;
    let created: BpmnViewer | null = null;
    viewerRef.current = null;
    setViewer(null);
    void createBpmnViewer(container)
      .then((createdViewer) => {
        if (!active) {
          createdViewer.destroy();
          return;
        }
        created = createdViewer;
        viewerRef.current = createdViewer;
        setViewer(createdViewer);
      })
      .catch(() => {
        if (active) {
          setRenderFailed(true);
        }
      });
    return () => {
      active = false;
      created?.destroy();
      viewerRef.current = null;
      setViewer(null);
    };
  }, [themeTick, editable]);

  // The preview shows the last SAVED source — an invalid draft never enters
  // the viewer. A failed import is the i18n message, never a throw (card).
  useEffect(() => {
    if (viewer === null) {
      return;
    }
    if (xml.trim() === '') {
      setRenderFailed(false);
      return;
    }
    let active = true;
    viewer
      .importXML(xml)
      .then(() => {
        if (!active) {
          return;
        }
        setRenderFailed(false);
        // Fitted to the container: width utilisation, capped by its height.
        viewer.get<CanvasApi>('canvas').zoom('fit-viewport');
      })
      .catch(() => {
        if (active) {
          setRenderFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [viewer, xml]);

  // Wheel doctrine (card point 3): plain wheel = the page scrolls, zoom is
  // Ctrl/Cmd + wheel only. The capture listener on the wrapper takes the
  // event BEFORE the delegated diagram-js canvas handler, so the viewer
  // never pans or zooms on its own; not calling preventDefault for plain
  // wheel keeps the browser's page scroll intact.
  useEffect(() => {
    const container = canvasRef.current;
    if (container === null) {
      return;
    }
    const onWheel = (event: WheelEvent): void => {
      event.stopPropagation();
      if (!event.ctrlKey && !event.metaKey) {
        return;
      }
      // Ctrl/Cmd + wheel is the browser's page zoom — claim it for the diagram.
      event.preventDefault();
      const currentViewer = viewerRef.current;
      if (currentViewer === null) {
        return;
      }
      const canvas = currentViewer.get<CanvasApi>('canvas');
      const factor = Math.exp(-event.deltaY * 0.002);
      const next = Math.min(4, Math.max(0.2, canvas.zoom() * factor));
      canvas.zoom(next);
    };
    container.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => {
      container.removeEventListener('wheel', onWheel, { capture: true });
    };
  }, []);

  // Never let a pending timer or an in-flight answer survive the unmount.
  useEffect(
    () => () => {
      seqRef.current += 1;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const scheduleValidation = (value: string): void => {
    // Every keystroke invalidates earlier answers, in flight or queued.
    seqRef.current += 1;
    const seq = seqRef.current;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (value.trim() === '') {
      setError(null);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void api<DiagramValidationResult>('/api/diagrams/validate', {
        method: 'POST',
        body: { type: 'bpmn', source: value },
      })
        .then((result) => {
          if (seq !== seqRef.current) {
            return; // outdated answer — a newer draft is already scheduled
          }
          if (result.valid) {
            // One undoable attribute transaction into the document; the
            // draft under the cursor is NOT replaced while typing continues.
            updateAttributes({ xml: result.source ?? value });
            setError(null);
          } else {
            setError(result.errors[0] ?? { message: '' });
          }
        })
        .catch(() => {
          // A transport failure is not a validation result: the draft and
          // the document's last valid state stay as they are; the next
          // keystroke schedules the next attempt.
        });
    }, VALIDATE_DEBOUNCE_MS);
  };

  const errorNote =
    error !== null ? (
      error.line === undefined ? (
        <p className="editor-bpmn__error">{error.message}</p>
      ) : (
        <p className="editor-bpmn__error">
          {t('editor:bpmnErrorLine', { line: error.line, message: error.message })}
        </p>
      )
    ) : null;

  if (!editable) {
    return (
      <NodeViewWrapper className="editor-bpmn editor-bpmn--static">
        {renderFailed ? <p className="editor-bpmn__error">{t('editor:bpmnError')}</p> : null}
        <div className="editor-bpmn__canvas" ref={canvasRef} />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper className="editor-bpmn">
      <div className="editor-bpmn__split" contentEditable={false}>
        <div className="editor-bpmn__source-column">
          <textarea
            className="editor-bpmn__source"
            aria-label={t('editor:bpmnSource')}
            value={draft}
            spellCheck={false}
            onChange={(event) => {
              const value = event.target.value;
              dirtyRef.current = true;
              setDraft(value);
              scheduleValidation(value);
            }}
            onBlur={() => {
              // The draft ends: drop an unstarted or in-flight validation and
              // adopt the normalised source the document holds (card).
              seqRef.current += 1;
              if (timerRef.current !== null) {
                window.clearTimeout(timerRef.current);
                timerRef.current = null;
              }
              dirtyRef.current = false;
              setError(null);
              setDraft(xmlRef.current);
            }}
          />
          {errorNote}
        </div>
        <div className="editor-bpmn__preview">
          {renderFailed ? <p className="editor-bpmn__error">{t('editor:bpmnError')}</p> : null}
          <div className="editor-bpmn__viewer" ref={canvasRef} />
        </div>
      </div>
    </NodeViewWrapper>
  );
}
