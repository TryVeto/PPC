import type { Snippet } from "@paperclipai/shared";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { SNIPPETS_SETTINGS_PATH } from "@/api/snippets";
import { usePersonalSnippets } from "@/hooks/usePersonalSnippets";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { Link } from "@/lib/router";
import { filterSnippets } from "@/lib/snippet-trigger";
import { cn } from "@/lib/utils";

export interface SnippetAnchor {
  node: Node;
  input: HTMLElement;
  start: number;
  end: number;
  query: string;
  x: number;
  top: number;
  bottom: number;
}

function sameTrigger(a: SnippetAnchor | null, b: SnippetAnchor | null) {
  return a !== null && b !== null && a.node === b.node && a.start === b.start;
}

const EMPTY_SNIPPETS: readonly Snippet[] = [];

export function useSnippetPicker(enabled: boolean, replace: (anchor: SnippetAnchor, text: string) => void) {
  const id = useId();
  const listId = `${id}-snippets`;
  const popup = useRef<HTMLDivElement>(null);
  const manage = useRef<HTMLAnchorElement>(null);
  const active = useRef<SnippetAnchor | null>(null);
  const dismissed = useRef<SnippetAnchor | null>(null);
  const [anchor, setAnchor] = useState<SnippetAnchor | null>(null);
  const [index, setIndex] = useState(0);
  const snippets = usePersonalSnippets(enabled && anchor !== null);
  const items = snippets.data?.snippets ?? EMPTY_SNIPPETS;
  const options = useMemo(() => filterSnippets(items, anchor?.query ?? ""), [items, anchor?.query]);
  const selected = Math.min(index, options.length - 1);
  const open = enabled && anchor !== null;
  const optionId = selected >= 0 ? `${listId}-${options[selected].id}` : undefined;

  const close = useCallback(() => {
    dismissed.current = active.current;
    active.current = null;
    setAnchor(null);
  }, []);

  const update = useCallback((next: SnippetAnchor | null, fromInput: boolean) => {
    if (!enabled) return;
    if (next === null) {
      dismissed.current = null;
      active.current = null;
      setAnchor(null);
      return;
    }
    if (sameTrigger(next, dismissed.current)) return;
    if (!fromInput && !sameTrigger(next, active.current)) {
      if (active.current) close();
      return;
    }
    dismissed.current = null;
    if (!sameTrigger(next, active.current) || next.query !== active.current?.query) setIndex(0);
    active.current = next;
    setAnchor(next);
  }, [close, enabled]);

  useEffect(() => {
    if (!enabled && active.current) close();
  }, [close, enabled]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup.current?.contains(event.target)) close();
    };
    const focusAway = (event: FocusEvent) => {
      if (event.target instanceof Node && !popup.current?.contains(event.target)
        && !active.current?.input.contains(event.target)) close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", focusAway);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", focusAway);
    };
  }, [close, open]);

  useEffect(() => {
    if (!open || !anchor) return;
    const input = anchor.input;
    input.setAttribute("aria-controls", listId);
    if (optionId) input.setAttribute("aria-activedescendant", optionId);
    document.getElementById(optionId ?? "")?.scrollIntoView?.({ block: "nearest" });
    return () => {
      if (input.getAttribute("aria-controls") === listId) input.removeAttribute("aria-controls");
      if (optionId && input.getAttribute("aria-activedescendant") === optionId) input.removeAttribute("aria-activedescendant");
    };
  }, [anchor?.input, listId, open, optionId]);

  const pick = (text: string) => {
    const current = active.current;
    if (!current || !snippets.data) return;
    close();
    replace(current, text);
  };

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!open || !active.current || event.nativeEvent.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return false;
    const { key } = event;
    if (key === "Escape") close();
    else if (key === "Tab" && (event.shiftKey || selected < 0)) manage.current?.focus();
    else if (key === "ArrowDown" && selected >= 0) setIndex(Math.min(selected + 1, options.length - 1));
    else if (key === "ArrowUp" && selected >= 0) setIndex(Math.max(selected - 1, 0));
    else if ((key === "Enter" || key === "Tab") && !event.shiftKey) {
      if (selected >= 0) pick(options[selected].text);
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  const viewport = open ? window.visualViewport : null;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportWidth = open ? viewport?.width ?? window.innerWidth : 0;
  const roomAbove = anchor ? anchor.top - viewportTop : 0;
  const above = roomAbove >= 112 || (anchor && roomAbove > (viewport?.height ?? (open ? window.innerHeight : 0)) / 2);
  const space = anchor && (above ? roomAbove : (viewport?.height ?? (open ? window.innerHeight : 0)) + viewportTop - anchor.bottom);
  const width = Math.min(340, viewportWidth - 16);

  const menu = open && anchor ? createPortal(
    <div
      ref={popup}
      data-paperclip-floating-ui=""
      className={cn("pointer-events-auto fixed z-(--z-9999) flex flex-col rounded-lg border border-border bg-popover p-1 shadow-(--rf-overlay-shadow)", ANALYTICS_MASK_CLASS)}
      style={{
        width,
        left: Math.max(viewportLeft + 8, Math.min(anchor.x, viewportLeft + viewportWidth - width - 8)),
        top: above ? anchor.top - 6 : anchor.bottom + 6,
        transform: above ? "translateY(-100%)" : undefined,
        maxHeight: Math.min(320, Math.max(48, (space ?? 0) - 14)),
      }}
      onWheelCapture={event => event.stopPropagation()}
      onTouchMove={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        anchor.input.focus();
        close();
      }}
    >
      <div id={listId} role="listbox" aria-label="Snippets" className="min-h-0 overflow-y-auto overscroll-contain">
        {options.map((option, i) => (
          <button
            key={option.id}
            id={`${listId}-${option.id}`}
            type="button"
            tabIndex={-1}
            role="option"
            aria-selected={i === selected}
            className={cn("flex w-full flex-col rounded-md border border-transparent px-2.5 py-1.5 text-left text-sm hover:bg-accent/50", i === selected && "border-border bg-accent")}
            onMouseDown={event => event.preventDefault()}
            onMouseEnter={() => setIndex(i)}
            onClick={() => pick(option.text)}
          >
            <span className="w-full truncate">{option.name}</span>
            <span className="w-full truncate text-xs text-muted-foreground">{option.text.replace(/\s+/g, " ")}</span>
          </button>
        ))}
      </div>
      {options.length === 0 && (
        <div role="status" className="px-2.5 py-1.5 text-xs text-muted-foreground">
          {snippets.error ? "Could not load snippets." : snippets.data ? "No matching snippets" : "Loading snippets…"}
        </div>
      )}
      <Link ref={manage} to={SNIPPETS_SETTINGS_PATH} className="rounded-md px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground" onClick={close}>
        Manage snippets
      </Link>
    </div>,
    document.body,
  ) : null;

  return { update, close, onKeyDown, menu, open };
}
