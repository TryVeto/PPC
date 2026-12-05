import { useSessionTabs } from "./session-tabs/SessionTabsContext";
import { useChannelsFirstLayout } from "@/lib/channels-first-preference";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Link } from "@/lib/router";
import { HISTORY_SHORTCUTS, NAV_SHORTCUTS, modKeyLabel, newSessionKeys, type NavShortcut } from "@/lib/nav-shortcuts";
import { GLOBAL_SHORTCUTS, GO_TO_PREFIX, bindingsFor, goToShortcutId, useShortcutOverrides } from "@/lib/shortcut-bindings";
import { bindingKeycaps, type ShortcutOverrides } from "@/lib/shortcut-overrides";

export interface ShortcutEntry {
  keys: string[];
  label: string;
  /** Render keys as a simultaneous chord (joined with "+") rather than a
   *  "then" sequence. */
  combo?: boolean;
}

export interface ShortcutSection {
  title: string;
  shortcuts: ShortcutEntry[];
}

/** Global shortcuts with fixed keys, shown beside the ones a person can set. */
export function fixedGlobalShortcuts(): ShortcutEntry[] {
  return [
    { keys: newSessionKeys(), label: "New session", combo: true },
    { keys: ["q"], label: "Quick add a task" },
    { keys: ["⇧", "q"], label: "Ramble tasks out loud", combo: true },
    { keys: ["⌥", "Space"], label: "Quick add from anywhere, even mid-typing", combo: true },
    { keys: ["⌥", "⇧", "R"], label: "Quick Ramble from anywhere", combo: true },
    { keys: [modKeyLabel(), "\\"], label: "Collapse or expand sidebar", combo: true },
    { keys: [modKeyLabel(), "."], label: "Toggle focus mode on desktop", combo: true },
    ...HISTORY_SHORTCUTS.map(({ key, label }) => ({
      keys: [modKeyLabel(), key],
      label,
      combo: true,
    })),
  ];
}

/** A go-to destination's name, following the channels-first layout when it is on. */
export function goToLabel(shortcut: Pick<NavShortcut, "id" | "label">, channelsFirst = false): string {
  if (!channelsFirst) return shortcut.label;
  if (shortcut.id === "home") return "Channels";
  if (shortcut.id === "overview") return "Inbox";
  if (shortcut.id === "chats") return "Agent chats";
  if (shortcut.id === "agents") return "Agents";
  return shortcut.label;
}

/** Shortcuts that belong to one page and keep fixed keys. */
export const PAGE_SHORTCUT_SECTIONS: ShortcutSection[] = [
  {
    title: "Inbox",
    shortcuts: [
      { keys: ["j"], label: "Move down" },
      { keys: ["↓"], label: "Move down" },
      { keys: ["k"], label: "Move up" },
      { keys: ["↑"], label: "Move up" },
      { keys: ["←"], label: "Collapse selected group" },
      { keys: ["→"], label: "Expand selected group" },
      { keys: ["Enter"], label: "Open selected item" },
      { keys: ["a"], label: "Archive item" },
      { keys: ["y"], label: "Archive item" },
      { keys: ["r"], label: "Mark as read" },
      { keys: ["U"], label: "Mark as unread" },
    ],
  },
  {
    title: "Sessions",
    shortcuts: [
      { keys: [modKeyLabel(), "T"], label: "New session pane", combo: true },
      { keys: [modKeyLabel(), "W"], label: "Close focused pane", combo: true },
    ],
  },
  {
    title: "Task detail",
    shortcuts: [
      { keys: ["y"], label: "Quick-archive back to inbox" },
      { keys: ["g", "i"], label: "Go to inbox" },
      { keys: ["g", "c"], label: "Focus comment composer" },
    ],
  },
  {
    title: "Decisions",
    shortcuts: [
      { keys: ["j"], label: "Move down" },
      { keys: ["↓"], label: "Move down" },
      { keys: ["k"], label: "Move up" },
      { keys: ["↑"], label: "Move up" },
      { keys: ["Enter"], label: "Open or close selected decision" },
      { keys: ["x"], label: "Dismiss selected decision" },
    ],
  },
];

export function buildSections(overrides: ShortcutOverrides, channelsFirst = false, sessionTabs = false): ShortcutSection[] {
  return [
    {
      title: "Global",
      shortcuts: [
        { keys: [modKeyLabel(), "K"], label: "Command menu", combo: true },
        ...GLOBAL_SHORTCUTS.flatMap((shortcut) => bindingsFor(shortcut.id, overrides).map((binding) => {
          const keys = bindingKeycaps(binding);
          return { keys, label: shortcut.label, combo: keys.length > 1 };
        })),
        ...fixedGlobalShortcuts(),
        { keys: [modKeyLabel(), "⇧", "F"], label: "Send feedback", combo: true },
      ],
    },
    {
      title: "Go to",
      shortcuts: NAV_SHORTCUTS.map((shortcut) => ({
        keys: [GO_TO_PREFIX, bindingsFor(goToShortcutId(shortcut.id), overrides)[0] ?? shortcut.key],
        label: goToLabel(shortcut, channelsFirst),
      })),
    },
    ...(sessionTabs ? [{
      title: "Open places",
      shortcuts: [
        { keys: ["⌘", "T"], label: "New tab outside Sessions", combo: true },
        { keys: ["⌘", "1–9"], label: "Select a tab", combo: true },
        { keys: ["Ctrl", "Tab"], label: "Next tab", combo: true },
        { keys: ["Ctrl", "⇧", "Tab"], label: "Previous tab", combo: true },
        { keys: ["⌘", "⇧", "T"], label: "Reopen closed tab", combo: true },
        { keys: ["⌘", "W"], label: "Close the focused pane or tab", combo: true },
      ],
    }] : []),
    ...PAGE_SHORTCUT_SECTIONS,
  ];
}

export function KeyCap({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-input px-1 font-mono text-(length:--text-micro) font-medium text-muted-foreground">
      {children.length === 1 ? children.toUpperCase() : children}
    </kbd>
  );
}

export function KeyboardShortcutsCheatsheetContent({ onNavigate }: { onNavigate?: () => void } = {}) {
  const overrides = useShortcutOverrides();
  const channelsFirst = useChannelsFirstLayout();
  const sessionTabs = useSessionTabs() !== null;
  const sections = buildSections(overrides, channelsFirst, sessionTabs);
  return (
    <>
      <div className="divide-y divide-border border-t border-border">
        {sections.map((section) => (
          <div key={section.title} className="px-5 py-3">
            <h3 className="mb-2 text-(length:--text-micro) font-semibold text-muted-foreground">
              {section.title}
            </h3>
            <div className="space-y-1">
              {section.shortcuts.map((shortcut) => (
                <div
                  key={shortcut.label + shortcut.keys.join()}
                  className="flex min-h-6 items-center justify-between gap-4"
                >
                  <span className="text-sm text-foreground">{shortcut.label}</span>
                  <div className="flex items-center gap-1">
                    {shortcut.keys.map((key, i) => (
                      <span key={`${key}-${i}`} className="flex items-center gap-1">
                        {i > 0 && (
                          <span className="text-xs text-(--rf-ink-3)">
                            {shortcut.combo ? "+" : "then"}
                          </span>
                        )}
                        <KeyCap>{key}</KeyCap>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="border-t border-border px-5 py-3">
        <p className="text-xs text-muted-foreground">
          Press <KeyCap>Esc</KeyCap> to close &middot; Shortcuts are off while you type in a field &middot;{" "}
          <Link to="/company/settings/shortcuts" onClick={onNavigate} className="underline underline-offset-2 hover:text-foreground">
            Change shortcuts
          </Link>
        </p>
      </div>
    </>
  );
}

export function KeyboardShortcutsCheatsheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md max-h-5/6 gap-0 overflow-hidden overflow-y-auto rounded-xl bg-(--rf-raised) p-0 shadow-(--rf-overlay-shadow)"
        showCloseButton={false}
      >
        <DialogHeader className="px-5 pt-5 pb-3">
          <DialogTitle className="text-base">Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <KeyboardShortcutsCheatsheetContent onNavigate={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
