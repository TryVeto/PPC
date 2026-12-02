import { z } from "zod";

/** What Enter does in a chat while the agent is still working. */
export const ENTER_WHILE_WORKING_MODES = ["steer", "queue"] as const;
export type EnterWhileWorkingMode = (typeof ENTER_WHILE_WORKING_MODES)[number];

/** Instance-personal preference. Never changes company capabilities. */
export interface WorkspacePreference {
  userId: string;
  coordinatorWorkspaceEnabled: boolean;
  /** IANA time zone, from the person's browser unless they set it themselves. */
  timeZone: string | null;
  /** True when the person chose the zone on the Preferences page. */
  timeZoneSetByUser: boolean;
  /** How agents should address the person. */
  preferredName: string | null;
  city: string | null;
  country: string | null;
  /** Free-form context the person wrote for their agents. */
  notes: string | null;
  enterWhileWorking: EnterWhileWorkingMode;
  updatedAt: string | null;
}

export const WORKSPACE_PREFERENCE_TIME_ZONE_MAX_LENGTH = 64;
export const WORKSPACE_PREFERENCE_NAME_MAX_LENGTH = 80;
export const WORKSPACE_PREFERENCE_PLACE_MAX_LENGTH = 120;
export const WORKSPACE_PREFERENCE_NOTES_MAX_LENGTH = 4000;

/** True when the runtime recognizes the value as an IANA time zone name. */
export function isValidIanaTimeZone(value: string): boolean {
  if (!value || value.length > WORKSPACE_PREFERENCE_TIME_ZONE_MAX_LENGTH) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Trimmed text, or null to clear it. An empty string clears too. */
function clearableText(max: number) {
  return z.string().trim().max(max).nullable()
    .transform(value => (value ? value : null))
    .optional();
}

const PERSONAL_FIELDS = [
  "coordinatorWorkspaceEnabled",
  "timeZone",
  "timeZoneSetByUser",
  "preferredName",
  "city",
  "country",
  "notes",
  "enterWhileWorking",
] as const;

export const updateWorkspacePreferenceSchema = z.object({
  coordinatorWorkspaceEnabled: z.boolean().optional(),
  timeZone: z.string().trim().min(1).max(WORKSPACE_PREFERENCE_TIME_ZONE_MAX_LENGTH)
    .refine(isValidIanaTimeZone, { message: "Use an IANA time zone such as America/Chicago" })
    .optional(),
  /** True saves timeZone as the person's own choice; false hands the zone back to the browser. */
  timeZoneSetByUser: z.boolean().optional(),
  preferredName: clearableText(WORKSPACE_PREFERENCE_NAME_MAX_LENGTH),
  city: clearableText(WORKSPACE_PREFERENCE_PLACE_MAX_LENGTH),
  country: clearableText(WORKSPACE_PREFERENCE_PLACE_MAX_LENGTH),
  notes: clearableText(WORKSPACE_PREFERENCE_NOTES_MAX_LENGTH),
  enterWhileWorking: z.enum(ENTER_WHILE_WORKING_MODES).optional(),
}).strict().refine(
  value => PERSONAL_FIELDS.some(field => value[field] !== undefined),
  { message: "Provide at least one preference to change" },
);

export type UpdateWorkspacePreference = z.infer<typeof updateWorkspacePreferenceSchema>;
