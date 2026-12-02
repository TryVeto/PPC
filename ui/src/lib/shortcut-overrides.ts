/**
 * Keyboard shortcuts the person has set on Settings › Shortcuts, kept per
 * browser in localStorage so the key handler can read them synchronously.
 *
 * A binding is a string: a key, optionally led by modifiers, e.g. "n", "/",
 * "?", "Mod+k", "Alt+Shift+N". "Mod" is ⌘ on Apple and Ctrl elsewhere. Letters
 * are lowercase; Shift is written only for letters and named keys, because
 * for punctuation the shifted character ("?") already says it.
 */

export const SHORTCUT_OVERRIDES_STORAGE_KEY = "paperclip.shortcut-bindings.v1";

export type ShortcutOverrides = Record<string, string>;

const listeners = new Set<() => void>();
let cache: ShortcutOverrides | null = null;
let storageListenerAttached = false;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function parse(raw: string | null): ShortcutOverrides {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: ShortcutOverrides = {};
    for (const [id, binding] of Object.entries(value as Record<string, unknown>)) {
      if (typeof binding === "string" && binding.length > 0 && binding.length <= 40) result[id] = binding;
    }
    return result;
  } catch {
    return {};
  }
}

const EMPTY: ShortcutOverrides = Object.freeze({}) as ShortcutOverrides;

export function readShortcutOverrides(): ShortcutOverrides {
  if (cache) return cache;
  const store = storage();
  if (!store) return EMPTY;
  try {
    cache = parse(store.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY));
  } catch {
    cache = {};
  }
  return cache;
}

function emit() {
  for (const listener of listeners) listener();
}

export function writeShortcutOverrides(next: ShortcutOverrides) {
  cache = { ...next };
  const store = storage();
  try {
    if (Object.keys(cache).length === 0) store?.removeItem(SHORTCUT_OVERRIDES_STORAGE_KEY);
    else store?.setItem(SHORTCUT_OVERRIDES_STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // Private windows can refuse storage; the change still holds for this page.
  }
  emit();
}

export function subscribeShortcutOverrides(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageListenerAttached && typeof window !== "undefined") {
    storageListenerAttached = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== SHORTCUT_OVERRIDES_STORAGE_KEY) return;
      cache = null;
      emit();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

export function resetShortcutOverridesCacheForTests() {
  cache = null;
}

export function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "OS", "Hyper", "Super", "AltGraph"]);

/** The binding a key press makes, or null for a press of a modifier alone. */
export function bindingFromEvent(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): string | null {
  const { key } = event;
  if (!key || MODIFIER_KEYS.has(key) || key === "Dead" || key === "Unidentified") return null;
  const apple = isApplePlatform();
  const mod = apple ? event.metaKey : event.ctrlKey;
  // The other platform modifier (Ctrl on Mac) has no slot; treat it as Mod too
  // so a binding still matches what was pressed.
  const anyMod = mod || (apple ? event.ctrlKey : event.metaKey);
  const isLetter = /^[a-z]$/i.test(key);
  const isNamed = key.length > 1;
  const parts: string[] = [];
  if (anyMod) parts.push("Mod");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey && (isLetter || isNamed)) parts.push("Shift");
  parts.push(key === " " ? "Space" : key === "+" ? "Plus" : isLetter ? key.toLowerCase() : key);
  return parts.join("+");
}

/** Whether a key press is this binding. */
export function matchesBinding(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, binding: string): boolean {
  return bindingFromEvent(event) === binding;
}

const KEY_LABELS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Escape: "Esc",
  Backspace: "⌫",
  Delete: "Del",
  Space: "Space",
  Plus: "+",
};

/** Keycaps for a binding, e.g. "Mod+Shift+f" → ["⌘", "⇧", "F"]. */
export function bindingKeycaps(binding: string): string[] {
  const parts = binding.split("+").filter(Boolean);
  const apple = isApplePlatform();
  return parts.map((part) => {
    if (part === "Mod") return apple ? "⌘" : "Ctrl";
    if (part === "Alt") return apple ? "⌥" : "Alt";
    if (part === "Shift") return "⇧";
    if (KEY_LABELS[part]) return KEY_LABELS[part];
    return part.length === 1 ? part.toUpperCase() : part;
  });
}
