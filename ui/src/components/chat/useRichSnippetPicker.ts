import { useEffect, useMemo, useRef, type RefObject } from "react";
import { createRootEditorSubscription$, realmPlugin } from "@mdxeditor/editor";
import { $getNearestNodeFromDOMNode, $isTextNode, type LexicalEditor } from "lexical";
import { findSnippetTrigger } from "@/lib/snippet-trigger";
import { useSnippetPicker } from "./SnippetPicker";

const captureEditor = realmPlugin<{ editor: RefObject<LexicalEditor | null> }>({
  init(realm, params) {
    if (!params) return;
    realm.pub(createRootEditorSubscription$, [editor => {
      params.editor.current = editor;
      return () => { params.editor.current = null; };
    }]);
  },
});

export function useRichSnippetPicker(
  enabled: boolean,
  container: RefObject<HTMLDivElement | null>,
  inCode: (root: HTMLElement) => boolean,
) {
  const editor = useRef<LexicalEditor>(null);
  const plugin = useMemo(() => captureEditor({ editor }), []);
  const { update, open, ...picker } = useSnippetPicker(enabled, (anchor, text) => {
    editor.current?.update(() => {
      const node = $getNearestNodeFromDOMNode(anchor.node);
      if (!$isTextNode(node) || !anchor.input.contains(anchor.node)
        || node.getTextContent().slice(anchor.start, anchor.end) !== `;${anchor.query}`) return;
      node.select(anchor.start, anchor.end).insertRawText(text);
    }, { discrete: true });
  });

  useEffect(() => {
    const root = container.current;
    if (!enabled || !root) return;
    let frame = 0;
    function check(fromInput: boolean) {
      if (!root || !root.contains(document.activeElement)) return;
      const selection = window.getSelection();
      const node = selection?.anchorNode;
      const input = root.querySelector<HTMLElement>('[contenteditable="true"]');
      if (!selection?.isCollapsed || !node || node.nodeType !== Node.TEXT_NODE || !input?.contains(node) || inCode(root)) {
        update(null, fromInput);
        return;
      }
      const trigger = findSnippetTrigger(node.textContent ?? "", selection.anchorOffset);
      if (!trigger) {
        update(null, fromInput);
        return;
      }
      if (trigger.start === 0) {
        // Lexical splits formatted inline text into separate DOM nodes.
        const block = node.parentElement?.closest("p, li, h1, h2, h3, h4, h5, h6, blockquote") ?? input;
        const prefix = document.createRange();
        prefix.selectNodeContents(block);
        prefix.setEnd(node, 0);
        const preceding = prefix.cloneContents();
        const walker = document.createTreeWalker(preceding, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
          acceptNode: current => current.nodeName === "BR" || (current.nodeType === Node.TEXT_NODE && current.textContent)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP,
        });
        const last = walker.lastChild();
        if (last?.nodeType === Node.TEXT_NODE && /\S$/.test(last.textContent ?? "")) {
          update(null, fromInput);
          return;
        }
      }

      const caret = document.createRange();
      caret.setStart(node, trigger.end - 1);
      caret.setEnd(node, trigger.end);
      const rect = caret.getBoundingClientRect?.() ?? input.getBoundingClientRect();
      update({ ...trigger, node, input, x: rect.right, top: rect.top, bottom: rect.bottom }, fromInput);
    }
    const onInput = (event: Event) => {
      if ((event as InputEvent).isComposing) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => check(true));
    };
    const onPositionChange = () => check(false);
    window.addEventListener("resize", onPositionChange);
    window.addEventListener("scroll", onPositionChange, true);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", onPositionChange);
    viewport?.addEventListener("scroll", onPositionChange);
    root.addEventListener("input", onInput);
    root.addEventListener("compositionend", onInput);
    document.addEventListener("selectionchange", onPositionChange);
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener("input", onInput);
      root.removeEventListener("compositionend", onInput);
      document.removeEventListener("selectionchange", onPositionChange);
      window.removeEventListener("resize", onPositionChange);
      window.removeEventListener("scroll", onPositionChange, true);
      viewport?.removeEventListener("resize", onPositionChange);
      viewport?.removeEventListener("scroll", onPositionChange);
    };
  }, [container, enabled, inCode, update]);

  return { ...picker, open, plugin };
}
