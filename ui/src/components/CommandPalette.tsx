import { isSessionIssue } from "@/lib/sessions";
import { channelsApi } from "@/api/channels";
import { applyCompanyPrefix } from "@/lib/company-routes";
import { OPEN_PLACE_PICKER, useSessionTabs } from "./session-tabs/SessionTabsContext";
import { useAttentionBadge } from "@/hooks/useAttentionViews";
import { channelsFirstSection } from "@/lib/channels-first-navigation";
import { classifyShellRoute } from "@/lib/shell-navigation";
import { useChannelsFirstLayout } from "@/lib/channels-first-preference";
import { closeSessionStripPane, matchSessionStripPath, newSessionDraftId, openSessionStripPane, readSessionStrip, sessionStripHref } from "@/lib/session-strip-url";
import { closePane, openFreshPane, sessionPanesStore } from "@/lib/session-panes";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import {
  AudioLines,
  MessagesSquare,
  Bot,
  ChartNoAxesColumn,
  CircleCheck,
  Compass,
  Cpu,
  DollarSign,
  Download,
  FileCode2,
  FlaskConical,
  FolderPlus,
  Hexagon,
  History,
  Inbox,
  Keyboard,
  KeyRound,
  House,
  Library,
  Link2,
  ScrollText,
  Tag,
  MessageCircle,
  MessageSquareText,
  Moon,
  MonitorCog,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  Plus,
  Puzzle,
  Repeat,
  Search,
  Shield,
  SlidersHorizontal,
  Hash,
  Layers,
  LayoutGrid,
  GitBranch,
  Lightbulb,
  SquarePen,
  Sun,
  Target,
  Timer,
  Upload,
  UserRoundCog,
  UserRoundPen,
  Users,
  UsersRound,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command";
import { AgentAvatar } from "@/components/AgentAvatar";
import { StatusIcon } from "@/components/StatusIcon";
import { recentTaskPathRef } from "@/components/RecentTaskNavItem";
import { openFeedbackDialog } from "@/components/FeedbackDialog";
import { Kbd } from "@/components/Kbd";
import { HotkeyTooltip } from "@/components/HotkeyTooltip";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { useRecentTasks } from "@/hooks/useRecentTasks";
import { useInboxBadge } from "@/hooks/useInboxBadge";
import { usePrimaryAgent } from "@/hooks/usePrimaryAgent";
import { isAgentTaskTarget } from "@/lib/company-members";
import { createUuid } from "@/lib/uuid";
import { useSidebarRail } from "@/hooks/useSidebarRail";
import { useActiveCompanyPrefix, useLocation, useNavigate } from "@/lib/router";
import { experimentalSettingsPath, INSTANCE_SETTINGS_PATH_PREFIX } from "@/lib/instance-settings";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { taskStatusIconProps, taskStatusLabel } from "@/lib/task-status-presentation";
import {
  paletteRecentsKey,
  pushPaletteRecent,
  readPaletteRecents,
  scorePaletteEntry,
  splitByRanges,
  tokenizeQuery,
  type MatchRange,
} from "@/lib/command-palette-search";
import { AGENT_DETAIL_NAVIGATION, agentDetailHref } from "@/pages/agent-detail-navigation";
import { cn } from "@/lib/utils";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useSidebar } from "../context/SidebarContext";
import { useTheme } from "../context/ThemeContext";
import { useOptionalToastActions } from "../context/ToastContext";
import { issuesApi } from "../api/issues";
import { authApi } from "../api/auth";
import { agentsApi } from "../api/agents";
import { instanceSettingsApi } from "../api/instanceSettings";
import { queryKeys } from "../lib/queryKeys";
import { agentRouteRef, agentUrl, projectUrl } from "../lib/utils";
import {
  buildSearchPathFromQuery,
  parseSearchQuery,
  type SearchQueryParserContext,
} from "../lib/search-query-parser";
import {
  QUICK_ADD_KEYS,
  QUICK_RAMBLE_KEYS,
  OPEN_SHORTCUTS_EVENT,
  sidebarToggleKeys,
  modKeyLabel,
  navShortcutKeys,
  resolveNavShortcutPath,
} from "../lib/nav-shortcuts";

export function buildFullSearchPath(query: string, context: SearchQueryParserContext = {}) {
  return buildSearchPathFromQuery(query, context);
}

const ISSUE_DETAIL_PATH_RE = /\/issues\/[^/?#]+(?:$|\?|#|\/)/;

function isOnIssueDetail(pathname: string): boolean {
  return ISSUE_DETAIL_PATH_RE.test(pathname);
}

type GroupKey = "recent" | "actions" | "goto" | "settings" | "agents" | "agentPages" | "projects" | "tasks";

const GROUP_LABEL: Record<GroupKey, string> = {
  recent: "Recent",
  actions: "Actions",
  goto: "Go to",
  settings: "Settings",
  agents: "Agents",
  agentPages: "Agent pages",
  projects: "Projects",
  tasks: "Tasks",
};

/** How many rows each group may show while searching. */
const SEARCH_GROUP_CAP: Record<GroupKey, number> = {
  recent: 0,
  actions: 4,
  goto: 6,
  settings: 6,
  agents: 5,
  agentPages: 6,
  projects: 4,
  tasks: 7,
};

/** Tie-breakers between groups: a page named like the query beats a task that mentions it. */
const GROUP_BOOST: Record<GroupKey, number> = {
  recent: 0,
  actions: 4,
  goto: 8,
  settings: 8,
  agents: 6,
  agentPages: 0,
  projects: 2,
  tasks: 0,
};

const SEARCH_ALL_VALUE = "search-all";
const TASK_SEARCH_LIMIT = 12;

interface PaletteEntry {
  id: string;
  group: GroupKey;
  title: string;
  /** Muted "where" text: the agent for an agent page, the area for a setting. */
  context?: string;
  /** Show the context before the title ("Chief of Staff › Runs") instead of after it. */
  contextFirst?: boolean;
  keywords?: string[];
  icon?: LucideIcon;
  leading?: ReactNode;
  /** Hotkey shown as keycaps, e.g. ["G", "I"]. */
  keys?: readonly string[];
  /** Small label on the right of the row, such as "Paused". */
  badge?: string;
  kind: string;
  description?: string;
  /** Muted text on the right of the row, like "made for you". */
  hint?: string;
  /** Only offered once the person types, so the empty palette stays short. */
  searchOnly?: boolean;
  /** Remembered in Recent when picked. */
  remember?: boolean;
  /** Fixed score for rows the server matched on text we can't see (task descriptions). */
  fallbackScore?: number;
  place?: string;
  run: () => void;
}

type PaletteTask = Parameters<typeof taskStatusIconProps>[0] & {
  id: string;
  title: string;
  identifier: string | null;
  assigneeAgentId?: string | null;
};

interface RankedEntry {
  entry: PaletteEntry;
  score: number;
  titleRanges: MatchRange[];
  contextRanges: MatchRange[];
}

interface RankedGroup {
  key: GroupKey;
  rows: RankedEntry[];
}

function unranked(entry: PaletteEntry): RankedEntry {
  return { entry, score: 0, titleRanges: [], contextRanges: [] };
}

function humanize(value: string | null | undefined) {
  if (!value) return null;
  return value.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function Highlight({
  text,
  ranges,
  className,
  matchClassName = "font-semibold text-foreground",
}: {
  text: string;
  ranges: MatchRange[];
  className?: string;
  matchClassName?: string;
}) {
  return (
    <span className={className}>
      {splitByRanges(text, ranges).map((part, index) =>
        part.match ? (
          <span key={index} className={matchClassName}>
            {part.text}
          </span>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </span>
  );
}

function Keycap({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border px-1 font-mono text-(length:--text-micro) font-medium leading-none text-(--rf-ink-3)",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [pickingPlace, setPickingPlace] = useState(false);
  const sessionTabs = useSessionTabs();
  const tabsEnabled = sessionTabs !== null;
  const placePicker = tabsEnabled && pickingPlace;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const navigate = useNavigate();
  const location = useLocation();
  const channelsFirst = useChannelsFirstLayout();
  const companyPrefix = useActiveCompanyPrefix();
  const shellRoute = classifyShellRoute(location.pathname, companyPrefix ?? undefined);
  const settingsMenu = !placePicker && shellRoute.builtInContextualSurface === "settings";
  const channelSection = channelsFirst ? channelsFirstSection(shellRoute.companySegments) : null;
  const sessionRoute = channelsFirst ? matchSessionStripPath(location.pathname) : null;
  const sessionRef = sessionRoute?.ref ?? null;
  const sessionsSearch = sessionRoute ? location.search : "";
  const queryClient = useQueryClient();
  const toast = useOptionalToastActions();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const { openQuickAdd, openNewAgent, openNewProject } = useDialogActions();
  const { isMobile, setSidebarOpen } = useSidebar();
  const { collapsed: sidebarCollapsed, toggleCollapsed: toggleSidebarCollapsed } = useSidebarRail();
  const { theme, toggleTheme } = useTheme();
  const { hidden: hiddenSettings } = useHiddenSettings();
  const isCloud = Boolean(useCloudInstance());
  const searchQuery = query.trim();
  const searching = searchQuery.length > 0;
  const onIssueDetail = isOnIssueDetail(location.pathname);
  const { data: experimentalSettings } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const { enabled: responsibilitiesEnabled } = useResponsibilitiesEnabled();
  const fileViewerEnabled = experimentalSettings?.enableExperimentalFileViewer === true;

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setPickingPlace(false);
        setOpen((current) => !current);
        if (isMobile) setSidebarOpen(false);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isMobile, setSidebarOpen]);

  useEffect(() => {
    if (!tabsEnabled) return;
    function pickPlace() {
      setQuery("");
      setPickingPlace(true);
      setOpen(true);
    }
    window.addEventListener(OPEN_PLACE_PICKER, pickPlace);
    return () => window.removeEventListener(OPEN_PLACE_PICKER, pickPlace);
  }, [tabsEnabled]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setPickingPlace(false);
    }
  }, [open]);

  const { data: agents = [] } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });

  const { data: channels } = useQuery({
    queryKey: ["channels", "list", selectedCompanyId ?? ""],
    queryFn: () => channelsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && open && placePicker,
  });

  const { data: projects = [] } = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });

  const { data: labels = [] } = useQuery({
    queryKey: queryKeys.issues.labels(selectedCompanyId!),
    queryFn: () => issuesApi.listLabels(selectedCompanyId!),
    enabled: !!selectedCompanyId && open,
  });

  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: open,
  });

  const currentUserId = session?.user?.id ?? session?.session?.userId ?? null;
  const recentsKey = selectedCompanyId ? paletteRecentsKey(selectedCompanyId, currentUserId) : null;
  const { entries: recentTasks } = useRecentTasks({ companyId: selectedCompanyId, userId: currentUserId });

  useEffect(() => {
    if (open && recentsKey) setRecentIds(readPaletteRecents(recentsKey));
  }, [open, recentsKey]);

  const parserContext = useMemo<SearchQueryParserContext>(() => ({
    currentUserId,
    agents,
    projects,
    labels,
  }), [agents, currentUserId, labels, projects]);
  const parsedQuery = useMemo(() => parseSearchQuery(query, parserContext), [parserContext, query]);
  const taskSearchText = parsedQuery.query.trim();

  // Wait for a short pause in typing before asking the server for tasks; the
  // pages, settings and agents above rank instantly on the client meanwhile.
  const [debouncedTaskSearch, setDebouncedTaskSearch] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedTaskSearch(taskSearchText), 120);
    return () => window.clearTimeout(timer);
  }, [taskSearchText]);

  const { data: searchedIssues = [] } = useQuery({
    queryKey: queryKeys.issues.search(selectedCompanyId!, debouncedTaskSearch, undefined, TASK_SEARCH_LIMIT),
    queryFn: () =>
      issuesApi.list(selectedCompanyId!, { q: debouncedTaskSearch, limit: TASK_SEARCH_LIMIT, includeRoutineExecutions: true }),
    enabled: !!selectedCompanyId && open && debouncedTaskSearch.length > 0,
    placeholderData: keepPreviousData,
  });

  const close = useCallback(() => setOpen(false), []);

  const go = useCallback((path: string) => {
    setOpen(false);
    navigate(path);
  }, [navigate]);

  const goFullSearch = useCallback(() => {
    go(buildFullSearchPath(searchQuery, parserContext));
  }, [go, parserContext, searchQuery]);

  const pauseResume = useMutation({
    mutationFn: ({ agent, action }: { agent: Agent; action: "pause" | "resume" }) =>
      action === "pause"
        ? agentsApi.pause(agent.id, selectedCompanyId ?? undefined)
        : agentsApi.resume(agent.id, selectedCompanyId ?? undefined),
    onSuccess: async (_result, { agent, action }) => {
      if (selectedCompanyId) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(selectedCompanyId) });
      }
      toast?.pushToast({ title: action === "pause" ? `${agent.name} is paused` : `${agent.name} is running again`, tone: "success" });
    },
    onError: (_error, { agent, action }) => {
      toast?.pushToast({ title: `Couldn't ${action} ${agent.name}`, tone: "error" });
    },
  });

  const inboxBadge = useInboxBadge(open ? selectedCompanyId : null);
  const { count: attentionCount } = useAttentionBadge(selectedCompanyId, { enabled: channelsFirst });
  const needsYou = channelsFirst ? attentionCount : inboxBadge.inbox;
  const showStatus = experimentalSettings?.enableStatusCards === true;
  const showCases = experimentalSettings?.enableCases === true;
  const showWorkspaces = experimentalSettings?.enableIsolatedWorkspaces === true;
  const showConferenceRoom = experimentalSettings?.enableConferenceRoomChat === true;
  const { data: primaryAgent } = usePrimaryAgent(open ? selectedCompanyId : null);

  // Ask AI (⌘↵): the question becomes a task for your main agent, and its answer comes back to your Inbox.
  const askAgent = useCallback(async (question: string) => {
    const companyId = selectedCompanyId;
    if (!companyId || !question) return;
    const candidates = agents.filter(isAgentTaskTarget);
    const agent =
      candidates.find((item) => item.id === primaryAgent?.primaryAgentId) ??
      candidates.find((item) => item.role === "ceo") ??
      null;
    setOpen(false);
    if (!agent) {
      toast?.pushToast({ title: "No agent to ask yet", body: "Hire an agent first, then ask again.", tone: "warn" });
      return;
    }
    const title = question.length > 200 ? `${question.slice(0, 197).trimEnd()}…` : question;
    try {
      const issue = await issuesApi.create(companyId, {
        title,
        description: `${question}\n\nAsked from the command menu. Answer in a comment on this task.`,
        status: "todo",
        priority: "medium",
        assigneeAgentId: agent.id,
        idempotencyKey: createUuid(),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
      const ref = issue.identifier ?? issue.id;
      const prefix = selectedCompany?.issuePrefix?.trim();
      toast?.pushToast({
        title: `Asked ${agent.name}: “${question.length > 40 ? `${question.slice(0, 40)}…` : question}”`,
        body: "The answer lands in your Inbox.",
        tone: "success",
        action: prefix ? { label: `Open ${ref}`, href: `/${prefix}/issues/${ref}` } : undefined,
      });
    } catch {
      toast?.pushToast({ title: `Couldn't ask ${agent.name}`, body: "Nothing was sent. Try again.", tone: "error" });
    }
  }, [agents, primaryAgent?.primaryAgentId, queryClient, selectedCompany?.issuePrefix, selectedCompanyId, toast]);

  const staticEntries = useMemo<PaletteEntry[]>(() => {
    const entries: PaletteEntry[] = [];
    const page = (
      id: string,
      title: string,
      path: string,
      icon: LucideIcon,
      options: Partial<PaletteEntry> = {},
    ) => {
      entries.push({
        id: `page:${id}`,
        group: "goto",
        title,
        icon,
        kind: "Page",
        remember: true,
        place: path,
        run: () => go(path),
        ...options,
      });
    };
    const setting = (
      id: string,
      title: string,
      path: string,
      icon: LucideIcon,
      keywords: string[],
      description: string,
      options: Partial<PaletteEntry> = {},
    ) => {
      entries.push({
        id: `setting:${id}`,
        group: "settings",
        title,
        context: "Settings",
        keywords: ["settings", "preferences", ...keywords],
        icon,
        kind: "Setting",
        description,
        remember: true,
        searchOnly: true,
        place: path,
        run: () => go(path),
        ...options,
      });
    };
    const showSetting = (key: string) => !hiddenSettings.has(key);

    // Actions
    if (needsYou > 0) {
      entries.push({
        id: "action:review-inbox",
        group: "actions",
        title: `Review ${needsYou} ${needsYou === 1 ? "thing" : "things"} that need you`,
        keywords: ["inbox", "needs me", "attention", "review", "unread"],
        icon: Inbox,
        hint: "made for you",
        kind: "Action",
        description: "Opens your Inbox.",
        run: () => go(channelsFirst ? "/inbox/mine" : "/inbox"),
      });
    }
    entries.push({
      id: "action:new-task",
      group: "actions",
      title: "New task",
      keywords: ["create task", "add issue", "new issue", "todo", "ticket", "quick add"],
      icon: SquarePen,
      keys: QUICK_ADD_KEYS,
      kind: "Action",
      description: "Opens the quick add. p1 sets priority, #project, +agent and @label set the rest.",
      run: () => {
        close();
        openQuickAdd();
      },
    });
    entries.push({
      id: "action:ramble",
      group: "actions",
      title: "Ramble a few tasks",
      keywords: ["voice", "dictate", "talk", "hex", "speak", "quick ramble"],
      icon: AudioLines,
      keys: QUICK_RAMBLE_KEYS,
      kind: "Action",
      description: "Say your tasks out loud. Hex does the listening.",
      run: () => {
        close();
        openQuickAdd({ mode: "ramble" });
      },
    });
    entries.push({
      id: "action:shortcuts",
      group: "actions",
      title: "Show keyboard shortcuts",
      keywords: ["hotkeys", "keys", "cheatsheet", "help"],
      icon: Keyboard,
      keys: ["?"],
      kind: "Action",
      description: "Every shortcut on one sheet.",
      run: () => {
        close();
        window.dispatchEvent(new Event(OPEN_SHORTCUTS_EVENT));
      },
    });
    entries.push({
      id: "action:usage",
      group: "actions",
      title: "Show usage",
      keywords: ["costs", "spend", "tokens", "billing", "limits"],
      icon: DollarSign,
      kind: "Action",
      description: "What runs cost, by agent and by day.",
      run: () => go("/activity/costs"),
    });
    if (onIssueDetail && fileViewerEnabled) {
      entries.push({
        id: "action:open-file",
        group: "actions",
        title: "Open a file in this task",
        keywords: ["file viewer", "code", "attachment"],
        icon: FileCode2,
        keys: ["G", "F"],
        kind: "Action",
        description: "Opens the file viewer for the task on screen.",
        run: () => {
          close();
          window.dispatchEvent(new CustomEvent("paperclip:open-file-viewer"));
        },
      });
    }
    entries.push({
      id: "action:new-agent",
      group: "actions",
      title: "New agent",
      keywords: ["hire", "create agent", "add agent", "employee", "bot"],
      icon: Plus,
      kind: "Action",
      description: "Opens the form to hire a new agent.",
      run: () => {
        close();
        openNewAgent();
      },
    });
    entries.push({
      id: "action:new-project",
      group: "actions",
      title: "New project",
      keywords: ["create project", "add project"],
      icon: FolderPlus,
      kind: "Action",
      description: "Opens the new project form.",
      run: () => {
        close();
        openNewProject();
      },
    });
    entries.push({
      id: "action:toggle-theme",
      group: "actions",
      title: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
      keywords: ["theme", "dark mode", "light mode", "appearance", "colors"],
      icon: theme === "dark" ? Sun : Moon,
      kind: "Action",
      description: "Changes the theme on this device. Pick it again to switch back.",
      run: () => {
        close();
        toggleTheme();
      },
    });
    entries.push({
      id: "action:send-feedback",
      group: "actions",
      title: "Send feedback",
      keywords: ["feedback", "bug", "report", "linear", "issue"],
      icon: MessageSquareText,
      keys: [modKeyLabel(), "⇧", "F"],
      kind: "Action",
      description: "Opens the feedback box. It files a Linear issue with this page's link.",
      run: () => {
        close();
        openFeedbackDialog();
      },
    });
    if (channelsFirst) {
      const current = readSessionStrip(sessionsSearch, sessionRef);
      entries.push({
        id: "action:new-session-pane",
        group: "actions",
        title: "New session pane",
        keywords: ["sessions", "pane", "new chat"],
        icon: MessagesSquare,
        kind: "Action",
        run: () => go(sessionStripHref(sessionsSearch, openSessionStripPane(current, newSessionDraftId()))),
      });
      const active = current.active;
      if (active) entries.push({
        id: "action:close-session-pane",
        group: "actions",
        title: "Close session pane",
        keywords: ["sessions", "pane", "close"],
        icon: MessagesSquare,
        keys: [modKeyLabel(), "W"],
        kind: "Action",
        searchOnly: true,
        run: () => go(sessionStripHref(sessionsSearch, closeSessionStripPane(current, active))),
      });
    }
    if (!isMobile && !channelsFirst) {
      entries.push({
        id: "action:new-session-pane",
        group: "actions",
        title: "New session pane",
        keywords: ["sessions", "pane", "split", "tile", "new chat"],
        icon: MessagesSquare,
        keys: [modKeyLabel(), "T"],
        kind: "Action",
        description: "Opens a blank session beside the ones you have open.",
        run: () => {
          close();
          sessionPanesStore.update(openFreshPane);
          go("/sessions");
        },
      });
      if (sessionPanesStore.get().panes.length > 1) entries.push({
        id: "action:close-session-pane",
        group: "actions",
        title: "Close session pane",
        keywords: ["sessions", "pane", "close"],
        icon: MessagesSquare,
        keys: [modKeyLabel(), "W"],
        kind: "Action",
        description: "Closes the focused session pane.",
        searchOnly: true,
        run: () => {
          close();
          sessionPanesStore.update((state) => closePane(state));
          const next = sessionPanesStore.get();
          const ref = next.panes.find((pane) => pane.id === next.focusedId)?.ref;
          go(ref ? `/sessions/${encodeURIComponent(ref)}` : "/sessions");
        },
      });
    }
    if (channelsFirst ? channelSection !== null : !isMobile) {
      entries.push({
        id: "action:toggle-sidebar",
        group: "actions",
        title: sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
        keywords: ["sidebar", "rail", "navigation", "collapse", "expand"],
        icon: sidebarCollapsed ? PanelLeftOpen : PanelLeftClose,
        keys: sidebarToggleKeys(),
        kind: "Action",
        description: channelsFirst ? "Shows or hides this section’s sidebar." : "Shrinks the sidebar to an icon rail, or opens it again.",
        searchOnly: true,
        run: () => {
          close();
          toggleSidebarCollapsed();
        },
      });
    }

    // Pages
    if (channelsFirst) {
      page("channels", "Channels", "/channels", Hash, { keywords: ["home", "channels", "conversations"], keys: navShortcutKeys("home") });
      page("dashboard", "Home composer", "/home", House, { keywords: ["new task", "new session", "prompt"], searchOnly: true });
      if (showStatus) page("status", "Status", "/status", LayoutGrid, { searchOnly: true });
      if (showCases) page("cases", "Cases", "/cases", Layers, { searchOnly: true });
      if (showWorkspaces) page("workspaces", "Workspaces", "/workspaces", GitBranch, { searchOnly: true });
      if (showConferenceRoom) page("conference-room", "Board chat", "/board-chat", MessagesSquare, { keywords: ["conference room"], searchOnly: true });
      page("ideas", "Ideas", "/ideas", Lightbulb, { searchOnly: true });
      page("wiki", "Wiki", "/wiki", Library, { searchOnly: true });
      page("org", "Org chart", "/org", Users, { searchOnly: true });
      page("standup", "Standup", "/standup", MessageSquareText, { searchOnly: true });
      page("retros", "Retros", "/retros", History, { searchOnly: true });
      page("live-dashboard", "Live dashboard", "/dashboard/live", ChartNoAxesColumn, { searchOnly: true });
      page("companies", "Organizations", "/companies", Users, { searchOnly: true });
      page("timeline", "Timeline", "/activity/timeline", History, { searchOnly: true });
      page("commentary", "Commentary", "/activity/commentary", MessageSquareText, { searchOnly: true });
      page("decisions", "Decisions", "/decisions", Inbox, { searchOnly: true });
    } else {
      page("dashboard", "Home", resolveNavShortcutPath("home"), House, { keywords: ["home", "dashboard", "new task", "prompt"], keys: navShortcutKeys("home") });
    }
    if (responsibilitiesEnabled) {
      page("responsibilities", "Responsibilities", "/responsibilities", Compass, { keywords: ["dashboard", "responsibilities", "owners"], searchOnly: channelsFirst });
    }
    page("inbox", "Inbox", channelsFirst ? "/inbox/mine" : resolveNavShortcutPath("inbox"), Inbox, {
      keywords: ["inbox", "decisions", "approvals", "pending", "review", "attention", "notifications"],
      description: "What's waiting on you: decisions, approvals and questions from agents.",
      keys: navShortcutKeys("inbox"),
    });
    if (combinedInboxTasksEnabled) {
      page("my-work", "My work", "/issues?view=mine", Inbox, { keywords: ["assigned to me", "mine"] });
    }
    page("chat", channelsFirst ? "Agent chats" : "Chat", "/chats", MessageCircle, { keywords: ["chat", "messages", "conversations", "dm", "talk"], keys: navShortcutKeys("chats") });
    page("sessions", "Sessions", "/sessions", MessagesSquare, { keywords: ["threads", "work", "conversations", "craft"], keys: navShortcutKeys("sessions") });
    page("rooms", "Rooms", "/rooms", UsersRound, { keywords: ["group chat", "multi-agent", "channels"], searchOnly: true });
    page("tasks", "Tasks", "/issues", CircleCheck, { keywords: ["issues", "tickets", "todo", "board"], keys: navShortcutKeys("tasks") });
    page("projects", "Projects", "/projects", Hexagon, { keywords: ["bets", "cycles"], keys: navShortcutKeys("projects") });
    page("overview", "Overview", resolveNavShortcutPath("overview"), ChartNoAxesColumn, { keywords: ["summary", "status", "health"], ...(channelsFirst ? { searchOnly: true } : { keys: navShortcutKeys("overview") }) });
    page("goals", "Goals", "/goals", Target, { keywords: ["objectives", "okrs"], searchOnly: true });
    page("agents", channelsFirst ? "Agents" : "All agents", "/agents/all", Bot, { keywords: ["team", "org chart", "employees", "bots"], keys: navShortcutKeys("agents") });
    page("routines", placePicker ? "Loops" : "Routines", "/routines", Repeat, { keywords: ["loops", "schedules", "recurring", "cron"], keys: navShortcutKeys("loops") });
    page("artifacts", placePicker ? "Files" : "Artifacts", "/artifacts", Package, { keywords: ["files", "documents", "outputs", "deliverables"], keys: navShortcutKeys("files") });
    page("skills", "Skills", "/skills", Library, { keywords: ["abilities", "playbooks"], searchOnly: true });
    page("plugins", "Apps", "/apps", Puzzle, { keywords: ["plugins", "connectors", "integrations", "connections", "tools"], searchOnly: true });
    page("audit", "Audit", "/activity", History, { keywords: ["activity", "log", "history", "events"], searchOnly: true });
    page("runs", "Runs", "/activity/runs", Timer, { context: "Audit", keywords: ["executions", "heartbeats", "jobs"], searchOnly: true });
    page("costs", "Costs", "/activity/costs", DollarSign, { context: "Audit", keywords: ["spend", "money", "usage", "billing", "tokens"], searchOnly: true });
    page("budgets", "Budgets", "/activity/budgets", Wallet, { context: "Audit", keywords: ["limits", "spend cap"], searchOnly: true });
    page("search", "Search", "/search", Search, { keywords: ["find"], searchOnly: true });

    if (placePicker) {
      for (const channel of channels ?? []) {
        if (channel.companyId !== selectedCompanyId) continue;
        page(`channel:${channel.id}`, `#${channel.name}`, `/channels/c/${channel.id}`, Hash, {
          kind: "Channel", keywords: ["channel"], searchOnly: true,
        });
      }
    }

    // Settings, as the settings sidebar shows them.
    setting("general", "Settings", "/company/settings", SlidersHorizontal, ["general", "config", "options", "company"], "Company-wide settings.", {
      context: "General",
      searchOnly: false,
      keys: navShortcutKeys("settings"),
      keywords: ["preferences", "general", "config", "configuration", "options", "company settings"],
    });
    setting("preferences", "Preferences", "/company/settings/preferences", UserRoundCog, ["time zone", "location", "about me", "send messages"], "Your personal preferences.");
    if (showSetting("instance.profile")) {
      setting("profile", "Profile", `${INSTANCE_SETTINGS_PATH_PREFIX}/profile`, UserRoundPen, ["my profile", "account", "name", "avatar"], "Your own name and picture.");
    }
    if (showSetting("company.members")) {
      setting("members", "Members", "/company/settings/members", Users, ["people", "team", "invite", "users", "seats"], "Who's in this workspace, and invites.");
    }
    if (showSetting("company.secrets")) {
      setting("secrets", "Secrets", "/company/settings/secrets", KeyRound, ["keys", "api keys", "env", "credentials", "tokens", "variables"], "Credentials agents can use.");
    }
    if (showSetting("instance.environments")) {
      setting("environments", "Environments", `${INSTANCE_SETTINGS_PATH_PREFIX}/environments`, MonitorCog, ["sandbox", "machines", "runtime", "workspaces"], "Where agents run.");
    }
    setting("instructions", "Instructions", "/company/settings/instructions", ScrollText, ["global instructions", "agents.md", "system prompt", "adhd", "prompt", "rules"], "What every agent reads first, on every run.");
    setting("agent-defaults", "Agent defaults", "/company/settings/agent-defaults", Bot, ["default model", "default connection", "everyday", "light", "gpt", "new agents", "agents settings"], "The connection and model new agents start on.");
    setting("ai-accounts", "AI accounts", "/company/settings/ai-accounts", Bot, ["openai", "anthropic", "claude", "chatgpt", "openrouter", "model", "subscription", "api key", "llm"], "Model accounts your agents run on.");
    setting("labels", "Labels", "/company/settings/labels", Tag, ["tags", "categories", "jev", "auto label", "session labels"], "Labels Jev adds to new tasks.");
    setting("connections", "Connections", "/company/settings/connections", Link2, ["integrations", "oauth", "accounts", "apps"], "Accounts connected to this workspace.");
    if (showSetting("instance.access")) {
      setting("access", "Access", `${INSTANCE_SETTINGS_PATH_PREFIX}/access`, Shield, ["permissions", "sign in", "auth", "security", "roles"], "Who can sign in, and how.");
    }
    if (showSetting("company.export")) {
      setting("export", "Export", "/company/export", Download, ["backup", "download"], "Download this workspace.");
    }
    if (!isCloud && showSetting("company.import")) {
      setting("import", "Import", "/company/import", Upload, ["restore", "upload"], "Bring a workspace in from an export.");
    }
    setting("experimental", "Experimental",
      experimentalSettingsPath(showSetting("instance.experimental")),
      FlaskConical, ["labs", "beta", "feature flags", "channels-first layout"], "Features that are still being tried out.");
    if (showSetting("instance.plugins")) {
      setting("system-plugins", "System plugins", `${INSTANCE_SETTINGS_PATH_PREFIX}/plugins`, Puzzle, ["extensions", "installed plugins"], "Plugins installed on this instance.");
    }
    if (showSetting("instance.adapters")) {
      setting("adapters", "Adapters", `${INSTANCE_SETTINGS_PATH_PREFIX}/adapters`, Cpu, ["models", "providers", "harness", "llm"], "The model providers agents can run on.");
    }

    // Agents, their pages and quick actions on them.
    for (const agent of agents) {
      const ref = agentRouteRef(agent);
      const role = humanize(agent.title) ?? humanize(agent.role);
      const paused = agent.status === "paused";
      const avatar = <AgentAvatar agent={agent} size={20} />;
      entries.push({
        id: `agent:${agent.id}`,
        group: "agents",
        title: agent.name,
        context: role ?? undefined,
        keywords: [agent.role ?? "", agent.title ?? "", agent.urlKey ?? "", "agent"].filter(Boolean),
        leading: avatar,
        badge: paused ? "Paused" : undefined,
        kind: "Agent",
        remember: true,
        place: agentUrl(agent),
        run: () => go(agentUrl(agent)),
      });
      for (const section of AGENT_DETAIL_NAVIGATION) {
        for (const item of section.items) {
          if (item.value === "overview") continue;
          const path = agentDetailHref(ref, item.value);
          entries.push({
            id: `agent-page:${agent.id}:${item.value}`,
            group: "agentPages",
            title: item.label,
            context: agent.name,
            contextFirst: true,
            keywords: [section.label.toLowerCase(), "agent settings", ...(item.value === "runtime" ? ["model", "adapter", "config"] : [])],
            leading: avatar,
            kind: `${section.label} page`,
            searchOnly: true,
            remember: true,
            place: path,
            run: () => go(path),
          });
        }
      }
      entries.push({
        id: `action:chat:${agent.id}`,
        group: "actions",
        title: `Chat with ${agent.name}`,
        keywords: ["message", "talk", "dm", "ask"],
        icon: MessageCircle,
        kind: "Action",
        description: `Opens your chat with ${agent.name}.`,
        searchOnly: true,
        remember: true,
        place: `/chats/${encodeURIComponent(ref)}`,
        run: () => go(`/chats/${encodeURIComponent(ref)}`),
      });
      if (agent.status !== "pending_approval") {
        entries.push({
          id: `action:${paused ? "resume" : "pause"}:${agent.id}`,
          group: "actions",
          title: paused ? `Resume ${agent.name}` : `Pause ${agent.name}`,
          keywords: paused ? ["unpause", "start", "wake"] : ["stop", "halt", "hold"],
          icon: paused ? Play : Pause,
          kind: "Action",
          description: paused
            ? `${agent.name} picks work up again.`
            : `${agent.name} stops picking up work until you resume it.`,
          searchOnly: true,
          run: () => {
            close();
            pauseResume.mutate({ agent, action: paused ? "resume" : "pause" });
          },
        });
      }
    }

    for (const project of projects) {
      const path = projectUrl(project);
      entries.push({
        id: `project:${project.id}`,
        group: "projects",
        title: project.name,
        keywords: project.description ? [project.description] : [],
        icon: Hexagon,
        kind: "Project",
        description: project.description ?? undefined,
        searchOnly: true,
        remember: true,
        place: path,
        run: () => go(path),
      });
    }

    return entries;
    // pauseResume.mutate is stable; leaving the mutation object out keeps this list from rebuilding on every run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    agents,
    channels,
    placePicker,
    selectedCompanyId,
    close,
    channelsFirst,
    channelSection,
    showStatus,
    showCases,
    showWorkspaces,
    showConferenceRoom,
    sessionRef,
    sessionsSearch,
    combinedInboxTasksEnabled,
    fileViewerEnabled,
    go,
    hiddenSettings,
    isCloud,
    isMobile,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    needsYou,
    onIssueDetail,
    openNewAgent,
    openQuickAdd,
    openNewProject,
    projects,
    responsibilitiesEnabled,
    theme,
    toggleTheme,
  ]);

  const taskEntry = useCallback((task: PaletteTask, fallbackScore?: number): PaletteEntry => {
    const path = `/issues/${recentTaskPathRef(task)}`;
    return {
      id: `task:${task.id}`,
      group: "tasks",
      title: task.title,
      context: task.identifier ?? undefined,
      contextFirst: true,
      leading: <StatusIcon {...taskStatusIconProps(task)} />,
      kind: "Task",
      remember: false,
      fallbackScore,
      place: path,
      run: () => go(path),
    };
  }, [go]);

  const groups = useMemo<RankedGroup[]>(() => {
    const available = placePicker ? staticEntries.filter((entry) => entry.place) : staticEntries;
    if (!searching) {
      if (settingsMenu) {
        return [{ key: "settings", rows: available.filter((entry) => entry.group === "settings").map(unranked) }];
      }
      const byId = new Map(available.map((entry) => [entry.id, entry]));
      const recentRows: RankedEntry[] = [];
      for (const id of recentIds) {
        const entry = byId.get(id);
        if (entry) recentRows.push(unranked({ ...entry, id: `recent:${entry.id}`, group: "recent" }));
        if (recentRows.length >= 3) break;
      }
      for (const task of recentTasks) {
        if (recentRows.length >= 6) break;
        const entry = taskEntry(task);
        recentRows.push(unranked({ ...entry, id: `recent:${entry.id}`, group: "recent" }));
      }
      const pick = (group: GroupKey, cap: number) =>
        available.filter((entry) => entry.group === group && !entry.searchOnly).slice(0, cap).map(unranked);
      return [
        { key: "recent", rows: recentRows },
        { key: "actions", rows: pick("actions", 7) },
        { key: "settings", rows: pick("settings", 1) },
        { key: "goto", rows: pick("goto", 10) },
        { key: "agents", rows: pick("agents", 8) },
      ] satisfies RankedGroup[];
    }

    const tokens = tokenizeQuery(searchQuery);
    const ranked: RankedEntry[] = [];
    const consider = (entry: PaletteEntry) => {
      const match = scorePaletteEntry(tokens, { title: entry.title, context: entry.context, keywords: entry.keywords });
      if (!match && entry.fallbackScore === undefined) return;
      // An agent's pages show up when the query names the agent or the page,
      // not for every agent whenever a keyword like "settings" matches.
      if (entry.group === "agentPages" && match && match.titleRanges.length === 0 && match.contextRanges.length === 0) return;
      const base = match?.score ?? entry.fallbackScore ?? 0;
      const recentBoost = entry.remember && recentIds.includes(entry.id) ? 4 : 0;
      ranked.push({
        entry,
        score: base + GROUP_BOOST[entry.group] + recentBoost,
        titleRanges: match?.titleRanges ?? [],
        contextRanges: match?.contextRanges ?? [],
      });
    };
    available.forEach(consider);
    // Server matches stay even when the text that matched (a description or comment) isn't shown.
    if (debouncedTaskSearch.length > 0) {
      const needle = searchQuery.toLowerCase();
      for (const issue of searchedIssues) {
        const exactId = issue.identifier?.toLowerCase() === needle;
        const entry = taskEntry(issue, exactId ? 140 : 30);
        if (placePicker && isSessionIssue(issue)) consider({
          ...entry,
          id: `session:${issue.id}`,
          title: `Session: ${issue.title}`,
          kind: "Session",
          place: `/sessions/${recentTaskPathRef(issue)}`,
          keywords: ["session"],
        });
        if (exactId) {
          ranked.push({ entry, score: 140, titleRanges: [], contextRanges: [[0, issue.identifier!.length]] });
        } else {
          consider(entry);
        }
      }
    }

    const byGroup = new Map<GroupKey, RankedEntry[]>();
    for (const row of ranked) {
      const rows = byGroup.get(row.entry.group) ?? [];
      rows.push(row);
      byGroup.set(row.entry.group, rows);
    }
    return [...byGroup.entries()]
      .map(([key, rows]) => ({
        key,
        rows: rows.sort((a, b) => b.score - a.score).slice(0, SEARCH_GROUP_CAP[key]),
      }))
      .filter((group) => group.rows.length > 0)
      .sort((a, b) => b.rows[0]!.score - a.rows[0]!.score);
  }, [debouncedTaskSearch, placePicker, recentIds, recentTasks, searchQuery, searchedIssues, searching, settingsMenu, staticEntries, taskEntry]);

  const visibleRows = useMemo(() => groups.flatMap((group) => group.rows), [groups]);
  const firstValue = visibleRows[0]?.entry.id ?? (searching && !placePicker ? SEARCH_ALL_VALUE : "");

  // Keep the highlight on the best match as results change; arrow keys move it from there.
  useEffect(() => {
    setSelected(firstValue);
  }, [firstValue, searchQuery]);

  function choose(entry: PaletteEntry) {
    if (entry.remember && recentsKey) {
      setRecentIds(pushPaletteRecent(recentsKey, entry.id.replace(/^recent:/, "")));
    }
    if (placePicker && entry.place && sessionTabs) {
      if (sessionTabs.open(applyCompanyPrefix(entry.place, sessionTabs.prefix), entry.title)) close();
      return;
    }
    entry.run();
  }

  const nothingMatched = searching && visibleRows.length === 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && isMobile) setSidebarOpen(false);
      }}
    >
      <DialogContent
        showCloseButton={false}
        disableMotion
        className="gap-0 overflow-hidden rounded-xl border-transparent bg-(--rf-raised) p-0 shadow-(--rf-overlay-shadow) sm:max-w-(--sz-680px) md:top-(--sz-120px) md:translate-y-0"
        data-testid="command-palette"
      >
        <DialogTitle className="sr-only">{placePicker ? "New tab" : "Command palette"}</DialogTitle>
        <DialogDescription className="sr-only">
          {placePicker ? "Choose a place to open in a tab."
            : `Jump to any page, setting, agent, project or task, run an action, or ask an agent with ${modKeyLabel()} Enter.`}
        </DialogDescription>
        <Command
          shouldFilter={false}
          loop
          value={selected}
          onValueChange={setSelected}
          className="bg-transparent text-foreground **:data-[slot=command-input-wrapper]:h-14 **:data-[slot=command-input-wrapper]:pr-44 **:data-[slot=command-input-wrapper]:pl-5 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-(--rf-ink-3) [&_[cmdk-group]]:px-2"
        >
          <div className="relative">
            <CommandInput
              placeholder={placePicker ? "Find a place…" : "Search tasks or type a command…"}
              aria-label={placePicker ? "Find a place" : "Search tasks or type a command"}
              value={query}
              onValueChange={setQuery}
              className="h-14 text-base md:text-base"
              onKeyDown={(event) => {
                if (!placePicker && event.key === "Enter" && (event.metaKey || event.ctrlKey) && searching) {
                  event.preventDefault();
                  void askAgent(searchQuery);
                }
              }}
            />
            <div className="absolute top-1/2 right-3 flex -translate-y-1/2 items-center gap-2">
              {!placePicker && <HotkeyTooltip label="Ask an agent. The answer lands in your Inbox" keys={[modKeyLabel(), "↵"]} side="bottom">
                <button
                  type="button"
                  disabled={!searching}
                  onClick={() => void askAgent(searchQuery)}
                  data-testid="command-ask-ai"
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-border pr-1.5 pl-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-60 disabled:hover:text-muted-foreground"
                >
                  <Bot className="size-3.5" aria-hidden />
                  Ask AI
                  <Keycap>{modKeyLabel()}↵</Keycap>
                </button>
              </HotkeyTooltip>}
              <button type="button" aria-label="Close" onClick={close} className="hidden sm:inline-flex">
                <Keycap>esc</Keycap>
              </button>
            </div>
          </div>
          <div className="flex min-h-0">
            <CommandList className="max-h-(--sz-420px) min-w-0 flex-1 scroll-py-2 overscroll-contain p-1.5">
              {nothingMatched ? (
                <div className="px-3 pt-6 pb-2 text-center text-sm text-muted-foreground">
                  {placePicker ? "No places match." : `Nothing matches. Press ${modKeyLabel()}↵ to ask an agent instead`}
                </div>
              ) : null}
              {groups.map((group, index) =>
                group.rows.length === 0 ? null : (
                  <CommandGroup key={group.key} heading={GROUP_LABEL[group.key]} className={index > 0 ? "pt-1" : undefined}>
                    {group.rows.map((row) => (
                      <PaletteRow
                        key={`${group.key}:${row.entry.id}`}
                        row={row}
                        selected={row.entry.id === selected}
                        onSelect={() => choose(row.entry)}
                      />
                    ))}
                  </CommandGroup>
                ),
              )}
              {searching && !placePicker ? (
                <>
                  {visibleRows.length > 0 ? <CommandSeparator className="my-1" /> : null}
                  <CommandGroup>
                    <CommandItem
                      value={SEARCH_ALL_VALUE}
                      onSelect={goFullSearch}
                      className="h-11 gap-3 rounded-lg px-3 text-sm data-[selected=true]:bg-(--rf-hover) data-[selected=true]:text-foreground"
                      data-testid="command-search-all"
                    >
                      <span className="flex size-6 items-center justify-center">
                        <Search className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        Search everything for <span className="font-medium text-foreground">&ldquo;{searchQuery}&rdquo;</span>
                      </span>
                    </CommandItem>
                  </CommandGroup>
                </>
              ) : null}
            </CommandList>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

function PaletteRow({ row, selected, onSelect }: { row: RankedEntry; selected: boolean; onSelect: () => void }) {
  const { entry } = row;
  const Icon = entry.icon;
  const context = entry.context ? (
    <Highlight text={entry.context} ranges={row.contextRanges} className="shrink-0 text-muted-foreground" />
  ) : null;
  return (
    <CommandItem
      value={entry.id}
      onSelect={onSelect}
      className="h-11 gap-3 rounded-lg px-3 text-sm transition-colors duration-150 data-[selected=true]:bg-(--rf-hover) data-[selected=true]:text-foreground"
      data-testid={`command-row-${entry.group}`}
      title={entry.description}
    >
      <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground">
        {entry.leading ?? (Icon ? <Icon className="size-4" /> : null)}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2 truncate">
        {entry.contextFirst && context ? (
          <>
            {entry.group === "tasks" || entry.kind === "Task" ? (
              <Highlight text={entry.context!} ranges={row.contextRanges} className="shrink-0 font-mono text-xs text-muted-foreground" />
            ) : (
              <>
                {context}
                <span className="text-muted-foreground/60">›</span>
              </>
            )}
          </>
        ) : null}
        <Highlight text={entry.title} ranges={row.titleRanges} className="min-w-0 truncate text-foreground/90" />
        {!entry.contextFirst && entry.context ? (
          <Highlight
            text={entry.context}
            ranges={row.contextRanges}
            className="truncate text-xs text-muted-foreground"
            matchClassName="text-foreground/70"
          />
        ) : null}
      </span>
      {entry.badge ? (
        <span className="shrink-0 rounded-full border border-(--rf-held)/40 bg-(--rf-held-bg) px-2 py-0.5 text-xs text-(--rf-held)">
          {entry.badge}
        </span>
      ) : null}
      {entry.hint ? <span className="shrink-0 text-xs text-(--rf-ink-3)">{entry.hint}</span> : null}
      {entry.keys && entry.keys.length > 0 ? <Kbd reveal keys={entry.keys} className="ml-0" /> : null}
    </CommandItem>
  );
}
