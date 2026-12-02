import type { AgentAppearance } from "@paperclipai/shared";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast as sonnerToast } from "sonner";
import { ToastContent } from "../components/ToastContent";

export type ToastTone = "info" | "success" | "warn" | "error";

export interface ToastAction {
  label: string;
  /** Navigate on click (mutually exclusive with `onClick`). */
  href?: string;
  /** Run a callback on click, e.g. an undo (mutually exclusive with `href`). */
  onClick?: () => void;
}

export type ToastActor = {
  type: "user" | "agent";
  id: string;
  name: string;
  image?: string | null;
  appearance?: AgentAppearance | null;
};

export interface ToastInput {
  id?: string;
  dedupe?: boolean;
  dedupeKey?: string;
  title: string;
  body?: string;
  tone?: ToastTone;
  ttlMs?: number;
  action?: ToastAction;
  actor?: ToastActor;
}

export interface ToastItem {
  id: string;
  title: string;
  body?: string;
  tone: ToastTone;
  ttlMs: number;
  action?: ToastAction;
  actor?: ToastActor;
  createdAt: number;
}

interface ToastActionsContextValue {
  pushToast: (input: ToastInput) => string | null;
  dismissToast: (id: string) => void;
  clearToasts: () => void;
}

interface ToastContextValue extends ToastActionsContextValue {
  toasts: ToastItem[];
}

const DEFAULT_TTL_BY_TONE: Record<ToastTone, number> = {
  info: 4000,
  success: 3500,
  warn: 8000,
  error: 10000,
};
const MIN_TTL_MS = 1500;
const MAX_TTL_MS = 15000;
export const MAX_TOASTS = 5;
const MAX_TITLE_LENGTH = 120;
const DEDUPE_WINDOW_MS = 3500;
const DEDUPE_MAX_AGE_MS = 20000;

const ToastStateContext = createContext<ToastItem[] | null>(null);
const ToastActionsContext = createContext<ToastActionsContextValue | null>(null);
const ToastViewportIdContext = createContext<string | null>(null);
const titleSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function capToastTitle(title: string) {
  if (title.length <= MAX_TITLE_LENGTH) return title;
  let count = 0;
  let lastIndex = 0;
  for (const { index } of titleSegmenter.segment(title)) {
    if (++count > MAX_TITLE_LENGTH) return `${title.slice(0, lastIndex)}…`;
    lastIndex = index;
  }
  return title;
}

function normalizeTtl(value: number | undefined, tone: ToastTone) {
  const fallback = DEFAULT_TTL_BY_TONE[tone];
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Math.floor(value)));
}

function generateToastId() {
  return `toast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const viewportId = useId();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // Keep the wall-clock TTL even when there's no layout mounted, or the toast is hovered.
  const activeRef = useRef(new Map<string, { sonnerId: string | number; timeout: number }>());
  const dedupeRef = useRef(new Map<string, number>());

  const removeToast = useCallback((id: string) => {
    const active = activeRef.current.get(id);
    if (!active) return;
    window.clearTimeout(active.timeout);
    activeRef.current.delete(id);
    sonnerToast.dismiss(active.sonnerId);
  }, []);

  const dismissToast = useCallback(
    (id: string) => {
      removeToast(id);
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
    },
    [removeToast],
  );

  const removeAllToasts = useCallback(() => {
    for (const id of activeRef.current.keys()) removeToast(id);
  }, [removeToast]);

  const clearToasts = useCallback(() => {
    removeAllToasts();
    setToasts([]);
  }, [removeAllToasts]);

  const pushToast = useCallback(
    (input: ToastInput) => {
      const now = Date.now();
      const tone = input.tone ?? "info";
      const ttlMs = normalizeTtl(input.ttlMs, tone);
      const dedupeKey =
        input.dedupeKey ?? input.id ?? `${tone}|${input.title}|${input.body ?? ""}|${input.action?.href ?? ""}`;

      for (const [key, ts] of dedupeRef.current.entries()) {
        if (now - ts > DEDUPE_MAX_AGE_MS) {
          dedupeRef.current.delete(key);
        }
      }

      // Distinct events (two runs, two status changes) can render the same
      // visible text. Showing it twice reads as a duplicate, so match on that too.
      const contentKey = `content|${tone}|${input.title}|${input.body ?? ""}`;
      const recentlyShown = [dedupeKey, contentKey].some((key) => {
        const lastSeen = dedupeRef.current.get(key);
        return lastSeen !== undefined && now - lastSeen < DEDUPE_WINDOW_MS;
      });
      if (input.dedupe !== false) {
        if (recentlyShown) return null;
        dedupeRef.current.set(dedupeKey, now);
        dedupeRef.current.set(contentKey, now);
      }

      const id = input.id ?? generateToastId();
      removeToast(id);
      const oldestId = activeRef.current.keys().next().value;
      if (activeRef.current.size === MAX_TOASTS && oldestId !== undefined) removeToast(oldestId);

      const nextToast: ToastItem = {
        id,
        title: capToastTitle(input.title),
        body: input.body,
        tone,
        ttlMs,
        action: input.action,
        actor: input.actor,
        createdAt: now,
      };
      // A replacement goes to the front of the stack, like a newly created toast.
      const sonnerId = sonnerToast.custom(
        (entryId) => <ToastContent toast={nextToast} onDismiss={() => {
          if (activeRef.current.get(id)?.sonnerId === entryId) dismissToast(id);
        }} />,
        { toasterId: viewportId, duration: Infinity },
      );
      const timeout = window.setTimeout(() => {
        dismissToast(id);
      }, ttlMs);
      activeRef.current.set(id, { sonnerId, timeout });
      setToasts((prev) => [nextToast, ...prev.filter((toast) => toast.id !== id)].slice(0, MAX_TOASTS));
      return id;
    },
    [dismissToast, removeToast, viewportId],
  );

  useEffect(() => {
    // Strict Mode can replay effects while preserving state.
    const active = activeRef.current;
    const dedupe = dedupeRef.current;
    setToasts((prev) => prev.every((toast) => active.has(toast.id))
      ? prev
      : prev.filter((toast) => active.has(toast.id)));
    return () => {
      removeAllToasts();
      dedupe.clear();
    };
  }, [removeAllToasts]);

  const actions = useMemo<ToastActionsContextValue>(
    () => ({
      pushToast,
      dismissToast,
      clearToasts,
    }),
    [pushToast, dismissToast, clearToasts],
  );

  return (
    <ToastViewportIdContext.Provider value={viewportId}>
      <ToastActionsContext.Provider value={actions}>
        <ToastStateContext.Provider value={toasts}>{children}</ToastStateContext.Provider>
      </ToastActionsContext.Provider>
    </ToastViewportIdContext.Provider>
  );
}

export function useToastViewportId() {
  const id = useContext(ToastViewportIdContext);
  if (id === null) throw new Error("ToastViewport must be used within a ToastProvider");
  return id;
}

export function useToastState() {
  const context = useContext(ToastStateContext);
  if (!context) {
    throw new Error("useToastState must be used within a ToastProvider");
  }
  return context;
}

export function useToastActions() {
  const context = useContext(ToastActionsContext);
  if (!context) {
    throw new Error("useToastActions must be used within a ToastProvider");
  }
  return context;
}

export function useOptionalToastActions() {
  return useContext(ToastActionsContext);
}

export function useOptionalToastState() {
  return useContext(ToastStateContext);
}

export function useToast() {
  const toasts = useToastState();
  const actions = useToastActions();
  return useMemo<ToastContextValue>(() => ({ toasts, ...actions }), [toasts, actions]);
}
