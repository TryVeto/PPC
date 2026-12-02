import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, type ComponentProps } from "react";
import { Textarea } from "@/components/ui/textarea";
import { findSnippetTrigger, replaceSnippetTrigger } from "@/lib/snippet-trigger";
import { useSnippetPicker } from "./SnippetPicker";

function textareaCaret(input: HTMLTextAreaElement, caret: number) {
  const style = getComputedStyle(input);
  const bounds = input.getBoundingClientRect();
  const mirror = document.createElement("div");
  for (const key of [
    "direction", "font", "line-height", "letter-spacing", "word-spacing", "text-align",
    "text-indent", "text-transform", "tab-size", "padding-top", "padding-right", "padding-bottom", "padding-left",
  ]) mirror.style.setProperty(key, style.getPropertyValue(key));
  Object.assign(mirror.style, {
    position: "fixed",
    visibility: "hidden",
    pointerEvents: "none",
    boxSizing: "border-box",
    whiteSpace: input.wrap === "off" ? "pre" : "pre-wrap",
    overflowWrap: "break-word",
    width: `${input.clientWidth}px`,
    top: `${bounds.top + input.clientTop - input.scrollTop}px`,
    left: `${bounds.left + input.clientLeft - input.scrollLeft}px`,
  });
  mirror.append(input.value.slice(0, caret));
  const marker = document.createElement("span");
  marker.textContent = input.value.slice(caret) || "\u200b";
  mirror.append(marker);
  document.body.append(mirror);
  const rect = marker.getClientRects()[0];
  mirror.remove();
  return rect ? { x: style.direction === "rtl" ? rect.right : rect.left, top: rect.top, bottom: rect.bottom }
    : { x: bounds.left, top: bounds.top, bottom: bounds.bottom };
}

type SnippetTextareaProps = ComponentProps<"textarea"> & {
  value: string;
  onInsertSnippet: (value: string) => void;
  unstyled?: boolean;
  snippetsEnabled?: boolean;
};

export function SnippetTextarea({
  ref, value, onInsertSnippet, unstyled, snippetsEnabled = true, onChange, onSelect, onKeyDown, onScroll, ...props
}: SnippetTextareaProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  useImperativeHandle(ref, () => input.current!, [unstyled]);
  const { open, menu, update, onKeyDown: snippetKey } = useSnippetPicker(
    snippetsEnabled && !props.disabled && !props.readOnly,
    (anchor, text) => {
      const field = input.current;
      if (!field || field !== anchor.node || field.selectionStart !== anchor.end || field.selectionEnd !== anchor.end
        || field.value.slice(anchor.start, anchor.end) !== `;${anchor.query}`) return;
      const next = replaceSnippetTrigger(field.value, anchor, text);
      if (next.value === field.value) return;
      pendingCaret.current = next.caret;
      onInsertSnippet(next.value);
    },
  );

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    input.current?.focus();
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [value]);

  const check = useCallback((field: HTMLTextAreaElement, fromInput: boolean) => {
    const caret = field.selectionStart;
    const trigger = caret === field.selectionEnd && findSnippetTrigger(field.value, caret);
    update(trigger ? { ...trigger, ...textareaCaret(field, caret), input: field, node: field } : null, fromInput);
  }, [update]);

  useEffect(() => {
    if (!open) return;
    const reposition = () => {
      if (input.current) check(input.current, false);
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      window.visualViewport?.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("scroll", reposition);
    };
  }, [open, check]);

  const Field = unstyled ? "textarea" : Textarea;
  return (
    <>
      <Field
        {...props}
        ref={input}
        value={value}
        onChange={event => {
          onChange?.(event);
          if (snippetsEnabled && !(event.nativeEvent as InputEvent).isComposing) check(event.currentTarget, true);
        }}
        onSelect={event => {
          onSelect?.(event);
          if (snippetsEnabled) check(event.currentTarget, false);
        }}
        onScroll={event => {
          onScroll?.(event);
          if (open) check(event.currentTarget, false);
        }}
        onKeyDown={event => {
          if (!snippetKey(event)) onKeyDown?.(event);
        }}
      />
      {menu}
    </>
  );
}
