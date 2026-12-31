import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

/**
 * App-wide toasts (card 18, docs/spec/04): bottom center, at most three
 * stacked, auto-hidden after 6 s, with an optional action button (the move
 * toast's "Undo"). The stack is one polite live region, so screen readers
 * announce new messages without interrupting; texts arrive already
 * translated — components here render no own strings.
 */

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastMessage {
  text: string;
  action?: ToastAction;
  /** Card V10: the transfer toast shows its Undo for 10 s instead of 6. */
  durationMs?: number;
}

interface ToastItem extends ToastMessage {
  id: number;
}

/** Card 18: auto-hide 6 s, stack max 3. */
const AUTO_HIDE_MS = 6000;
const MAX_VISIBLE = 3;

type PushToast = (message: ToastMessage) => void;
type DismissToast = (id: number) => void;

const PushContext = createContext<PushToast | null>(null);
const DismissContext = createContext<DismissToast | null>(null);

/** The push function: `pushToast({ text, action })` from any component. */
export function useToast(): PushToast {
  const push = useContext(PushContext);
  if (push === null) {
    throw new Error('useToast must be used inside <ToastProvider>');
  }
  return push;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(0);

  const dismiss = useCallback<DismissToast>((id) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const push = useCallback<PushToast>((message) => {
    nextId.current += 1;
    setItems((prev) => [...prev, { ...message, id: nextId.current }].slice(-MAX_VISIBLE));
  }, []);

  return (
    <PushContext.Provider value={push}>
      <DismissContext.Provider value={dismiss}>
        {children}
        <div className="toast-stack" role="status" aria-live="polite">
          {items.map((item) => (
            <ToastCard key={item.id} item={item} />
          ))}
        </div>
      </DismissContext.Provider>
    </PushContext.Provider>
  );
}

function ToastCard({ item }: { item: ToastItem }) {
  const dismiss = useContext(DismissContext);
  useEffect(() => {
    if (dismiss === null) {
      return;
    }
    const timer = window.setTimeout(() => dismiss(item.id), item.durationMs ?? AUTO_HIDE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [dismiss, item.id]);
  const action = item.action;
  return (
    <div className="toast">
      <span className="toast__text">{item.text}</span>
      {action !== undefined && (
        <button
          type="button"
          className="toast__action"
          onClick={() => {
            dismiss?.(item.id);
            action.onClick();
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
