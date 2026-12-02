import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { ArrowLeft, X } from "lucide-react";
import { hasBlockingShortcutDialog, isKeyboardShortcutTextInputTarget } from "@/lib/keyboardShortcuts";
import { Button } from "@/components/ui/button";
import "./pane-strip.css";

type PaneKind = "conversation" | "task" | "session" | "file";

export interface StripPane {
  id: string;
  kind: PaneKind;
  label: string;
  pinned?: boolean;
  content: ReactNode;
}

const MIN_WIDTH = 420;
const MAX_WIDTH = 960;
const DEFAULT_WIDTH = 560;
const KEYBOARD_STEP = 24;

function clampWidth(width: number) {
  return Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width)));
}

function storedWidth(kind: PaneKind) {
  try {
    const value = Number(localStorage.getItem(`paperclip:pane-width:${kind}`));
    if (value > 0 && Number.isFinite(value)) return clampWidth(value);
  } catch {
    // Use the default if browser storage is unavailable.
  }
  return DEFAULT_WIDTH;
}

const controlClass = "min-h-6 min-w-6 rounded-(--channels-first-radius-control) text-(--channels-first-secondary) hover:bg-(--channels-first-line) hover:text-(--channels-first-text) focus-visible:ring-(--channels-first-running)";

function Pane({ pane, active, mobile, canResize, onSelect, onClose, onBack }: {
  pane: StripPane;
  active: boolean;
  mobile: boolean;
  canResize: boolean;
  onSelect: () => void;
  onClose: () => void;
  onBack?: () => void;
}) {
  const [width, setWidth] = useState(() => storedWidth(pane.kind));
  const drag = useRef<{ pointer: number; start: number; width: number } | null>(null);
  const currentWidth = useRef(width);

  function resize(next: number, persist: boolean) {
    const value = clampWidth(next);
    currentWidth.current = value;
    setWidth(value);
    if (persist) {
      try {
        localStorage.setItem(`paperclip:pane-width:${pane.kind}`, String(value));
      } catch {
        // The current pane stays resized.
      }
    }
  }

  function startResize(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, start: event.clientX, width: currentWidth.current };
  }

  function finishResize(event: PointerEvent<HTMLElement>) {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    resize(currentWidth.current, true);
  }

  return (
    <section
      aria-label={pane.label}
      data-strip-pane={pane.id}
      data-active={active}
      data-pinned={pane.pinned || undefined}
      hidden={mobile && !active}
      tabIndex={-1}
      className="pane-strip-pane"
      style={{ "--pane-width": `${width}px` } as CSSProperties}
      onFocusCapture={(event) => {
        if (event.target instanceof Element && event.currentTarget.contains(event.target)
          && !event.target.closest("[data-pane-control]")) onSelect();
      }}
      onClick={(event) => {
        if (!event.defaultPrevented && event.target instanceof Element && event.currentTarget.contains(event.target)
          && !event.target.closest("[data-pane-control], a[href]")) onSelect();
      }}
    >
      {(onBack || !pane.pinned || canResize) && (
        <div className="flex shrink-0 items-center gap-2 border-b border-(--channels-first-line) px-2 py-1">
          {onBack && (
            <Button data-pane-control variant="ghost" size="sm" className={controlClass} onClick={onBack}>
              <ArrowLeft aria-hidden /> Back
            </Button>
          )}
          <span className="min-w-0 flex-1 truncate text-(length:--channels-first-type-meta) text-(--channels-first-secondary)">{pane.label}</span>
          {!pane.pinned && (
            <Button data-pane-control variant="ghost" size="icon-sm" className={controlClass}
              aria-label={`Close ${pane.label}`} aria-keyshortcuts="Meta+W" onClick={onClose}>
              <X aria-hidden />
            </Button>
          )}
          {canResize && (
            <div
              data-pane-control
              role="separator"
              tabIndex={0}
              aria-label={`Resize ${pane.label}`}
              aria-orientation="vertical"
              aria-valuemin={MIN_WIDTH}
              aria-valuemax={MAX_WIDTH}
              aria-valuenow={width}
              className="grid size-6 touch-none cursor-col-resize place-items-center rounded-(--channels-first-radius-control) hover:bg-(--channels-first-line) focus-visible:outline-2 focus-visible:outline-(--channels-first-running)"
              onPointerDown={startResize}
              onPointerMove={(event) => {
                if (drag.current?.pointer === event.pointerId) resize(drag.current.width + event.clientX - drag.current.start, false);
              }}
              onLostPointerCapture={finishResize}
              onPointerUp={finishResize}
              onPointerCancel={finishResize}
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const widths: Record<string, number> = {
                  ArrowLeft: width - KEYBOARD_STEP, ArrowRight: width + KEYBOARD_STEP,
                  Home: MIN_WIDTH, End: MAX_WIDTH,
                };
                const next = widths[event.key];
                if (typeof next !== "number") return;
                event.preventDefault();
                resize(next, true);
              }}
            >
              <span aria-hidden className="h-4 w-1 border-x border-current text-(--channels-first-secondary)" />
            </div>
          )}
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto overscroll-contain">
        {pane.content}
      </div>
    </section>
  );
}

/** The route owns pane identities and order. The strip owns geometry and focus. */
export function PaneStrip({ panes, activeId, mobile, hidden, focusRequest = 0, onSelect, onClose, onBack, label }: {
  panes: readonly StripPane[];
  activeId: string | null;
  mobile: boolean;
  hidden?: boolean;
  focusRequest?: number;
  onSelect: (id: string, options?: { fromFocus: boolean }) => void;
  onClose: (id: string) => void;
  onBack?: () => void;
  label: string;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const ordered = [...panes.filter((pane) => pane.pinned), ...panes.filter((pane) => !pane.pinned)];
  const previousActive = useRef<string | null>(null);
  const previousFocusRequest = useRef(focusRequest);
  const restoreFocus = useRef(false);
  const paneOrder = JSON.stringify(ordered.map((pane) => pane.id));

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !activeId || hidden) {
      previousActive.current = null;
      return;
    }
    const pane = [...scroller.children].find((child): child is HTMLElement =>
      child instanceof HTMLElement && child.dataset.stripPane === activeId);
    if (!pane) return;

    const reveal = () => {
      const viewport = scroller.getBoundingClientRect();
      const target = pane.getBoundingClientRect();
      if (target.left < viewport.left - 1 || target.right > viewport.right + 1) {
        scroller.scrollLeft += target.left - viewport.left;
      }
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(scroller);
    observer.observe(pane);
    if ((restoreFocus.current || previousActive.current !== activeId || previousFocusRequest.current !== focusRequest)
      && !pane.contains(document.activeElement) && !document.activeElement?.closest("[data-session-tabs]")) {
      pane.focus({ preventScroll: true });
    }
    restoreFocus.current = false;
    previousActive.current = activeId;
    previousFocusRequest.current = focusRequest;
    return () => observer.disconnect();
  }, [activeId, mobile, hidden, paneOrder, focusRequest]);

  function close(id: string) {
    restoreFocus.current = true;
    onClose(id);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing
      || event.metaKey === event.ctrlKey || event.altKey || event.shiftKey
      || !(event.target instanceof Element) || !event.currentTarget.contains(event.target)
      || isKeyboardShortcutTextInputTarget(event.target) || hasBlockingShortcutDialog()) return;
    const frame = event.target.closest<HTMLElement>("[data-strip-pane]");
    const index = ordered.findIndex((pane) => pane.id === frame?.dataset.stripPane);
    if (index < 0) return;
    const pane = ordered[index]!;
    if (event.key.toLowerCase() === "w" && !pane.pinned) {
      event.preventDefault();
      if (!event.repeat) close(pane.id);
    } else if (event.key === "[" || event.key === "]") {
      event.preventDefault();
      if (event.repeat) return;
      const next = ordered[index + (event.key === "[" ? -1 : 1)];
      if (next) onSelect(next.id);
    }
  }

  return (
    <div ref={scrollerRef} role="region" aria-label={label} data-pane-strip="" data-mobile={mobile} hidden={hidden} className="pane-strip"
      onKeyDown={onKeyDown}>
      {ordered.map((pane) => (
        <Pane key={pane.id} pane={pane} active={pane.id === activeId} mobile={mobile}
          canResize={!mobile && ordered.length > 1}
          onSelect={() => { if (pane.id !== activeId) onSelect(pane.id, { fromFocus: true }); }}
          onClose={() => close(pane.id)} onBack={mobile ? onBack : undefined} />
      ))}
    </div>
  );
}
