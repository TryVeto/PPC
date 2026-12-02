import type { ComponentProps, ReactNode } from "react";
import { NavLink, useLocation } from "@/lib/router";
import type { IssueNavigationPrefetchHandlers } from "@/hooks/useIssueNavigationPrefetch";
import { SIDEBAR_SCROLL_RESET_STATE } from "../lib/navigation-scroll";
import { cn } from "../lib/utils";
import { RunningStatus } from "./StatusBadge";
import { useSidebar } from "../context/SidebarContext";
import type { LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { TruncatedText } from "./TruncatedText";
import { Kbd } from "./Kbd";
import { HotkeyTooltip } from "./HotkeyTooltip";

interface SidebarNavItemProps {
  to: string;
  label: string;
  icon?: LucideIcon;
  /**
   * Pre-rendered icon element for rows whose icon isn't a plain Lucide
   * component (e.g. the agent rows' `AgentIcon`). Takes precedence over `icon`;
   * the caller supplies a 16px icon to fit the shared navigation slot.
   */
  iconNode?: ReactNode;
  end?: boolean;
  className?: string;
  labelClassName?: string;
  badge?: number;
  badgeStyle?: "count" | "dot";
  badgeTone?: "default" | "danger" | "warning";
  badgeLabel?: string;
  textBadge?: string;
  textBadgeTone?: "default" | "amber";
  alert?: boolean;
  liveCount?: number;
  /**
   * Overrides NavLink's own route matching for rows whose active state is
   * computed externally (agent rows match `/agents/:ref` across tab suffixes).
   */
  active?: boolean;
  /** Rendered after the label, before the right-aligned status cluster. */
  trailing?: ReactNode;
  /** Rendered inside the right-aligned status cluster, before the live dot. */
  liveAccessory?: ReactNode;
  /** Rendered at the right edge on work and conversation rows. */
  statusIndicator?: ReactNode;
  /** Extra link handlers, such as a task's open-intent prefetch. */
  linkHandlers?: Partial<IssueNavigationPrefetchHandlers>;
  /** Keyboard shortcut shown on the row, e.g. ["G", "I"]. */
  shortcut?: readonly string[];
  /**
   * Icon-only rail button (collapsed sidebar). The label and shortcut move
   * into a tooltip; counts collapse to a dot.
   */
  compact?: boolean;
}

type CompactNavLinkProps = Omit<ComponentProps<typeof NavLink>, "className"> & {
  getClassName: ComponentProps<typeof NavLink>["className"];
};

function CompactNavLink({ getClassName, ...props }: CompactNavLinkProps) {
  // The tooltip slot joins class names as strings. Pass the route callback
  // directly to NavLink so the slot does not stringify it.
  return <NavLink {...props} className={getClassName} />;
}

export function SidebarNavItem({
  to,
  label,
  icon: Icon,
  iconNode,
  end,
  className,
  labelClassName,
  badge,
  badgeStyle,
  badgeTone = "default",
  badgeLabel,
  textBadge,
  textBadgeTone = "default",
  alert = false,
  liveCount,
  active,
  trailing,
  liveAccessory,
  statusIndicator,
  linkHandlers,
  shortcut,
  compact = false,
}: SidebarNavItemProps) {
  const { isMobile, setSidebarOpen } = useSidebar();
  const { hash } = useLocation();
  const matchesSection = to === "/home#needs-you" ? hash === "#needs-you"
    : to === "/home" ? hash !== "#needs-you" : true;
  const ariaCurrent = active === undefined ? (matchesSection ? undefined : false) : (active ? "page" : false);
  const hasBadge = badge != null && badge > 0;
  const hasLive = liveCount != null && liveCount > 0;
  const showIconSlot = Boolean(iconNode || Icon || alert);
  const iconElement = iconNode ?? (Icon ? <Icon className="h-4 w-4" /> : null);

  if (compact) {
    // One status dot at most, in the colour of its meaning: red failed,
    // teal running, amber waits on you, otherwise the neutral ink.
    const dotClass = alert || (hasBadge && badgeTone === "danger")
      ? "bg-(--rf-failed)"
      : hasLive
        ? "bg-(--status-agent-running)"
        : hasBadge
          ? badgeTone === "warning" ? "bg-(--rf-held)" : "bg-foreground"
          : null;
    const srStatus = [
      hasBadge ? (badgeLabel ? `${badge} ${badgeLabel}` : String(badge)) : null,
      hasLive ? `${liveCount} running` : null,
    ].filter(Boolean).join(", ");
    const compactClassName = (isActive: boolean) => cn(
      "relative flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors",
      isActive
        ? "bg-sidebar-accent text-sidebar-accent-foreground"
        : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      className,
    );
    return (
      <HotkeyTooltip label={label} keys={shortcut}>
        <CompactNavLink
          to={to}
          state={SIDEBAR_SCROLL_RESET_STATE}
          end={end}
          {...linkHandlers}
          aria-current={ariaCurrent}
          aria-label={srStatus ? `${label}, ${srStatus}` : label}
          getClassName={({ isActive }) => compactClassName(active ?? (isActive && matchesSection))}
        >
          <span data-slot="sidebar-nav-icon" className="flex size-4 items-center justify-center" aria-hidden="true">
            {iconElement}
          </span>
          {hasBadge && badgeStyle === "count" ? (
            <span data-slot="sidebar-rail-count" aria-hidden="true"
              className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-(--channels-first-needs-you) px-1 text-center text-(length:--channels-first-type-micro) leading-4 font-medium tabular-nums text-(--channels-first-ground)">
              {badge}
            </span>
          ) : statusIndicator ? <span className="absolute right-1.5 top-1.5">{statusIndicator}</span> : dotClass ? (
            <span
              data-slot="sidebar-rail-dot"
              className={cn("absolute right-2 top-2 size-1.5 rounded-full", dotClass)}
              aria-hidden="true"
            />
          ) : null}
        </CompactNavLink>
      </HotkeyTooltip>
    );
  }

  return (
    <NavLink
      to={to}
      state={SIDEBAR_SCROLL_RESET_STATE}
      end={end}
      {...linkHandlers}
      aria-current={ariaCurrent}
      onClick={() => { if (isMobile) setSidebarOpen(false); }}
      className={({ isActive }) =>
        cn(
          // Dense rows: one 32px rhythm and one inset pill highlight. mx-2
          // floats the row off the sidebar edges and px-2 lines the icon up
          // with the organization avatar above. Rows with hover menus
          // (agents/projects) reserve extra right padding via className.
          "flex min-h-8 items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 text-left text-(length:--text-compact) font-medium transition-colors pointer-coarse:min-h-10",
          (active ?? (isActive && matchesSection))
            ? "bg-sidebar-accent text-sidebar-accent-foreground"
            : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
          className,
        )
      }
    >
      {showIconSlot ? (
        <span data-slot="sidebar-nav-icon" className="relative flex size-4 shrink-0 items-center justify-center">
          {iconElement}
          {alert && (
            <span
              data-slot="sidebar-icon-alert-badge"
              className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-(--rf-failed)"
              aria-hidden="true"
            />
          )}
        </span>
      ) : null}
      <TruncatedText className={cn("min-w-0 flex-1 truncate", labelClassName)}>{label}</TruncatedText>
      {trailing}
      {textBadge && (
        <Badge variant="ghost"
          className={cn(
            "ml-auto px-1.5 text-(length:--text-nano) leading-none",
            textBadgeTone === "amber"
              ? "bg-transparent text-(--rf-held)"
              : "bg-transparent text-muted-foreground",
          )}
        >
          {textBadge}
        </Badge>
      )}
      {(hasLive || liveAccessory) && (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          {liveAccessory}
          {hasLive && <RunningStatus className="tabular-nums" count={liveCount} />}
        </span>
      )}
      {hasBadge && badgeStyle === "dot" && <span className="ml-auto size-1.5 shrink-0 rounded-full bg-current"
        role="img" aria-label={badgeLabel ? `${badge} ${badgeLabel}` : String(badge)} />}
      {hasBadge && badgeStyle !== "dot" && (
        <Badge variant="ghost"
          aria-label={badgeLabel ? `${badge} ${badgeLabel}` : undefined}
          className={cn(
            "ml-auto bg-transparent px-1.5 font-mono tabular-nums leading-none",
            badgeTone === "danger"
              ? "text-(--rf-failed)"
              : badgeTone === "warning"
                ? "text-(--rf-held)"
                : "text-muted-foreground",
          )}
        >
          {badge}
        </Badge>
      )}
      {shortcut && shortcut.length > 0 ? (
        <Kbd reveal keys={shortcut} className="ml-0" />
      ) : null}
      {statusIndicator}
    </NavLink>
  );
}
