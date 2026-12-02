import { createContext, useContext } from "react";

export type ChatRailSelection = { canvasId: string; title: string; text: string };
export const ChatRailSelectionContext = createContext<((selection: ChatRailSelection, opener: HTMLButtonElement) => void) | null>(null);

export function useChatRailSelection() {
  return useContext(ChatRailSelectionContext);
}
