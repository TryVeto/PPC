/**
 * Canonical status & priority color definitions.
 *
 * Every component that renders a status indicator (StatusIcon, StatusBadge,
 * agent status dots, etc.) should import from here so colors stay consistent.
 */

// ---------------------------------------------------------------------------
// Issue status colors
// ---------------------------------------------------------------------------

const neutralIcon = "text-muted-foreground border-muted-foreground";
const openIcon = "text-(--rf-live) border-(--rf-live)";
const waitingIcon = "text-(--rf-held) border-(--rf-held)";
const doneIcon = "text-(--rf-done) border-(--rf-done)";
const failedIcon = "text-(--rf-failed) border-(--rf-failed)";
const runningIcon = "text-(--status-agent-running) border-(--status-agent-running)";

/** StatusIcon circle: text + border classes */
export const issueStatusIcon: Record<string, string> = {
  backlog: neutralIcon,
  todo: openIcon,
  in_progress: runningIcon,
  in_review: waitingIcon,
  done: doneIcon,
  cancelled: neutralIcon,
  blocked: failedIcon,
};

export const issueStatusIconDefault = "text-muted-foreground border-muted-foreground";

/** Text-only color for issue statuses (dropdowns, labels) */
export const issueStatusText: Record<string, string> = {
  backlog: "text-muted-foreground",
  todo: "text-(--rf-live)",
  in_progress: "text-(--status-agent-running)",
  in_review: "text-(--rf-held)",
  done: "text-(--rf-done)",
  cancelled: "text-muted-foreground",
  blocked: "text-(--rf-failed)",
};

export const issueStatusTextDefault = "text-muted-foreground";

// ---------------------------------------------------------------------------
// Brand `.task-chip` status palette (PAP-75 / status-reference.html)
//
// Colour-named, 1px border, light + dark — values straight from paperclip.ing
// `brand.css`. Shared by the agents section (PAP-80) and the All Projects page
// (PAP-91); PAP-99 brings it to issue/task status chips, adding `violet` for
// `in_review`.
// ---------------------------------------------------------------------------

export type BrandChipColor = "gray" | "blue" | "amber" | "green" | "violet" | "red";

const neutralBadge = "bg-muted text-muted-foreground";
const openBadge = "bg-(--rf-live-bg) text-(--rf-live)";
const waitingBadge = "bg-(--rf-held-bg) text-(--rf-held)";
const doneBadge = "bg-(--rf-done-bg) text-(--rf-done)";
const failedBadge = "bg-(--rf-failed-bg) text-(--rf-failed)";
const runningBadge = "bg-(--status-running-background) text-(--status-agent-running)";

export const brandChipBadge: Record<BrandChipColor, string> = {
  gray: `${neutralBadge} border-border`,
  blue: `${openBadge} border-(--rf-live)/30`,
  amber: `${waitingBadge} border-(--rf-held)/30`,
  green: `${doneBadge} border-(--rf-done)/30`,
  violet: `${waitingBadge} border-(--rf-held)/30`,
  red: `${failedBadge} border-(--rf-failed)/30`,
};

// ---------------------------------------------------------------------------
// Badge colors — used by StatusBadge for all entity types
// ---------------------------------------------------------------------------

export const statusBadge: Record<string, string> = {
  // Agent statuses
  // Gallery feedback r3: agent chips route through the brand chip families
  // (bordered .task-chip recipes) instead of ad-hoc tints. NOTE: `active` has
  // no canonical agent status — user-ruled mapping to the brand GREEN family;
  // `idle` is the gray family (was a yellow/amber tint); `error` rides the
  // shared run-status red entry below.
  active: `border ${brandChipBadge.green}`,
  running: "border border-(--status-agent-running)/30 bg-(--status-running-background) text-(--status-agent-running)",
  scheduled_retry: waitingBadge,
  paused: `border ${brandChipBadge.amber}`,
  idle: `border ${brandChipBadge.gray}`,
  archived: "bg-muted text-muted-foreground",

  // Goal statuses
  planned: "bg-muted text-muted-foreground",
  achieved: doneBadge,
  completed: doneBadge,

  // Run statuses
  failed: failedBadge,
  timed_out: failedBadge,
  succeeded: doneBadge,
  ok: doneBadge,
  warning: waitingBadge,
  error: failedBadge,
  info: openBadge,
  terminated: failedBadge,
  pending: waitingBadge,
  queued: waitingBadge,

  // Approval statuses
  pending_approval: waitingBadge,
  revision_requested: waitingBadge,
  approved: doneBadge,
  rejected: failedBadge,

  // Case statuses (PAP-12968 E3) — `draft` is the neutral pre-work state,
  // rendered as a muted gray alias of `backlog`/`planned`. The other case
  // statuses (in_progress/in_review/approved/done/cancelled) already map above.
  draft: "bg-muted text-muted-foreground",

  // Tasks use the same status families as their icons.
  backlog: "bg-muted text-muted-foreground",
  todo: openBadge,
  in_progress: runningBadge,
  in_review: waitingBadge,
  blocked: failedBadge,
  done: doneBadge,
  cancelled: "bg-muted text-muted-foreground",

  // Tool access — policy decisions, catalog, and runtime health (Tools & Access, PAP-10389)
  allowed: doneBadge,
  denied: failedBadge,
  block: failedBadge,
  "require-approval": waitingBadge,
  redacted: neutralBadge,
  "rate-limit": waitingBadge,
  deferred: waitingBadge,
  hidden: "bg-muted text-muted-foreground",
  quarantined: failedBadge,
  "runtime-error": failedBadge,
  healthy: doneBadge,
  degraded: waitingBadge,
  unchecked: "bg-muted text-muted-foreground",
};

export const statusBadgeDefault = "bg-muted text-muted-foreground";

// ---------------------------------------------------------------------------
// Agent status — brand state system (PAP-75)
// ---------------------------------------------------------------------------

export type AgentBadgeColor = "gray" | "blue" | "amber" | "red";

/** Agent status → brand colour name. `active` aliases idle (never assigned). */
export const agentStatusColor: Record<string, AgentBadgeColor> = {
  idle: "gray",
  active: "gray",
  running: "blue",
  paused: "amber",
  error: "red",
};

export const agentStatusColorDefault: AgentBadgeColor = "gray";

// Brand `.task-chip` styles per colour name live in `brandChipBadge` below —
// `AgentBadgeColor` is a subset of `BrandChipColor`, so agent badges index
// straight into it. (A byte-identical `agentStatusBadge` duplicate map was
// collapsed into `brandChipBadge` in the Run 2 review; DECISION-SHEET.md A1.)

/** Heartbeat-capsule fill (solid) per colour name. gray darkens in dark mode. */
export const agentStatusCapsule: Record<AgentBadgeColor, string> = {
  gray: "bg-muted-foreground",
  blue: "bg-(--status-agent-running)",
  amber: "bg-(--rf-held)",
  red: "bg-(--rf-failed)",
};

/** Error capsule motion. Honors reduced-motion. */
export const agentStatusMotion: Record<string, string> = {
  error: "hb-blink",
};


/**
 * Shared text tone for running labels.
 */
export const runningLabelText = "text-(--status-agent-running)";

/**
 * Issue/task status → brand colour name (PAP-75). `in_progress` is blue
 * (liveness), `todo` amber (queued), `in_review` violet (awaiting review),
 * `done` green, `blocked` red, `backlog`/`cancelled` gray (inert).
 */

// ---------------------------------------------------------------------------
// Inline banner tones (built-in agents provenance / paused notices)
//
// Softer, full-width banner surface derived from the same brand hue anchors as
// `brandChipBadge`. `info` carries provenance/informational context, `warning`
// carries paused/attention context, and `danger` carries failed actions. Consumed by
// `<InlineBanner>` so feature banners stay token-backed instead of hand-rolling
// per-instance `bg-yellow-*`/`bg-blue-*` recipes.
// ---------------------------------------------------------------------------

export type BannerTone = "info" | "warning" | "danger";

export const brandBanner: Record<BannerTone, string> = {
  info: `border-(--rf-live)/40 ${openBadge}`,
  warning: `border-(--rf-held)/40 ${waitingBadge}`,
  danger: `border-(--rf-failed)/40 ${failedBadge}`,
};

export const issueStatusColor: Record<string, BrandChipColor> = {
  backlog: "gray",
  todo: "amber",
  in_progress: "blue",
  in_review: "violet",
  done: "green",
  blocked: "red",
  cancelled: "gray",
};

export const issueStatusColorDefault: BrandChipColor = "gray";

// ---------------------------------------------------------------------------
// Status → base-hue CSS variable
//
// Each status chip / icon sets a local `--sc` to the matching var below, and
// the `.status-chip` / `.status-fill` helpers (index.css) derive the rendered
// fill/text/border from it for both light and dark. Agent and task keep
// independent vars so each can be tuned without touching the other, even where
// their defaults coincide.
// ---------------------------------------------------------------------------

/** Agent status → base-hue CSS var. `active` aliases idle (never assigned). */
export const agentStatusVar: Record<string, string> = {
  idle: "--status-agent-idle",
  active: "--status-agent-idle",
  running: "--status-agent-running",
  paused: "--status-agent-paused",
  error: "--status-agent-error",
};
export const agentStatusVarDefault = "--status-agent-idle";

/** Task/issue status → base-hue CSS var (drives both the chip and the icon). */
export const taskStatusVar: Record<string, string> = {
  idle: "--status-task-backlog",
  backlog: "--status-task-backlog",
  todo: "--status-task-todo",
  in_progress: "--status-task-in_progress",
  monitoring: "--status-task-monitoring",
  in_review: "--status-task-in_review",
  done: "--status-task-done",
  blocked: "--status-task-blocked",
  cancelled: "--status-task-cancelled",
  // Covered-blocked: the blocked shape on the in-progress blue (mirrors the icon var).
  in_queue: "--status-task-in_progress",
};
export const taskStatusVarDefault = "--status-task-backlog";

/**
 * Task/issue status → AA-tuned ICON-hue CSS var (PAP-238). Drives the standalone
 * {@link StatusGlyph} colour. Separate from {@link taskStatusVar} (the chip base
 * hue) because a bare glyph next to text needs a stronger hue to clear WCAG 3:1;
 * see the `--status-task-icon-*` block in `index.css`. `in_queue` is the blocked
 * shape recoloured blue, so it maps to its own var.
 */
export const taskStatusIconVar: Record<string, string> = {
  idle: "--status-task-icon-backlog",
  backlog: "--status-task-icon-backlog",
  todo: "--status-task-icon-todo",
  in_progress: "--status-task-icon-in_progress",
  monitoring: "--status-task-icon-monitoring",
  in_review: "--status-task-icon-in_review",
  done: "--status-task-icon-done",
  blocked: "--status-task-icon-blocked",
  cancelled: "--status-task-icon-cancelled",
  in_queue: "--status-task-icon-in_queue",
};
export const taskStatusIconVarDefault = "--status-task-icon-backlog";

// ---------------------------------------------------------------------------
// Agent status dot — solid background for small indicator dots
// ---------------------------------------------------------------------------

export const agentStatusDot: Record<string, string> = {
  running: "bg-(--status-agent-running)",
  active: "bg-(--rf-done)",
  paused: "bg-(--rf-held)",
  idle: "bg-muted-foreground",
  pending_approval: "bg-(--rf-held)",
  error: "bg-(--rf-failed)",
  archived: "bg-muted-foreground",
};

export const agentStatusDotDefault = "bg-muted-foreground";

// ---------------------------------------------------------------------------
// Priority colors
// ---------------------------------------------------------------------------

export const priorityColor: Record<string, string> = {
  critical: "text-(--rf-failed)",
  high: "text-(--rf-held)",
  medium: "text-muted-foreground",
  low: "text-(--rf-live)",
};

export const priorityColorDefault = "text-muted-foreground";

// ---------------------------------------------------------------------------
// External object status — colors & severity ranking
// ---------------------------------------------------------------------------
//
// Categories come from `EXTERNAL_OBJECT_STATUS_CATEGORIES` in @paperclipai/shared.
// The map keys here intentionally mirror the union — keep them in sync.
//
// Tone reuse rationale (see UX spec §1):
//   unknown   → backlog hue (muted, dashed circle)
//   open      → todo / blue
//   waiting   → amber (distinct from internal in_progress yellow)
//   running   → teal, distinct from blue Open
//   succeeded → done / green
//   failed    → red
//   blocked   → red
//   closed    → muted neutral
//   archived  → muted neutral
//   auth_required → amber + dashed
//   unreachable   → red + dashed

export const externalObjectStatusIcon: Record<string, string> = {
  unknown: neutralIcon,
  open: openIcon,
  waiting: waitingIcon,
  running: runningIcon,
  succeeded: doneIcon,
  merged: doneIcon,
  failed: failedIcon,
  blocked: failedIcon,
  closed: neutralIcon,
  archived: neutralIcon,
  auth_required: waitingIcon,
  rate_limited: waitingIcon,
  unreachable: failedIcon,
};

export const externalObjectStatusIconDefault = "text-muted-foreground border-muted-foreground";

export const externalObjectStatusBadge: Record<string, string> = {
  unknown: "bg-muted text-muted-foreground",
  open: openBadge,
  waiting: waitingBadge,
  running: runningBadge,
  succeeded: doneBadge,
  failed: failedBadge,
  blocked: failedBadge,
  closed: "bg-muted text-muted-foreground",
  archived: "bg-muted text-muted-foreground",
  auth_required: waitingBadge,
  rate_limited: waitingBadge,
  unreachable: failedBadge,
};

export const externalObjectStatusBadgeDefault = "bg-muted text-muted-foreground";

/**
 * Liveness overlay applied on top of the base status tone. We deliberately
 * encode it as utility classes (not a tone change) so callers can append the
 * overlay to any pill, icon, or marker without redefining colors.
 *
 * The dashed border + reduced opacity guarantees a non-color differentiator
 * for stale / auth_required / unreachable per WCAG 1.4.1.
 */
export const externalObjectLivenessOverlay: Record<string, string> = {
  unknown: "",
  fresh: "",
  stale: "opacity-70 [border-style:dashed]",
  auth_required: "[border-style:dashed]",
  rate_limited: "[border-style:dashed]",
  unreachable: "[border-style:dashed]",
};

/**
 * Severity ranking used by sidebar/list rollups. Higher number = more
 * attention-worthy. Anything ≤ `muted` should be hidden when summarising.
 */
export const externalObjectStatusToneSeverity: Record<string, number> = {
  muted: 0,
  neutral: 1,
  success: 2,
  info: 3,
  warning: 4,
  danger: 5,
};

export const externalObjectStatusToneSeverityDefault = 0;
