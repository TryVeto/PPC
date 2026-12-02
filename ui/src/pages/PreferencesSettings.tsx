import { useEffect, useMemo, useState } from "react";
import {
  WORKSPACE_PREFERENCE_NAME_MAX_LENGTH,
  WORKSPACE_PREFERENCE_NOTES_MAX_LENGTH,
  WORKSPACE_PREFERENCE_PLACE_MAX_LENGTH,
  type EnterWhileWorkingMode,
  type UpdateWorkspacePreference,
} from "@paperclipai/shared";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { Button } from "@/components/ui/button";
import {
  SettingsChoice,
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsRowStatus,
  settingsInputClassName,
} from "@/components/settings/SettingsGroup";
import { browserTimeZone } from "@/hooks/useBrowserTimeZoneSync";
import { usePersonalPreferences } from "@/hooks/usePersonalPreferences";

type TextField = "preferredName" | "city" | "country" | "notes";
const AUTOMATIC_ZONE = "__automatic__";

const ENTER_OPTIONS: ReadonlyArray<{ value: EnterWhileWorkingMode; label: string }> = [
  { value: "steer", label: "Steer" },
  { value: "queue", label: "Queue" },
];

function knownTimeZones(current: string | null): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  let zones: string[] = [];
  try {
    zones = supported ? supported("timeZone") : [];
  } catch {
    zones = [];
  }
  if (current && !zones.includes(current)) zones = [current, ...zones];
  return zones;
}

export function PreferencesSettings() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();
  const prefs = usePersonalPreferences();
  const data = prefs.data;
  const [drafts, setDrafts] = useState<Record<TextField, string>>({ preferredName: "", city: "", country: "", notes: "" });
  const [savingField, setSavingField] = useState<string | null>(null);
  const [savedField, setSavedField] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<{ field: string; message: string } | null>(null);
  const browserZone = useMemo(() => browserTimeZone(), []);
  const zones = useMemo(() => knownTimeZones(data?.timeZone ?? null), [data?.timeZone]);

  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Preferences" },
    ]);
  }, [setBreadcrumbs]);

  useEffect(() => {
    if (!data) return;
    setDrafts({
      preferredName: data.preferredName ?? "",
      city: data.city ?? "",
      country: data.country ?? "",
      notes: data.notes ?? "",
    });
  }, [data?.userId, data?.preferredName, data?.city, data?.country, data?.notes]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (field: string, update: UpdateWorkspacePreference) => {
    if (!selectedCompanyId) return;
    setSavingField(field);
    setSavedField(null);
    setErrorField(null);
    try {
      await prefs.save(selectedCompanyId, update);
      setSavedField(field);
    } catch (error) {
      setErrorField({ field, message: error instanceof Error ? error.message : "Couldn't save. Try again." });
    } finally {
      setSavingField((current) => (current === field ? null : current));
    }
  };

  const commitText = (field: TextField) => {
    if (!data) return;
    const next = drafts[field].trim();
    if (next === (data[field] ?? "")) return;
    void save(field, { [field]: next || null } as UpdateWorkspacePreference);
  };

  const status = (field: string) => (
    <SettingsRowStatus
      error={errorField?.field === field ? errorField.message : null}
      pending={savingField === field}
      saved={savedField === field}
    />
  );

  const disabled = !data || !selectedCompanyId;
  const zoneValue = data?.timeZoneSetByUser && data.timeZone ? data.timeZone : AUTOMATIC_ZONE;

  const onZoneChange = (value: string) => {
    if (value === AUTOMATIC_ZONE) {
      void save("timeZone", browserZone ? { timeZone: browserZone, timeZoneSetByUser: false } : { timeZoneSetByUser: false });
    } else {
      void save("timeZone", { timeZone: value, timeZoneSetByUser: true });
    }
  };

  const textInput = (field: Exclude<TextField, "notes">, id: string, placeholder: string, maxLength: number) => (
    <div className="flex w-64 max-w-full flex-col gap-1">
      <input
        id={id}
        type="text"
        className={settingsInputClassName}
        value={drafts[field]}
        placeholder={placeholder}
        maxLength={maxLength}
        disabled={disabled}
        onChange={(event) => setDrafts((d) => ({ ...d, [field]: event.target.value }))}
        onBlur={() => commitText(field)}
        onKeyDown={(event) => {
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        }}
      />
      {status(field)}
    </div>
  );

  if (prefs.loaded && prefs.loadError && !data) {
    return (
      <SettingsPage>
        <SettingsPageHeader title="Preferences" />
        <div className="flex items-center gap-3 text-sm text-muted-foreground">
          <span>Couldn't load your preferences.</span>
          <Button size="sm" variant="outline" onClick={() => void prefs.retry()}>Try again</Button>
        </div>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage>
      <SettingsPageHeader
        title="Preferences"
        description="About you, so agents can address you by name and get dates, places and local details right. Only you can see and change these."
      />

      <SettingsGroup title="Basic info">
        <SettingsRow label="Name" description="How agents should address you." htmlFor="pref-name">
          {textInput("preferredName", "pref-name", "Your name", WORKSPACE_PREFERENCE_NAME_MAX_LENGTH)}
        </SettingsRow>
        <SettingsRow label="Time zone" description="Used for relative dates like “tomorrow” and “this morning”." htmlFor="pref-zone">
          <div className="flex w-64 max-w-full flex-col gap-1">
            <select
              id="pref-zone"
              className={settingsInputClassName}
              value={zoneValue}
              disabled={disabled}
              onChange={(event) => onZoneChange(event.target.value)}
            >
              <option value={AUTOMATIC_ZONE}>
                {browserZone ? `Automatic (${browserZone})` : "Automatic (from your browser)"}
              </option>
              {zones.map((zone) => (
                <option key={zone} value={zone}>{zone.replace(/_/g, " ")}</option>
              ))}
            </select>
            {status("timeZone")}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Location">
        <SettingsRow label="City" description="For local details like weather and nearby places." htmlFor="pref-city">
          {textInput("city", "pref-city", "City", WORKSPACE_PREFERENCE_PLACE_MAX_LENGTH)}
        </SettingsRow>
        <SettingsRow label="Country" description="For regional formats like dates, currency and spelling." htmlFor="pref-country">
          {textInput("country", "pref-country", "Country", WORKSPACE_PREFERENCE_PLACE_MAX_LENGTH)}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Notes" description="Anything else agents should know about you or how you like to work.">
        <SettingsRow label="Notes" stacked htmlFor="pref-notes">
          <div className="flex flex-col gap-1">
            <textarea
              id="pref-notes"
              rows={6}
              className={settingsInputClassName}
              value={drafts.notes}
              placeholder="For example: I prefer short answers. Call me before booking anything over $500."
              maxLength={WORKSPACE_PREFERENCE_NOTES_MAX_LENGTH}
              disabled={disabled}
              onChange={(event) => setDrafts((d) => ({ ...d, notes: event.target.value }))}
              onBlur={() => commitText("notes")}
            />
            {status("notes")}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Sending">
        <SettingsRow
          label="Send messages while an agent is working"
          description={data?.enterWhileWorking === "queue"
            ? "Enter queues your message until the agent finishes its turn. You can still steer a queued message by hand."
            : "Enter steers the running agent: your message reaches it mid-turn after a short countdown you can cancel."}
        >
          <div className="flex flex-col items-end gap-1">
            <SettingsChoice
              ariaLabel="What Enter does while an agent is working"
              options={ENTER_OPTIONS}
              value={data?.enterWhileWorking ?? "steer"}
              disabled={disabled}
              onChange={(value) => void save("enterWhileWorking", { enterWhileWorking: value })}
            />
            {status("enterWhileWorking")}
          </div>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
