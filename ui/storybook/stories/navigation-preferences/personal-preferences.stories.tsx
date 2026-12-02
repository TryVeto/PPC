import type { Meta, StoryObj } from "@storybook/react-vite";
import { PreferencesSettings } from "@/pages/PreferencesSettings";
import { ShortcutsSettings } from "@/pages/ShortcutsSettings";
import { storybookAuthSession } from "../../fixtures/paperclipData";
import { prepareFixtureApi, type FixtureState } from "../../support/capability-gaps/api";

const meta = {
  id: "feature-personal-preferences",
  title: "Oversight and operation/Navigation, profile, and announcements/Personal preferences",
  component: PreferencesSettings,
  parameters: {
    layout: "padded",
    paperclip: {
      capabilities: ["navigation-preferences/preferences"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes: "Settings › Preferences (name, time zone, city, country, notes, and Send messages while an agent is working) and Settings › Shortcuts (click a shortcut to record a new key). API writes are simulated and retained only for this story.",
    },
  },
  beforeEach: ({ parameters }) => {
    let preference: Record<string, unknown> = {
      userId: storybookAuthSession.user.id,
      coordinatorWorkspaceEnabled: true,
      timeZone: "America/Los_Angeles",
      timeZoneSetByUser: parameters.zoneChosen === true,
      preferredName: parameters.empty === true ? null : "Michael",
      city: parameters.empty === true ? null : "San Francisco",
      country: parameters.empty === true ? null : "United States",
      notes: parameters.empty === true ? null : "Mornings are for deep work. Ping me on Slack for anything urgent.",
      enterWhileWorking: parameters.queue === true ? "queue" : "steer",
      updatedAt: null,
    };
    return prepareFixtureApi([
      { path: "/api/cli-auth/me", method: "GET", read: () => ({ userId: storybookAuthSession.user.id, source: "session", isInstanceAdmin: false }) },
      { path: "/api/workspace-preferences/me", method: "GET", read: () => preference },
      { path: /\/api\/companies\/[^/]+\/workspace-preferences\/me$/, method: "PUT", read: ({ body }) => {
        preference = { ...preference, ...body };
        return preference;
      } },
    ], parameters.fixtureState as FixtureState).cleanup;
  },
} satisfies Meta<typeof PreferencesSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Filled: Story = { name: "Preferences filled in" };
export const Empty: Story = { name: "Preferences empty", parameters: { empty: true } };
export const QueueWhileWorking: Story = { name: "Send messages set to Queue", parameters: { queue: true, zoneChosen: true } };
export const Loading: Story = { parameters: { fixtureState: "loading" } };
export const Shortcuts: Story = { name: "Shortcuts", render: () => <ShortcutsSettings /> };
