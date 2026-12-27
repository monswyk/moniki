// @vitest-environment jsdom
/**
 * Voice-to-text button (card D10) in jsdom with a fake MediaRecorder:
 * visibility rules, state machine, automatic stop, Esc discard, permission
 * denial, track teardown, insertion mapping across a parallel remote edit,
 * spacing, code blocks, paragraphs and the single undo step.
 */
import type { Editor, JSONContent } from '@tiptap/core';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageEditor } from '../../src/web/editor/PageEditor';
import {
  VoiceInputButton,
  formatClock,
  insertTranscript,
  uiLanguageCode,
} from '../../src/web/editor/voice-input';
import { ToastProvider } from '../../src/web/components/toast';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

installCleanup();

const t = (key: string): string => String(i18next.t(key));

// --- fake media layer -------------------------------------------------------

class FakeMediaTrack {
  stopped = false;
  readonly kind = 'audio';
  stop(): void {
    this.stopped = true;
  }
}

class FakeMediaStream {
  private readonly tracks: FakeMediaTrack[] = [new FakeMediaTrack()];
  getTracks(): FakeMediaTrack[] {
    return this.tracks;
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported(type: string): boolean {
    return type === 'audio/webm;codecs=opus';
  }
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = '';
  started = false;
  stopped = false;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(
    readonly stream: FakeMediaStream,
    options?: { mimeType?: string },
  ) {
    this.mimeType = options?.mimeType ?? '';
    FakeMediaRecorder.instances.push(this);
  }
  start(): void {
    this.started = true;
    this.state = 'recording';
  }
  stop(): void {
    this.stopped = true;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['audio-bytes'], { type: 'audio/webm' }) });
    queueMicrotask(() => this.onstop?.());
  }
}

let getUserMedia: ReturnType<typeof vi.fn>;
let mediaInstalled = false;

beforeEach(() => {
  FakeMediaRecorder.instances = [];
  mediaInstalled = false;
  getUserMedia = vi.fn(async () => new FakeMediaStream());
});

function installMediaApis(): void {
  if (mediaInstalled) {
    return;
  }
  mediaInstalled = true;
  Object.defineProperty(window, 'MediaRecorder', { value: FakeMediaRecorder, configurable: true });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia },
    configurable: true,
  });
}

afterEach(() => {
  Reflect.deleteProperty(window, 'MediaRecorder');
  Reflect.deleteProperty(navigator, 'mediaDevices');
});

function failMic(name: string): void {
  getUserMedia.mockRejectedValue(new DOMException('mic failure', name));
}

// --- fixtures ----------------------------------------------------------------

const DOC: JSONContent = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }],
};

function stubSpeech(
  maxSeconds = 60,
  enabled = true,
  transcribed: unknown = { text: 'hello world' },
) {
  return mockFetch({
    'GET /api/speech/status': { body: { enabled, maxSeconds } },
    'POST /api/speech/transcribe': { body: transcribed },
  });
}

function makeDoc(lines: string[], extra: JSONContent[] = []): JSONContent {
  return {
    type: 'doc',
    content: [
      ...lines.map((line) => ({
        type: 'paragraph',
        content: line.length > 0 ? [{ type: 'text', text: line }] : [],
      })),
      ...extra,
    ],
  };
}

function nodeNames(doc: JSONContent): string[] {
  return (doc.content ?? []).map((node) => node.type ?? '');
}

/** Mounts the editor WITHOUT a pageId (no voice button) and hands back the
 * ready editor for direct insertTranscript assertions. */
async function mountRaw(content: JSONContent): Promise<Editor> {
  const ref: { current: Editor | null } = { current: null };
  renderWithProviders(<PageEditor content={content} onReady={(e) => (ref.current = e)} />);
  await waitFor(() => expect(screen.getByTestId('page-editor')).toBeTruthy());
  await waitFor(() => expect(ref.current).not.toBeNull());
  return ref.current as Editor;
}

interface Mounted {
  editor: () => Editor;
  button: () => HTMLElement;
}

async function mountEditor(content: JSONContent = DOC): Promise<Mounted> {
  installMediaApis();
  const ref: { current: Editor | null } = { current: null };
  renderWithProviders(
    <ToastProvider>
      <PageEditor content={content} pageId="page-1" onReady={(e) => (ref.current = e)} />
    </ToastProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('voice-button')).toBeTruthy());
  await waitFor(() => expect(ref.current).not.toBeNull());
  return {
    editor: () => ref.current as Editor,
    button: () => screen.getByTestId('voice-button'),
  };
}

async function startRecording(mounted: Mounted): Promise<void> {
  fireEvent.click(mounted.button());
  await waitFor(() => expect(mounted.button().getAttribute('aria-pressed')).toBe('true'));
}

async function stopRecording(mounted: Mounted): Promise<void> {
  fireEvent.click(mounted.button());
  await waitFor(() => expect(mounted.button().getAttribute('aria-pressed')).toBe('false'));
}

// --- visibility rules (card D10 point 1) -------------------------------------

describe('voice button visibility', () => {
  it('renders when speech is enabled, the page is editable and media APIs exist', async () => {
    stubSpeech();
    const mounted = await mountEditor();
    expect(mounted.button()).toBeTruthy();
  });

  it('renders nothing when speech.status says disabled', async () => {
    stubSpeech(60, false);
    installMediaApis();
    renderWithProviders(
      <ToastProvider>
        <PageEditor content={DOC} pageId="page-1" />
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('page-editor')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('voice-button')).toBeNull();
  });

  it('renders nothing without MediaRecorder / mediaDevices', async () => {
    stubSpeech();
    renderWithProviders(
      <ToastProvider>
        <PageEditor content={DOC} pageId="page-1" />
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('page-editor')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('voice-button')).toBeNull();
  });

  it('renders nothing for a non-editable editor', async () => {
    stubSpeech();
    installMediaApis();
    const readOnly = { isEditable: false } as unknown as Editor;
    renderWithProviders(
      <ToastProvider>
        <VoiceInputButton editor={readOnly} pageId="page-1" />
      </ToastProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('voice-button')).toBeNull();
  });
});

// --- recording states and teardown -------------------------------------------

describe('recording flow', () => {
  it('idle -> recording (counter, aria-pressed) -> idle, inserts at the cursor', async () => {
    stubSpeech();
    const mounted = await mountEditor();
    await startRecording(mounted);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(mounted.button().className).toContain('is-recording');
    expect(screen.getByTestId('voice-counter').textContent).toContain('/ 1:00');

    await stopRecording(mounted);
    // Inserted at the start-of-document cursor with exactly one space.
    await waitFor(() => expect(mounted.editor().getText()).toBe('hello world Hello'));
    expect(FakeMediaRecorder.instances[0]?.stopped).toBe(true);
  });

  it('records with the first supported mime type and stops every track after the take', async () => {
    stubSpeech();
    const mounted = await mountEditor();
    await startRecording(mounted);
    const recorder = FakeMediaRecorder.instances[0];
    expect(recorder?.mimeType).toBe('audio/webm;codecs=opus');
    await stopRecording(mounted);
    await waitFor(() => expect(mounted.editor().getText()).toContain('hello world'));
    expect(recorder?.stream.getTracks().every((track) => track.stopped)).toBe(true);
  });

  it('stops every track when the component unmounts mid-take', async () => {
    stubSpeech();
    installMediaApis();
    const view = renderWithProviders(
      <ToastProvider>
        <PageEditor content={DOC} pageId="page-1" />
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('voice-button')).toBeTruthy());
    fireEvent.click(screen.getByTestId('voice-button'));
    await waitFor(() =>
      expect(screen.getByTestId('voice-button').getAttribute('aria-pressed')).toBe('true'),
    );
    const recorder = FakeMediaRecorder.instances[0];
    view.unmount();
    expect(recorder?.stream.getTracks().every((track) => track.stopped)).toBe(true);
  });

  it('Esc while recording discards the take without a request', async () => {
    const fetchMock = stubSpeech();
    const mounted = await mountEditor();
    await startRecording(mounted);
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(mounted.button().getAttribute('aria-pressed')).toBe('false'));
    const recorder = FakeMediaRecorder.instances[0];
    expect(recorder?.stopped).toBe(true);
    expect(recorder?.stream.getTracks().every((track) => track.stopped)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mounted.editor().getText()).toBe('Hello');
    expect(
      fetchMock.mock.calls.filter((call) => String(call[0]) === '/api/speech/transcribe'),
    ).toHaveLength(0);
  });

  it('stops automatically at maxSeconds and transcribes what was recorded', async () => {
    stubSpeech(1);
    const mounted = await mountEditor();
    await startRecording(mounted);
    await waitFor(() => expect(mounted.button().getAttribute('aria-pressed')).toBe('false'), {
      timeout: 3000,
    });
    await waitFor(() => expect(mounted.editor().getText()).toContain('hello world'), {
      timeout: 3000,
    });
  });

  it('shows the permission-denied toast when getUserMedia rejects', async () => {
    stubSpeech();
    installMediaApis();
    failMic('NotAllowedError');
    renderWithProviders(
      <ToastProvider>
        <PageEditor content={DOC} pageId="page-1" />
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('voice-button')).toBeTruthy());
    fireEvent.click(screen.getByTestId('voice-button'));
    await screen.findByText(t('editor:voiceDenied'));
    expect(screen.getByTestId('voice-button').getAttribute('aria-pressed')).toBe('false');
  });

  it('shows the no-microphone toast when no device exists', async () => {
    stubSpeech();
    installMediaApis();
    failMic('NotFoundError');
    renderWithProviders(
      <ToastProvider>
        <PageEditor content={DOC} pageId="page-1" />
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('voice-button')).toBeTruthy());
    fireEvent.click(screen.getByTestId('voice-button'));
    await screen.findByText(t('editor:voiceNoMic'));
  });

  it('shows the service toast when the transcription endpoint fails', async () => {
    mockFetch({
      'GET /api/speech/status': { body: { enabled: true, maxSeconds: 60 } },
      'POST /api/speech/transcribe': {
        status: 503,
        body: { error: { code: 'speech_unavailable', message: 'down' } },
      },
    });
    const mounted = await mountEditor();
    await startRecording(mounted);
    await stopRecording(mounted);
    await screen.findByText(t('editor:voiceUnavailable'));
    expect(mounted.editor().getText()).toBe('Hello');
  });

  it('shows the nothing-understood toast for an empty transcript', async () => {
    stubSpeech(60, true, { text: '   ' });
    const mounted = await mountEditor();
    await startRecording(mounted);
    await stopRecording(mounted);
    await screen.findByText(t('editor:voiceEmpty'));
    expect(mounted.editor().getText()).toBe('Hello');
  });

  it('sends pageId and the two-letter UI language', async () => {
    const fetchMock = stubSpeech();
    const mounted = await mountEditor();
    await startRecording(mounted);
    await stopRecording(mounted);
    await waitFor(() => expect(mounted.editor().getText()).toContain('hello world'));
    const call = fetchMock.mock.calls.find(
      (entry) => String(entry[0]) === '/api/speech/transcribe',
    );
    expect(call).toBeDefined();
    const form = (call as unknown as [string, { body: FormData }])[1].body;
    expect(form.get('pageId')).toBe('page-1');
    expect(form.get('language')).toBe('en');
    expect(form.get('audio')).toBeInstanceOf(Blob);
  });
});

// --- insertion semantics (card D10 point 5) -----------------------------------

describe('transcript insertion', () => {
  it('maps the anchor through a parallel remote edit before inserting', async () => {
    stubSpeech();
    const mounted = await mountEditor(makeDoc(['Target']));
    act(() => mounted.editor().commands.setTextSelection(7)); // end of "Target"
    await startRecording(mounted);
    // A collaborator prepends text before the cursor in the same block.
    act(() => {
      const tr = mounted.editor().state.tr.insertText('Go ', 1);
      mounted.editor().view.dispatch(tr);
    });
    await stopRecording(mounted);
    await waitFor(() => expect(mounted.editor().getText()).toBe('Go Target hello world'));
  });

  it('falls back to the nearest block when the anchor position was deleted', async () => {
    const editor = await mountRaw(makeDoc(['One', 'Two']));
    const tr = editor.state.tr.delete(0, 5); // drop the whole "One" block
    editor.view.dispatch(tr);
    expect(insertTranscript(editor, { pos: 2, deleted: true }, 'hello world')).toBe(true);
    expect(editor.getText()).toBe('Two hello world');
  });

  it('inserts after a selection without replacing it', async () => {
    stubSpeech();
    const mounted = await mountEditor(makeDoc(['Selected text']));
    act(() => mounted.editor().commands.setTextSelection({ from: 1, to: 9 })); // "Selected"
    await startRecording(mounted);
    await stopRecording(mounted);
    await waitFor(() => expect(mounted.editor().getText()).toBe('Selected hello world text'));
  });

  it('adds a space only where the neighbours need one', async () => {
    // Word char on both sides: "Hi.| with text" -> space before, none before "."
    const editor = await mountRaw(makeDoc(['Hi.']));
    expect(insertTranscript(editor, { pos: 3, deleted: false }, 'world')).toBe(true);
    expect(editor.getText()).toBe('Hi world.');
  });

  it('appends with a space at a block end that already has text', async () => {
    const editor = await mountRaw(makeDoc(['Hello.']));
    expect(insertTranscript(editor, { pos: 7, deleted: false }, 'world')).toBe(true);
    expect(editor.getText()).toBe('Hello. world');
  });

  it('keeps transcript line breaks as paragraphs', async () => {
    const editor = await mountRaw(makeDoc(['Para']));
    expect(insertTranscript(editor, { pos: 5, deleted: false }, 'A\nB')).toBe(true);
    expect(editor.getText()).toBe('Para A\n\nB');
    expect(nodeNames(editor.getJSON())).toEqual(['paragraph', 'paragraph']);
  });

  it('pads the first line of a multi-line transcript before block tail text', async () => {
    // Anchor mid-word: the first line lands left of "ra" and needs its own space.
    const editor = await mountRaw(makeDoc(['Para']));
    expect(insertTranscript(editor, { pos: 3, deleted: false }, 'One\nTwo')).toBe(true);
    expect(editor.getText()).toBe('Pa One ra\n\nTwo');
  });

  it('inserts plain text into a code block', async () => {
    const editor = await mountRaw(
      makeDoc([], [{ type: 'codeBlock', content: [{ type: 'text', text: 'x=1' }] }]),
    );
    expect(insertTranscript(editor, { pos: 2, deleted: false }, 'a b\nc')).toBe(true);
    const codeBlock = editor.state.doc.firstChild;
    expect(codeBlock?.type.name).toBe('codeBlock');
    expect(codeBlock?.textContent).toContain('a b\nc');
  });

  it('is a single undo step', async () => {
    const editor = await mountRaw(makeDoc(['Keep']));
    expect(insertTranscript(editor, { pos: 5, deleted: false }, 'A\nB')).toBe(true);
    expect(editor.getText()).toBe('Keep A\n\nB');
    act(() => {
      editor.commands.undo();
    });
    expect(editor.getText()).toBe('Keep');
  });
});

// --- small helpers -------------------------------------------------------------

describe('voice helpers', () => {
  it('formats clocks and UI language codes', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(65)).toBe('1:05');
    expect(uiLanguageCode('de-CH')).toBe('de');
    expect(uiLanguageCode('en')).toBe('en');
    expect(uiLanguageCode('fr_FR')).toBe('fr');
  });
});
