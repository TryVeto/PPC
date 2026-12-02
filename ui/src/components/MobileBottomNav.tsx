import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useMemo } from "react";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { NavLink, useLocation } from "@/lib/router";
import {
  House,
  CircleCheck,
  SquarePen,
  Users,
  MessageCircle,
  Inbox,
} from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { SIDEBAR_SCROLL_RESET_STATE } from "../lib/navigation-scroll";
import { cn } from "../lib/utils";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useCompanyHomePath } from "@/hooks/useCompanyHomePath";
import { Badge } from "@/components/ui/badge";

interface MobileBottomNavProps {
  visible: boolean;
}

interface MobileNavLinkItem {
  type: "link";
  to: string;
  label: string;
  icon: typeof House;
  badge?: number;
}

interface MobileNavActionItem {
  type: "action";
  label: string;
  icon: typeof SquarePen;
  onClick: () => void;
}

type MobileNavItem = MobileNavLinkItem | MobileNavActionItem;

export function MobileBottomNav({ visible }: MobileBottomNavProps) {
  const location = useLocation();
  const { selectedCompanyId } = useCompany();
  const { openNewIssue } = useDialogActions();
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const { enabled: coordinatorWorkspaceEnabled } = useCoordinatorWorkspaceEnabled();
  const attentionCount = useCoordinatorAttentionCount(selectedCompanyId);
  // Home is the company home: the greeting and task composer.
  const { path: homePath } = useCompanyHomePath();

  // Needs you stays reachable on mobile even when Tasks has its own Inbox view.
  const items = useMemo<MobileNavItem[]>(
    () => coordinatorWorkspaceEnabled ? [
      { type: "link", to: homePath, label: "Home", icon: House },
      { type: "link", to: "/overview#needs-you", label: "Needs you", icon: Inbox, badge: attentionCount },
      { type: "link", to: "/issues", label: "Tasks", icon: CircleCheck },
      { type: "link", to: "/chats", label: "Chat", icon: MessageCircle },
      { type: "action", label: "New task", icon: SquarePen, onClick: () => openNewIssue() },
    ] : !agentChatEnabled ? [
      { type: "link", to: homePath, label: "Home", icon: House },
      { type: "link", to: "/issues", label: "Tasks", icon: CircleCheck },
      { type: "action", label: "New task", icon: SquarePen, onClick: () => openNewIssue() },
      { type: "link", to: "/agents/all", label: "Agents", icon: Users },
      {
        type: "link",
        to: "/overview#needs-you",
        label: "Needs you",
        icon: Inbox,
        badge: attentionCount,
      },
    ] : [
      { type: "link", to: homePath, label: "Home", icon: House },
      { type: "link", to: "/chats", label: "Chat", icon: MessageCircle },
      { type: "action", label: "New task", icon: SquarePen, onClick: () => openNewIssue() },
      {
        type: "link",
        to: "/issues",
        label: "Tasks",
        icon: CircleCheck,
      },
      { type: "link", to: "/overview#needs-you", label: "Needs you", icon: Inbox, badge: attentionCount },
    ],
    [openNewIssue, agentChatEnabled, coordinatorWorkspaceEnabled, attentionCount, homePath],
  );

  return (
    <nav
      className={cn(
        "mobile-bottom-nav fixed bottom-0 left-0 right-0 z-30 bg-muted md:hidden pb-(--sz-safe-bottom)",
      )}
      data-visible={visible}
      inert={!visible}
      aria-label="Mobile navigation"
    >
      <div
        className="grid h-16 px-1"
        style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
      >
        {items.map((item) => {
          if (item.type === "action") {
            const Icon = item.icon;
            const active = /\/issues\/new(?:\/|$)/.test(location.pathname);
            return (
              <button
                key={item.label}
                type="button"
                onClick={item.onClick}
                className={cn(
                  "relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors",
                  active
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="h-(--sz-18px) w-(--sz-18px)" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          }

          const Icon = item.icon;
          return (
            <NavLink
              key={item.label}
              to={item.to}
              state={SIDEBAR_SCROLL_RESET_STATE}
              className={({ isActive }) =>
                cn(
                  "relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors",
                  isActive
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )
              }
            >
              <>
                  <span className="relative inline-flex items-center justify-center">
                    <Icon className="h-(--sz-18px) w-(--sz-18px)" />
                    {item.badge != null && item.badge > 0 && (
                      <Badge
                        variant="ghost"
                        data-slot="mobile-nav-badge"
                        className="pointer-events-none absolute -top-1.5 left-3 min-w-4 bg-(--rf-held-bg) px-1 py-0.5 text-(length:--text-nano) leading-none tabular-nums text-(--rf-held)"
                      >
                        {item.badge > 99 ? "99+" : item.badge}
                      </Badge>
                    )}
                  </span>
                  <span className="truncate">{item.label}</span>
              </>
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}
