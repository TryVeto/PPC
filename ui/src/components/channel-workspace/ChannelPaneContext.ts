import { createContext } from "react";
import type { ChannelPane } from "./channel-pane-route";

export const OpenChannelPaneContext = createContext<((pane: ChannelPane) => void) | null>(null);
