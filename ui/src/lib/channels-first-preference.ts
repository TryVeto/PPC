import { useSyncExternalStore } from "react";

const storageKey = "paperclip:channels-first-layout";
const listeners = new Set<() => void>();
let inMemory: boolean | undefined;

function readPreference() {
  try {
    return localStorage.getItem(storageKey) === "true";
  } catch {
    return inMemory ?? false;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function setChannelsFirstLayout(enabled: boolean) {
  inMemory = enabled;
  try {
    localStorage.setItem(storageKey, String(enabled));
  } catch {
    // Apply immediately even when browser storage is unavailable.
  }
  listeners.forEach((listener) => listener());
}

export function useChannelsFirstLayout() {
  return useSyncExternalStore(subscribe, readPreference, () => false);
}
