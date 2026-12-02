import { createContext, useContext } from "react";
import type { SessionTabsState } from "./session-tabs-state";

export const OPEN_PLACE_PICKER = "paperclip:open-place-picker";

export const SessionTabsContext = createContext<{
  state: SessionTabsState;
  companyId: string;
  userId: string | null;
  prefix: string;
  select: (id: number, focus?: boolean) => void;
  close: (id: number, focus?: boolean) => void;
  reopen: () => void;
  reorder: (source: number, target: number) => void;
  open: (url: string, label?: string) => boolean;
  rename: (id: number, url: string, label: string) => void;
  go: (delta: number) => void;
} | null>(null);

export function useSessionTabs() {
  return useContext(SessionTabsContext);
}
