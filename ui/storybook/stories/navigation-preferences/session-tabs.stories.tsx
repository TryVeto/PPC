import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { SessionTabsBar } from "@/components/session-tabs/SessionTabsBar";
import { SessionTabsContext } from "@/components/session-tabs/SessionTabsContext";
import { closePlace, loadTabs, openPlace, reorderPlace, reopenPlace } from "@/components/session-tabs/session-tabs-state";

const home = { url: "/PAP/channels" };
const places = [
  "/PAP/inbox/mine", "/PAP/issues", "/PAP/sessions", "/PAP/routines", "/PAP/artifacts",
  "/PAP/agents/all", "/PAP/projects", "/PAP/wiki", "/PAP/ideas", "/PAP/retros", "/PAP/standup",
];

function SessionTabsPreview({ count }: { count: number }) {
  const [state, setState] = useState(() => places.slice(0, count - 1).reduce(
    (current, url) => openPlace(current, { url }), loadTabs(null, "PAP", home),
  ));
  return (
    <div data-channels-first="true" className="w-full [&>.session-tabs-bar]:h-(--sz-36px)">
      <SessionTabsContext.Provider value={{
        state,
        companyId: "storybook",
        userId: null,
        prefix: "PAP",
        select: (id) => setState((current) => ({ ...current, active: id })),
        close: (id) => setState((current) => closePlace(current, id, home)),
        reopen: () => setState(reopenPlace),
        reorder: (source, target) => setState((current) => reorderPlace(current, source, target)),
        open: () => false,
        go: () => {},
        rename: () => {},
      }}>
        <SessionTabsBar />
      </SessionTabsContext.Provider>
    </div>
  );
}

const meta = {
  id: "navigation-session-tabs",
  title: "Oversight and operation/Navigation, profile, and announcements/Product/Session tabs",
  component: SessionTabsPreview,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["navigation-preferences/navigation"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Uses the shipped tab bar with invented destinations. The app browser tests cover workspace navigation and persistence.",
    },
  },
} satisfies Meta<typeof SessionTabsPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FivePlaces: Story = { args: { count: 5 } };
export const Overflow: Story = { args: { count: 12 } };
