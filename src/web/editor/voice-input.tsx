import { useCallback, useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { Fragment, type Node as PMNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { useTranslation } from 'react-i18next';
import { useToast } from '../components/toast';
import { apiUpload } from '../api/client';
import { useSpeechStatus } from '../api/queries';

/**
 * Voice-to-text button of the format toolbar (card D10, docs/spec/12
 * "Voice-to-text"): click starts a MediaRecorder capture, click stops it and
 * sends the recording to `POST /api/speech/transcribe`; the transcript is
 * inserted at the remembered cursor position as ONE plain-text editing step.
 *
 * The button renders only when the server reports the feature enabled
 * (`speech.status`), the editor is editable and the browser offers
 * `MediaRecorder` plus `navigator.mediaDevices` (which itself needs HTTPS or
 * localhost). Every end — stop, Esc discard, automatic stop at `maxSeconds`,
 * error, page change, unmount — stops all media tracks so the browser's
 * recording indicator goes off.
 */

/** MediaRecorder mime preference (card D10 point 3). */
const AUDIO_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg'] as const;

/** Extension the recording is uploaded under (server D9 accepts both). */
function extensionFor(mimeType: string): string {
  if (mimeType.startsWith('audio/mp4')) {
    return 'm4a';
  }
  return mimeType.startsWith('audio/ogg') ? 'ogg' : 'webm';
}

export function pickAudioMimeType(): string {
  for (const type of AUDIO_TYPES) {
    if (MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

/** Seconds to `m:ss`. */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${String(m)}:${String(s).padStart(2, '0')}`;
}

/** The two-letter UI language code the transcription endpoint expects. */
export function uiLanguageCode(language: string): string {
  const clean = language.toLowerCase().replace('_', '-');
  const base = clean.split('-')[0] ?? 'en';
  return base.slice(0, 2);
}

/** Punctuation sets that make an adjacent space unnecessary. */
const CLOSE_PUNCT = new Set([',', '.', ';', ':', '!', '?', ')', ']', '}', '%', '”', '’']);
const OPEN_PUNCT = new Set(['(', '[', '{', '“', '‘', '"']);

function needsSpaceBetween(left: string, right: string): boolean {
  const l = left.slice(-1);
  const r = right.slice(0, 1);
  if (l.length === 0 || r.length === 0) {
    return false;
  }
  if (/\s/.test(l) || /\s/.test(r)) {
    return false;
  }
  if (OPEN_PUNCT.has(l)) {
    return false;
  }
  if (CLOSE_PUNCT.has(r)) {
    return false;
  }
  return true;
}

interface Anchor {
  pos: number;
  /** Set once a transaction mapped the anchor through a deletion. */
  deleted: boolean;
}

/** End of the nearest text block to `$pos` (card D10 point 5 fallback):
 * deepest textblock ancestor, else the adjacent sibling block, else the
 * last text block of the document. */
function nearestBlockEnd(editor: Editor, pos: number): number | null {
  const doc = editor.state.doc;
  const safe = Math.max(1, Math.min(pos, doc.content.size - 1));
  const $pos = doc.resolve(safe);
  for (let depth = $pos.depth; depth >= 1; depth -= 1) {
    const node = $pos.node(depth);
    if (node.isTextblock) {
      return $pos.start(depth) + node.content.size;
    }
  }
  const before = $pos.nodeBefore;
  if (before !== null && before.isTextblock) {
    return safe - 1;
  }
  const after = $pos.nodeAfter;
  if (after !== null && after.isTextblock) {
    return safe + after.nodeSize - 1;
  }
  let last: { node: PMNode; offset: number } | null = null;
  doc.forEach((node, offset) => {
    if (node.isTextblock) {
      last = { node, offset };
    }
  });
  if (last === null) {
    return null;
  }
  const found: { node: PMNode; offset: number } = last;
  return found.offset + found.node.nodeSize - 1;
}

/**
 * Inserts the transcript at the mapped anchor as ONE dispatched transaction
 * (one undo step). Plain text only — never parsed as HTML or Markdown.
 * Line breaks become paragraphs after the block holding the anchor; inside a
 * code block the whole transcript stays plain text of that block. A deleted
 * anchor appends at the end of the nearest block. Returns false when there
 * is nothing to insert.
 */
export function insertTranscript(editor: Editor, anchor: Anchor, transcript: string): boolean {
  const trimmed = transcript.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const { state } = editor;
  const doc = state.doc;
  const safePos = Math.max(1, Math.min(anchor.pos, doc.content.size - 1));
  const $pos = doc.resolve(safePos);
  const tr = state.tr;

  // Code block: plain text inside the block, line breaks stay line breaks.
  if (
    $pos.depth > 0 &&
    ($pos.parent.type.spec.code === true || $pos.parent.type.name === 'codeBlock')
  ) {
    const text = $pos.parent.content.size === 0 ? trimmed : ` ${trimmed} `;
    tr.insertText(text, safePos, safePos);
    editor.view.dispatch(tr);
    return true;
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return false;
  }

  let insertPos = safePos;
  let atBlockEnd = false;
  if (anchor.deleted || !$pos.parent.isTextblock) {
    const fallback = nearestBlockEnd(editor, safePos);
    if (fallback === null) {
      return false;
    }
    insertPos = fallback;
    atBlockEnd = true;
  }

  const paragraph = state.schema.nodes.paragraph;
  if (paragraph === undefined) {
    return false;
  }

  // Spacing: only where the neighbours need it (card D10 point 5).
  const before = atBlockEnd
    ? insertPos > 0
      ? doc.textBetween(insertPos - 1, insertPos, '\u0000')
      : ''
    : $pos.parentOffset > 0
      ? doc.textBetween(safePos - 1, safePos, '\u0000')
      : '';
  const after =
    atBlockEnd || $pos.parentOffset >= $pos.parent.content.size
      ? ''
      : doc.textBetween(safePos, safePos + 1, '\u0000');
  const leftPad = needsSpaceBetween(before === '\u0000' ? '' : before, lines[0] ?? '') ? ' ' : '';
  // The first line lands directly before the anchor block's trailing text even
  // for multi-line transcripts, so its own last character decides the padding.
  const rightPad = needsSpaceBetween(lastCharOf(lines[0] ?? ''), after === '\u0000' ? '' : after)
    ? ' '
    : '';

  const firstText = `${leftPad}${lines[0] ?? ''}${rightPad}`;
  tr.insertText(firstText, insertPos, insertPos);

  if (lines.length > 1) {
    // Follow-up lines become paragraphs right after the anchor's block.
    const blockEnd = atBlockEnd ? insertPos : $pos.depth >= 1 ? $pos.end($pos.depth) : insertPos;
    const mappedEnd = tr.mapping.map(blockEnd);
    const rest = lines.slice(1);
    const nodes = rest.map((line) => paragraph.createAndFill(null, state.schema.text(line)));
    const fragment = Fragment.fromArray(nodes.filter((node): node is PMNode => node !== null));
    if (fragment.size === 0) {
      return false;
    }
    tr.insert(mappedEnd, fragment);
  }
  editor.view.dispatch(tr);
  return true;
}

function lastCharOf(text: string): string {
  return text.slice(-1);
}

type VoiceState = 'idle' | 'recording' | 'transcribing';

interface VoiceInputButtonProps {
  editor: Editor;
  pageId: string;
}

export function VoiceInputButton({ editor, pageId }: VoiceInputButtonProps) {
  const { t, i18n } = useTranslation();
  const pushToast = useToast();
  const speech = useSpeechStatus();
  const [state, setState] = useState<VoiceState>('idle');
  const [elapsed, setElapsed] = useState(0);

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const anchorRef = useRef<Anchor>({ pos: 0, deleted: false });
  const abortRef = useRef<AbortController | null>(null);
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stateRef = useRef<VoiceState>('idle');
  stateRef.current = state;

  const browserSupport =
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    navigator.mediaDevices !== undefined &&
    typeof navigator.mediaDevices.getUserMedia === 'function';
  const maxSeconds = speech.data?.maxSeconds ?? 120;
  const visible = speech.data?.enabled === true && editor.isEditable && browserSupport;

  const clearTimers = useCallback(() => {
    if (stopTimerRef.current !== null) {
      clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    if (tickRef.current !== null) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
  }, []);

  const stopTracks = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  /** Detaches the anchor-mapping listener; set on capture start. */
  const mappingOffRef = useRef<(() => void) | null>(null);
  const stopMapping = useCallback(() => {
    mappingOffRef.current?.();
    mappingOffRef.current = null;
  }, []);

  const sendTranscription = useCallback(
    async (blob: Blob, mimeType: string) => {
      const anchor = anchorRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      setState('transcribing');
      const form = new FormData();
      form.append('pageId', pageId);
      form.append('language', uiLanguageCode(i18n.language));
      form.append('audio', blob, `recording.${extensionFor(mimeType)}`);
      try {
        const result = await apiUpload<{ text: string }>(
          '/api/speech/transcribe',
          form,
          controller.signal,
        );
        const text = result.text.trim();
        if (text.length === 0) {
          pushToast({ text: t('editor:voiceEmpty') });
        } else {
          insertTranscript(editor, anchor, text);
        }
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          pushToast({ text: t('editor:voiceUnavailable') });
        }
      } finally {
        abortRef.current = null;
        stopMapping();
        setState('idle');
      }
    },
    [editor, i18n.language, pageId, pushToast, t, stopMapping],
  );

  const recorderStop = useCallback(
    (recorder: MediaRecorder, mimeType: string, discard: boolean) => {
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };
      recorder.onstop = () => {
        clearTimers();
        stopTracks();
        const chunks = chunksRef.current;
        chunksRef.current = [];
        if (discard || chunks.length === 0) {
          stopMapping();
          setState('idle');
          return;
        }
        void sendTranscription(new Blob(chunks, { type: mimeType }), mimeType);
      };
      try {
        recorder.stop();
      } catch {
        // Already inactive: clean up exactly like the stop event would.
        clearTimers();
        stopTracks();
        chunksRef.current = [];
        stopMapping();
        setState('idle');
      }
    },
    [clearTimers, sendTranscription, stopMapping, stopTracks],
  );

  const stopRecording = useCallback(
    (discard: boolean) => {
      const recorder = recorderRef.current;
      if (recorder === null) {
        return;
      }
      recorderRef.current = null;
      const mimeType = recorder.mimeType !== '' ? recorder.mimeType : pickAudioMimeType();
      recorderStop(recorder, mimeType, discard);
    },
    [recorderStop],
  );

  const startRecording = useCallback(async () => {
    // Remember the cursor (end of the selection) and map it through every
    // later document change (own typing, collaborators) until insertion.
    const { from, to } = editor.state.selection;
    const anchor: Anchor = { pos: Math.max(from, to), deleted: false };
    anchorRef.current = anchor;
    const onTransaction = (event: { transaction: Transaction }): void => {
      const tr = event.transaction;
      if (!tr.docChanged) {
        return;
      }
      const mapped = tr.mapping.mapResult(anchor.pos, 1);
      anchor.pos = mapped.pos;
      if (mapped.deleted) {
        anchor.deleted = true;
      }
    };
    editor.on('transaction', onTransaction);
    mappingOffRef.current = () => editor.off('transaction', onTransaction);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = pickAudioMimeType();
      const recorder =
        mimeType === '' ? new MediaRecorder(stream) : new MediaRecorder(stream, { mimeType });
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.start();
      setElapsed(0);
      const startedAt = Date.now();
      tickRef.current = setInterval(
        () => setElapsed(Math.floor((Date.now() - startedAt) / 1000)),
        500,
      );
      stopTimerRef.current = setTimeout(() => stopRecording(false), maxSeconds * 1000);
      setState('recording');
    } catch (error) {
      stopTracks();
      stopMapping();
      // DOMException is not always an `Error` subclass across engines —
      // read the name structurally.
      const name =
        typeof error === 'object' && error !== null && 'name' in error
          ? String((error as { name: unknown }).name)
          : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        pushToast({ text: t('editor:voiceDenied') });
      } else {
        pushToast({ text: t('editor:voiceNoMic') });
      }
      setState('idle');
    }
  }, [editor, maxSeconds, pushToast, stopMapping, stopTracks, t]);

  const onClick = (): void => {
    if (state === 'idle') {
      void startRecording();
    } else if (state === 'recording') {
      stopRecording(false);
    }
  };

  // Esc while recording discards the take (card D10 point 2).
  useEffect(() => {
    if (state !== 'recording') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        stopRecording(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state, stopRecording]);

  // Page change / unmount: abort the in-flight request, stop recorder and
  // every media track so the recording indicator goes off.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      const recorder = recorderRef.current;
      if (recorder !== null && recorder.state !== 'inactive') {
        try {
          recorder.onstop = null;
          recorder.stop();
        } catch {
          // already stopped
        }
      }
      recorderRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (stopTimerRef.current !== null) {
        clearTimeout(stopTimerRef.current);
        stopTimerRef.current = null;
      }
      if (tickRef.current !== null) {
        clearInterval(tickRef.current);
        tickRef.current = null;
      }
      mappingOffRef.current?.();
      mappingOffRef.current = null;
    };
  }, []);

  if (!visible) {
    return null;
  }

  const recording = state === 'recording';
  const transcribing = state === 'transcribing';
  return (
    <>
      <button
        type="button"
        data-testid="voice-button"
        className={
          recording
            ? 'editor-topbar__button editor-topbar__voice is-recording'
            : 'editor-topbar__button editor-topbar__voice'
        }
        aria-label={
          recording
            ? t('editor:voiceStop')
            : transcribing
              ? t('editor:voiceTranscribing')
              : t('editor:voiceStart')
        }
        aria-pressed={recording}
        aria-busy={transcribing}
        disabled={transcribing}
        onMouseDown={(event) => event.preventDefault() /* keep the selection */}
        onClick={onClick}
      >
        {transcribing ? (
          <svg
            className="editor-topbar__voice-spinner"
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M12 3a9 9 0 1 0 9 9" />
          </svg>
        ) : (
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8" />
          </svg>
        )}
      </button>
      {recording ? (
        <span className="editor-topbar__voice-time" data-testid="voice-counter">
          <span className="editor-topbar__voice-dot" aria-hidden="true" />
          {formatClock(elapsed)} / {formatClock(maxSeconds)}
        </span>
      ) : null}
    </>
  );
}
