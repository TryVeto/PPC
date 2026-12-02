import { useCallback, useEffect, useState } from "react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { Button } from "@/components/ui/button";
import { KeyCap, PAGE_SHORTCUT_SECTIONS, fixedGlobalShortcuts, type ShortcutEntry } from "@/components/KeyboardShortcutsCheatsheet";
import {
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/settings/SettingsGroup";
import { modKeyLabel } from "@/lib/nav-shortcuts";
import {
  GLOBAL_SHORTCUTS,
  GO_TO_PREFIX,
  GO_TO_SHORTCUTS,
  bindingsFor,
  checkBinding,
  isShortcutOverridden,
  resetAllShortcutBindings,
  resetShortcutBinding,
  setShortcutBinding,
  useShortcutOverrides,
  type RebindableShortcut,
} from "@/lib/shortcut-bindings";
import { bindingKeycaps } from "@/lib/shortcut-overrides";
import { cn } from "@/lib/utils";

function Keys({ keys, joiner }: { keys: string[]; joiner: "+" | "then" }) {
  return (
    <span className="flex items-center gap-1">
      {keys.map((key, i) => (
        <span key={`${key}-${i}`} className="flex items-center gap-1">
          {i > 0 ? <span className="text-xs text-muted-foreground">{joiner}</span> : null}
          <KeyCap>{key}</KeyCap>
        </span>
      ))}
    </span>
  );
}

function FixedRow({ entry }: { entry: ShortcutEntry }) {
  return (
    <SettingsRow label={entry.label} className="py-3">
      <Keys keys={entry.keys} joiner={entry.combo ? "+" : "then"} />
    </SettingsRow>
  );
}

function RebindableRow({
  shortcut,
  recording,
  onRecord,
  onStop,
}: {
  shortcut: RebindableShortcut;
  recording: boolean;
  onRecord: () => void;
  onStop: () => void;
}) {
  const overrides = useShortcutOverrides();
  const [error, setError] = useState<string | null>(null);
  const overridden = isShortcutOverridden(shortcut.id, overrides);
  const bindings = bindingsFor(shortcut.id, overrides);

  useEffect(() => {
    if (!recording) return;
    setError(null);
    const onKeyDown = (event: KeyboardEvent) => {
      // This page owns the keyboard while recording: nothing else may act on it.
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.key === "Escape") {
        onStop();
        return;
      }
      const result = checkBinding(shortcut.id, event);
      if (!result.ok) {
        // A lone modifier is the start of a combination; wait for the key.
        if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
        setError(result.reason);
        return;
      }
      setShortcutBinding(shortcut.id, result.binding);
      onStop();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recording, shortcut.id, onStop]);

  const keysFor = (binding: string) =>
    shortcut.section === "goto" ? [GO_TO_PREFIX.toUpperCase(), binding.toUpperCase()] : bindingKeycaps(binding);

  return (
    <SettingsRow
      label={shortcut.label}
      className="py-3"
      description={error ? <span role="alert" className="text-destructive">{error}</span> : undefined}
      testId={`shortcut-row-${shortcut.id}`}
    >
      {overridden && !recording ? (
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          onClick={() => {
            setError(null);
            resetShortcutBinding(shortcut.id);
          }}
        >
          Reset
        </button>
      ) : null}
      <button
        type="button"
        aria-label={recording ? `Press a new key for ${shortcut.label}` : `Change shortcut for ${shortcut.label}`}
        aria-pressed={recording}
        onClick={() => (recording ? onStop() : onRecord())}
        onBlur={() => {
          if (recording) onStop();
        }}
        className={cn(
          "flex min-h-8 items-center gap-2 rounded-md border px-2 py-1 transition-colors",
          recording
            ? "border-ring bg-background ring-2 ring-ring/30"
            : "border-transparent hover:border-border hover:bg-muted",
        )}
      >
        {recording ? (
          <span className="text-xs text-muted-foreground">
            {shortcut.section === "goto" ? "Press a letter (G comes first)" : "Press keys"} · Esc to cancel
          </span>
        ) : (
          bindings.map((binding, i) => (
            <span key={binding} className="flex items-center gap-2">
              {i > 0 ? <span className="text-xs text-muted-foreground">or</span> : null}
              <Keys keys={keysFor(binding)} joiner={shortcut.section === "goto" ? "then" : "+"} />
            </span>
          ))
        )}
      </button>
    </SettingsRow>
  );
}

export function ShortcutsSettings() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const overrides = useShortcutOverrides();
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const anyOverridden = Object.keys(overrides).length > 0;

  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Shortcuts" },
    ]);
  }, [setBreadcrumbs]);

  const stop = useCallback(() => setRecordingId(null), []);
  const row = (shortcut: RebindableShortcut) => (
    <RebindableRow
      key={shortcut.id}
      shortcut={shortcut}
      recording={recordingId === shortcut.id}
      onRecord={() => setRecordingId(shortcut.id)}
      onStop={stop}
    />
  );

  return (
    <SettingsPage>
      <SettingsPageHeader
        title="Shortcuts"
        description="Click a shortcut, then press the new key. Changes apply in this browser right away. Shortcuts are off while you type in a field."
        actions={anyOverridden ? (
          <Button size="sm" variant="outline" onClick={() => { stop(); resetAllShortcutBindings(); }}>
            Reset all
          </Button>
        ) : null}
      />

      <SettingsGroup title="Global">
        <FixedRow entry={{ keys: [modKeyLabel(), "K"], label: "Command menu", combo: true }} />
        {GLOBAL_SHORTCUTS.map(row)}
        {fixedGlobalShortcuts().map((entry) => (
          <FixedRow key={entry.label + entry.keys.join()} entry={entry} />
        ))}
        <FixedRow entry={{ keys: [modKeyLabel(), "⇧", "F"], label: "Send feedback", combo: true }} />
      </SettingsGroup>

      <SettingsGroup title="Go to" description="Press G, then the letter.">
        {GO_TO_SHORTCUTS.map(row)}
      </SettingsGroup>

      {PAGE_SHORTCUT_SECTIONS.map((section) => (
        <SettingsGroup key={section.title} title={section.title} description="Fixed keys on this page.">
          {section.shortcuts.map((entry) => (
            <FixedRow key={entry.label + entry.keys.join()} entry={entry} />
          ))}
        </SettingsGroup>
      ))}
    </SettingsPage>
  );
}
