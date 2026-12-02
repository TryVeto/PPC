import { useSyncExternalStore } from "react";

const key = "paperclip:sessionTabs";
const listeners = new Set<() => void>();
let fallback = false;

export function readSessionTabsPreference(storage: Pick<Storage, "getItem"> = {
  getItem: (name) => window.localStorage.getItem(name),
}) {
  try { return storage.getItem(key) === "true"; } catch { return fallback; }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function setSessionTabsPreference(enabled: boolean) {
  fallback = enabled;
  try { window.localStorage.setItem(key, String(enabled)); } catch { /* Keep the in-memory setting. */ }
  listeners.forEach((listener) => listener());
}

export function useSessionTabsPreference() {
  return useSyncExternalStore(subscribe, readSessionTabsPreference, () => false);
}
