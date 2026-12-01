import { useEffect } from "react";
import {
  focusPageSearchShortcutTarget,
  hasBlockingShortcutDialog,
  isKeyboardShortcutTextInputTarget,
  isModifierOnlyKey,
} from "../lib/keyboardShortcuts";
import { findNavShortcutByKey, navShortcutKey, type NavShortcutId } from "../lib/nav-shortcuts";
import { GO_TO_PREFIX, globalShortcutForEvent } from "../lib/shortcut-bindings";

interface ShortcutHandlers {
  onNewIssue?: () => void;
  onSearch?: () => void;
  onToggleSidebar?: () => void;
  onTogglePanel?: () => void;
  onShowShortcuts?: () => void;
  onGoToInbox?: () => void;
  /**
   * G then a letter from NAV_SHORTCUTS (g h, g b, g l...). G I goes to
   * `onGoToInbox` when that is given, so callers can keep their own inbox
   * routing.
   */
  onGoTo?: (destination: NavShortcutId) => void;
}

/** Armed keys that only mean something on the issue detail page (g c focuses
 *  the comment composer there). Globally they are swallowed so they don't
 *  fall through to bare shortcuts such as C for a new task. */
const ISSUE_DETAIL_ONLY_CHORD_KEYS = new Set(["c", "f"]);

export function useKeyboardShortcuts({
  onNewIssue,
  onSearch,
  onToggleSidebar,
  onTogglePanel,
  onShowShortcuts,
  onGoToInbox,
  onGoTo,
}: ShortcutHandlers) {
  useEffect(() => {
    // g → letter chord state. IssueDetail runs its own capture-phase handler
    // with extra chords (g c, g f) and stops propagation when it handles one,
    // so this bubble-phase chord only sees those outside the issue detail page.
    let goChordArmed = false;
    let goChordTimeout: number | null = null;
    const clearGoChordTimeout = () => {
      if (goChordTimeout !== null) {
        window.clearTimeout(goChordTimeout);
        goChordTimeout = null;
      }
    };
    const disarmGoChord = () => {
      goChordArmed = false;
      clearGoChordTimeout();
    };
    const armGoChord = () => {
      goChordArmed = true;
      clearGoChordTimeout();
      goChordTimeout = window.setTimeout(() => {
        goChordArmed = false;
        goChordTimeout = null;
      }, 1200);
    };
    const chordEnabled = Boolean(onGoToInbox || onGoTo);

    /** Returns true when the key was consumed by the go chord. */
    function handleGoChord(e: KeyboardEvent): boolean {
      if (e.metaKey || e.ctrlKey || e.altKey || isModifierOnlyKey(e.key)) return false;
      if (hasBlockingShortcutDialog() || isKeyboardShortcutTextInputTarget(e.target)) {
        if (goChordArmed) disarmGoChord();
        return false;
      }

      const key = e.key.toLowerCase();
      if (key === GO_TO_PREFIX) {
        armGoChord();
        return true;
      }
      if (!goChordArmed) return false;

      disarmGoChord();
      if (key === navShortcutKey("inbox") && onGoToInbox) {
        e.preventDefault();
        onGoToInbox();
        return true;
      }
      const destination = findNavShortcutByKey(key);
      if (destination && onGoTo) {
        e.preventDefault();
        onGoTo(destination.id);
        return true;
      }
      if (ISSUE_DETAIL_ONLY_CHORD_KEYS.has(key)) {
        e.preventDefault();
        return true;
      }
      return false;
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) {
        disarmGoChord();
        return;
      }

      if (chordEnabled && handleGoChord(e)) return;

      // ⌘\ (Ctrl+\ elsewhere) → Collapse or expand the sidebar, even while typing
      if (e.key === "\\" && (e.metaKey || e.ctrlKey) && !e.altKey && !hasBlockingShortcutDialog()) {
        e.preventDefault();
        onToggleSidebar?.();
        return;
      }

      // Don't fire shortcuts when typing in inputs
      if (isKeyboardShortcutTextInputTarget(e.target)) {
        return;
      }

      // Don't fire shortcuts over a modal dialog. The dialog owns the
      // keyboard until it closes (Escape or its own controls).
      if (hasBlockingShortcutDialog()) {
        return;
      }

      const action = globalShortcutForEvent(e);
      if (!action) return;
      e.preventDefault();
      switch (action) {
        case "search":
          // Page search when available, otherwise quick search
          if (!focusPageSearchShortcutTarget()) onSearch?.();
          return;
        case "showShortcuts":
          onShowShortcuts?.();
          return;
        case "newTask":
          onNewIssue?.();
          return;
        case "toggleSidebar":
          onToggleSidebar?.();
          return;
        case "togglePanel":
          onTogglePanel?.();
          return;
      }
    }

    const handlePointerDown = () => disarmGoChord();
    const handleFocusIn = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target !== document.body) disarmGoChord();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      disarmGoChord();
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onNewIssue, onSearch, onToggleSidebar, onTogglePanel, onShowShortcuts, onGoToInbox, onGoTo]);
}
