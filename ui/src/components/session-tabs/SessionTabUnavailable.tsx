import { createPath, useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useSessionTabs } from "./SessionTabsContext";
import { placeLabel } from "./SessionTabsBar";
import { activeTab, currentEntry, placeKey } from "./session-tabs-state";

export function SessionTabUnavailable({ fallback, label }: {
  fallback?: React.ReactNode;
  label?: string;
}) {
  const tabs = useSessionTabs();
  const location = useLocation();
  const tab = tabs && activeTab(tabs.state);
  if (!tabs || !tab) return fallback;
  const url = currentEntry(tab).url;
  if (placeKey(url) !== placeKey(createPath(location))) return fallback;
  return <div role="status" className="flex min-w-0 items-center gap-2 p-4 text-(length:--channels-first-type-meta)">
    <span className="truncate">{tab.label ?? label ?? placeLabel(url)} no longer exists</span>
    <Button type="button" variant="ghost" size="sm" onClick={() => tabs.close(tab.id, true)}>Close</Button>
  </div>;
}
