import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PenLine } from "lucide-react";
import type { AttentionCloseMode, AttentionItem } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { heartbeatsApi } from "@/api/heartbeats";
import { decisionsApi } from "@/api/decisions";
import { issuesApi } from "@/api/issues";
import { Kbd } from "@/components/Kbd";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useDialogActions } from "@/context/DialogContext";
import { useOptionalToastActions } from "@/context/ToastContext";
import { useAttentionCloseActions, useAttentionViewFeed } from "@/hooks/useAttentionViews";
import { useApprovalQueue } from "@/hooks/useApprovalQueue";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { buildCompanyUserLabelMap } from "@/lib/company-members";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { hasBlockingShortcutDialog, isKeyboardShortcutTextInputTarget } from "@/lib/keyboardShortcuts";
import { groupInboxRequests, inboxApprovalThreadKey, inboxPendingApprovalEntries } from "@/lib/inbox-request-groups";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useNavigate, useSearchParams } from "@/lib/router";
import {
  applyInboxFilter,
  buildInboxThreads,
  countThreads,
  inboxTabFromPath,
  inboxTabPath,
  readInboxThreadFilter,
  runningThreads,
  threadsInTab,
  writeInboxThreadFilter,
  type InboxRunningTask,
  type InboxThread,
  type InboxThreadFilter,
} from "@/components/inbox-symphony/inbox-threads";
import { InboxFilterButton, InboxThreadFooter, InboxThreadList } from "@/components/inbox-symphony/InboxThreadList";
import { InboxPendingRequests } from "@/components/inbox-symphony/InboxPendingRequests";
import { QueryErrorState } from "@/components/QueryView";
import { needsYouItems } from "./Dashboard";
import { InboxLaterPicker, InboxMessageCard, InboxOpenSourceButton, InboxThreadView } from "@/components/inbox-symphony/InboxThreadView";
import { InboxAttentionActions, InboxExternalThread, InboxTaskMessages, InboxTaskReply } from "@/components/inbox-symphony/InboxThreadBodies";

/**
 * The Inbox (Sebastian's Wonder file Tuolomne → Active → "Symphony dark
 * prototype", the Titan app's Inbox). One list of every thread that needs
 * you, whatever it came from; Enter or a click opens the thread in place of
 * the list, at /inbox/:tab/:threadId, so reload and Back work. Esc returns to
 * the list. Only "Open in …" leaves the Inbox.
 *
 * The keyboard model follows Agentbox (GPL-3.0, Sebastian's earlier app;
 * renderer/src/App.tsx `onKey`, keys.ts, advance.ts): j/k walk the list and,
 * inside a thread, the queue; E done, L later, X hide, Z undo. Tab follows
 * the normal focus order. Acting inside a thread advances to the next one.
 */

function pathParts(pathname: string): { tabPath: string | undefined; threadId: string | null } {
  const parts = pathname.split("/").filter(Boolean);
  const at = parts.lastIndexOf("inbox");
  return { tabPath: at >= 0 ? parts[at + 1] : undefined, threadId: at >= 0 && parts[at + 2] ? decodeURIComponent(parts[at + 2]!) : null };
}

export function InboxThreads({ channelsFirst = false }: { channelsFirst?: boolean } = {}) {
  const { selectedCompanyId: companyId } = useCompany();
  const { userId } = useCoordinatorWorkspaceEnabled();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { openNewIssue } = useDialogActions();
  const toasts = useOptionalToastActions();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { tabPath, threadId } = pathParts(location.pathname);
  const tab = inboxTabFromPath(tabPath);

  useEffect(() => { setBreadcrumbs([{ label: "Inbox" }]); }, [setBreadcrumbs]);

  const mine = useAttentionViewFeed(companyId, "mine");
  // Needs can show its incoming threads before it has the history for the other tabs.
  const wantsArchive = !!threadId || tab !== "needs" || mine.isFetched;
  const archived = useAttentionViewFeed(companyId, "archived", { enabled: wantsArchive });
  const showPending = channelsFirst && tab === "needs" && !threadId;
  const queue = useApprovalQueue(showPending ? companyId : null);
  const mineTasks = useQuery({
    queryKey: [...queryKeys.issues.listMineByMe(companyId ?? ""), "inbox-threads", userId] as const,
    queryFn: ({ signal }) => issuesApi.inboxMine(companyId!, { signal }),
    enabled: !!companyId && !!userId,
    staleTime: 30_000,
  });
  const liveRuns = useQuery({
    queryKey: queryKeys.liveRuns(companyId ?? ""),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId!),
    enabled: !!companyId,
  });
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId ?? ""), queryFn: () => agentsApi.list(companyId!), enabled: !!companyId });
  const directory = useQuery({ queryKey: queryKeys.access.companyUserDirectory(companyId ?? ""), queryFn: () => accessApi.listUserDirectory(companyId!), enabled: !!companyId });
  const agentMap = useMemo(() => new Map((agents.data ?? []).map((agent) => [agent.id, agent])), [agents.data]);
  const userLabelMap = useMemo(() => buildCompanyUserLabelMap(directory.data?.users), [directory.data?.users]);

  // Cards you just closed leave at once; a failed close or an undo brings them back.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const forget = useCallback((item: AttentionItem) => setGone((current) => {
    const next = new Set(current);
    next.delete(item.id);
    return next;
  }), []);
  const closeActions = useAttentionCloseActions(companyId, {
    userLabelMap,
    onCloseFailed: forget,
    onRestored: forget,
  });
  const undoStack = useRef<AttentionItem[]>([]);

  const running = useMemo(() => {
    const tasks: InboxRunningTask[] = (mineTasks.data?.issues ?? []).map((issue) => ({
      id: issue.id,
      identifier: issue.identifier ?? null,
      title: issue.title,
      status: issue.status,
      priority: issue.priority ?? null,
      updatedAt: issue.updatedAt,
      href: createIssueDetailPath(issue.identifier ?? issue.id),
    }));
    return runningThreads(tasks, liveRuns.data ?? []);
  }, [mineTasks.data, liveRuns.data]);

  const threads = useMemo(() => buildInboxThreads({
    mine: mine.data,
    archived: archived.data,
    running,
    receiptActor: (actor) => (actor === userId ? "You" : userLabelMap.get(actor) ?? null),
  }).filter((thread) => !thread.item || !gone.has(thread.item.id)), [mine.data, archived.data, running, userId, userLabelMap, gone]);

  const counts = useMemo(() => countThreads(threads), [threads]);
  const filter = useMemo(() => readInboxThreadFilter(searchParams), [searchParams]);
  const setFilter = (next: InboxThreadFilter) => setSearchParams(writeInboxThreadFilter(searchParams, next));
  const tabAll = useMemo(() => threadsInTab(threads, tab), [threads, tab]);
  const decisionThreads = useMemo(() => showPending ? tabAll.filter((thread) => thread.item?.sourceKind === "decision") : [],
    [showPending, tabAll]);
  const openDecisions = useQuery({
    queryKey: queryKeys.decisions.list(companyId ?? "", "open"),
    queryFn: () => decisionsApi.list(companyId!, { status: "open" }),
    enabled: !!companyId && decisionThreads.length > 1,
  });
  const pendingEntries = useMemo(() => showPending
    ? inboxPendingApprovalEntries(queue.entries, queue.attention.data?.items ?? [], tabAll, userId)
    : [], [showPending, queue.entries, queue.attention.data, tabAll, userId]);
  const requestGroups = useMemo(() => showPending
    ? groupInboxRequests(pendingEntries, decisionThreads, queue.board.data ?? [], openDecisions.data ?? [])
    : [], [showPending, pendingEntries, decisionThreads, queue.board.data, openDecisions.data]);
  const approvalThreadKeys = useMemo(() => new Set(pendingEntries.map(inboxApprovalThreadKey)), [pendingEntries]);
  const personalThreads = useMemo(() => {
    const bySubject = new Map<string, string>();
    if (showPending) {
      for (const { id, item } of tabAll) {
        if (item) bySubject.set(`${item.sourceKind}:${item.subject.id}`, id);
      }
    }
    return bySubject;
  }, [showPending, tabAll]);
  const otherPendingApprovalCount = pendingEntries.filter((entry) => {
    const key = inboxApprovalThreadKey(entry);
    return key === null || !personalThreads.has(key);
  }).length;
  const otherThreads = useMemo(() => showPending ? tabAll.filter(({ item }) =>
    !item || (item.sourceKind !== "decision" && !approvalThreadKeys.has(`${item.sourceKind}:${item.subject.id}`))) : tabAll,
  [showPending, tabAll, approvalThreadKeys]);
  const list = useMemo(() => applyInboxFilter(otherThreads, filter), [otherThreads, filter]);
  const needsYouCount = showPending ? mine.data?.deskBadgeCount ?? needsYouItems(mine.data?.items).length : 0;
  const later = useMemo(() => threadsInTab(threads, "later"), [threads]);
  const current = threadId ? threads.find((thread) => thread.id === threadId) ?? null : null;
  const currentList = current ? (current.tab === "later" ? later : threadsInTab(threads, current.tab)) : list;
  const index = current ? currentList.findIndex((thread) => thread.id === current.id) : -1;

  const [selected, setSelected] = useState(0);
  const [laterOpen, setLaterOpen] = useState(false);
  const [laterFor, setLaterFor] = useState<InboxThread[] | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set());
  const [hint, setHint] = useState(true);
  useEffect(() => { setTicked(new Set()); }, [tab]);
  const [replySignal, setReplySignal] = useState(0);
  useEffect(() => { setSelected((value) => Math.max(0, Math.min(value, list.length - 1))); }, [list.length]);

  const base = `/inbox/${inboxTabPath(tab)}${location.search}`;
  const threadHref = useCallback((thread: InboxThread) =>
    `/inbox/${inboxTabPath(thread.tab === "later" ? "progress" : thread.tab)}/${encodeURIComponent(thread.id)}${location.search}`,
  [location.search]);
  const openThread = useCallback((thread: InboxThread) => {
    setHint(false);
    navigate(threadHref(thread));
  }, [navigate, threadHref]);
  const backToList = useCallback(() => {
    if (current) {
      const at = list.findIndex((thread) => thread.id === current.id);
      if (at >= 0) setSelected(at);
    }
    navigate(base);
  }, [base, current, list, navigate]);
  const changeTab = useCallback((next: typeof tab) => {
    setSelected(0);
    navigate(`/inbox/${inboxTabPath(next)}${location.search}`);
  }, [location.search, navigate]);

  /** After an action inside a thread, land on the next thread (Agentbox advance.ts). */
  const advanceFrom = useCallback((thread: InboxThread) => {
    if (threadId !== thread.id) return;
    const rest = currentList.filter((entry) => entry.id !== thread.id);
    const next = rest[Math.min(Math.max(index, 0), rest.length - 1)];
    if (next) openThread(next);
    else navigate(base);
  }, [base, currentList, index, navigate, openThread, threadId]);

  const closeThread = useCallback((thread: InboxThread, mode: Exclude<AttentionCloseMode, "withdraw">, until?: string) => {
    const item = thread.item;
    if (!item || !item.closeModes.includes(mode)) {
      toasts?.pushToast({ title: thread.tab === "progress" ? "Running tasks finish on their own" : "This one can't be put away here", body: thread.openLabel ? `${thread.openLabel} to change it.` : undefined, tone: "info" });
      return;
    }
    setGone((currentGone) => new Set(currentGone).add(item.id));
    undoStack.current.push(item);
    closeActions.close({ item, mode, until });
    advanceFrom(thread);
  }, [advanceFrom, closeActions, toasts]);
  const undo = useCallback(() => {
    const item = undoStack.current.pop();
    if (!item) {
      toasts?.pushToast({ title: "Nothing to undo", tone: "info" });
      return;
    }
    void closeActions.restore(item);
  }, [closeActions, toasts]);
  const openSource = useCallback((thread: InboxThread) => {
    const href = thread.openHref;
    if (!href) return;
    if (/^https?:\/\//.test(href)) window.open(href, "_blank", "noopener,noreferrer");
    else navigate(href);
  }, [navigate]);
  const nav = useCallback((direction: 1 | -1) => {
    const next = currentList[index + direction];
    if (next) openThread(next);
  }, [currentList, index, openThread]);

  const stateRef = useRef({ list, selected, current, laterFor, ticked });
  stateRef.current = { list, selected, current, laterFor, ticked };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (channelsFirst && (event.key === "Tab" || (event.target instanceof Element && event.target.closest("[data-inbox-requests]")))) return;
      if (hasBlockingShortcutDialog() || isKeyboardShortcutTextInputTarget(event.target)) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a" && !stateRef.current.current) {
        event.preventDefault();
        const rows = stateRef.current.list;
        setTicked((currentTicks) => currentTicks.size ? new Set() : new Set(rows.map((row) => row.id)));
        return;
      }
      if (event.metaKey || event.ctrlKey) return;
      const { list: rows, selected: at, current: open, laterFor: picking, ticked: tickedIds } = stateRef.current;
      if (picking) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if ((key === "Enter" || key === " ") && event.target instanceof HTMLElement && event.target.matches("button:focus-visible, a:focus-visible")) return;
      const target = open ?? rows[at] ?? null;
      // Ticked rows (⌘A) are acted on together, like the prototype.
      const targets = !open && tickedIds.size > 0 ? rows.filter((row) => tickedIds.has(row.id)) : target ? [target] : [];
      const take = () => event.preventDefault();
      if (key === "Escape") {
        if (open) { take(); backToList(); } else if (tickedIds.size > 0) { take(); setTicked(new Set()); }
        return;
      }
      if (key === "z") { take(); undo(); return; }
      if ((key === "e" || key === "x") && targets.length) { take(); targets.forEach((entry) => closeThread(entry, "archive")); setTicked(new Set()); return; }
      if (key === "l" && targets.length) {
        take();
        const snoozable = targets.filter((entry) => entry.item?.closeModes.includes("snooze"));
        if (snoozable.length) setLaterFor(snoozable); else closeThread(targets[0]!, "snooze");
        return;
      }
      if (key === "o" && target?.openHref) { take(); openSource(target); return; }
      if (key === "n") { take(); openNewIssue(); return; }
      if (open) {
        if (key === "j") { take(); nav(1); return; }
        if (key === "k") { take(); nav(-1); return; }
        if (key === "r") { take(); setReplySignal((value) => value + 1); return; }
        return;
      }
      if (key === "j" || key === "ArrowDown") { take(); setSelected((value) => Math.min(rows.length - 1, value + 1)); return; }
      if (key === "k" || key === "ArrowUp") { take(); setSelected((value) => Math.max(0, value - 1)); return; }
      if (key === "Enter" && rows[at]) { take(); openThread(rows[at]!); return; }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [backToList, closeThread, nav, openNewIssue, openSource, openThread, undo, channelsFirst]);

  if (!companyId) return <p className="text-sm text-muted-foreground">Choose a company to see its inbox.</p>;

  const laterPicker = laterFor ? (
    <InboxLaterPicker
      onClose={() => setLaterFor(null)}
      onPick={(until) => {
        const targets = laterFor;
        setLaterFor(null);
        setTicked(new Set());
        targets.forEach((thread) => closeThread(thread, "snooze", until));
      }}
    />
  ) : null;

  if (threadId) {
    if (!current) {
      const loading = mine.isLoading || archived.isLoading || mineTasks.isLoading;
      return (
        <div className="mx-auto flex w-full max-w-[860px] flex-col gap-4 px-4 pt-16 sm:px-7">
          <span className="text-[28px] font-semibold tracking-[-0.7px] text-foreground">{loading ? "Opening…" : "This thread is closed"}</span>
          {!loading ? <span className="text-sm text-muted-foreground">It was answered, put away, or isn't yours. <button type="button" className="underline underline-offset-4" onClick={backToList}>Back to the Inbox</button></span> : null}
        </div>
      );
    }
    const item = current.item;
    const external = item?.detail?.kind === "external";
    const canClose = !!item && current.tab !== "closed";
    const agentName = item?.requester?.name ?? item?.originAgentName ?? current.who;
    return (
      <>
        <InboxThreadView
          thread={current}
          pos={index + 1}
          total={currentList.length}
          onBack={backToList}
          onNav={nav}
          onDone={canClose ? () => closeThread(current, "archive") : undefined}
          onLater={canClose && item.closeModes.includes("snooze") ? () => setLaterFor([current]) : undefined}
          onHide={canClose && current.tab !== "hidden" ? () => closeThread(current, "archive") : undefined}
          onOpenSource={current.openHref ? () => openSource(current) : undefined}
          actions={item && !external && current.tab === "needs" ? (
            <InboxAttentionActions
              key={item.id}
              item={item}
              companyId={companyId}
              agentMap={agentMap}
              userLabelMap={userLabelMap}
              currentUserId={userId}
              onOpen={(href) => navigate(href)}
              onResolved={() => advanceFrom(current)}
            />
          ) : undefined}
          dock={(
            <div className="flex flex-col gap-3">
              {current.issueId && !external ? <InboxTaskReply issueId={current.issueId} to={agentName} focusSignal={replySignal} /> : null}
              {current.openHref && current.openLabel ? <InboxOpenSourceButton label={current.openLabel} onOpen={() => openSource(current)} /> : null}
            </div>
          )}
        >
          {external && item ? (
            <InboxExternalThread item={item} companyId={companyId} focusSignal={replySignal} onResolved={() => advanceFrom(current)} />
          ) : (
            <>
              {current.issueId ? <InboxTaskMessages issueId={current.issueId} agentMap={agentMap} userLabelMap={userLabelMap} currentUserId={userId} /> : null}
              {item ? (
                <InboxMessageCard who={current.who} at={item.activityAt}>
                  <p>{current.preview ?? item.whyNow}</p>
                </InboxMessageCard>
              ) : current.receipt ? (
                <InboxMessageCard who={current.who} at={current.receipt.createdAt} me={current.who === "You"}>
                  <p>{current.preview}</p>
                </InboxMessageCard>
              ) : null}
            </>
          )}
        </InboxThreadView>
        {laterPicker}
      </>
    );
  }

  const loading = (mine.isLoading && !mine.data) || (tab !== "needs" && archived.isLoading);
  return (
    <div className="mx-auto flex w-full max-w-(--inbox-max-w,100%) flex-col px-4 pb-10 pt-7 sm:px-7">
      <InboxThreadList
        tab={tab}
        threads={loading ? [] : list}
        later={later}
        counts={counts}
        channelsFirst={channelsFirst}
        summary={showPending ? (
          <p aria-label="Inbox summary" className="flex flex-wrap gap-x-2 text-(length:--channels-first-type-meta) tabular-nums text-muted-foreground">
            {mine.data ? <span className="text-(--channels-first-needs-you)">{needsYouCount} {needsYouCount === 1 ? "needs" : "need"} you</span> : null}
            {queue.accountReady && [queue.attention, queue.board, queue.tools].every((source) => source.data !== undefined) ? (
              <span>{mine.data ? "· " : ""}{otherPendingApprovalCount} other pending {otherPendingApprovalCount === 1 ? "approval" : "approvals"}</span>
            ) : null}
          </p>
        ) : undefined}
        beforeThreads={showPending ? <>
          {mine.isError && !mine.data ? <QueryErrorState error={mine.error} action="load items that need you" onRetry={() => void mine.refetch()} retrying={mine.isFetching} /> : null}
          <InboxPendingRequests companyId={companyId} agentMap={agentMap} queue={queue} groups={requestGroups} personalThreads={personalThreads} />
        </> : undefined}
        hideEmpty={showPending && (requestGroups.length > 0 || mine.isError)}
        selected={selected}
        ticked={ticked}
        showHint={hint && !loading && !channelsFirst}
        laterOpen={laterOpen}
        onToggleLater={() => setLaterOpen((value) => !value)}
        onTab={changeTab}
        onSelect={setSelected}
        threadHref={threadHref}
        onOpen={() => setHint(false)}
        headRight={(
          <>
            <button
              type="button"
              onClick={() => openNewIssue()}
              className="inline-flex h-8 items-center gap-2 rounded-lg border border-(--rf-hairline-strong) px-3 text-[13px] text-foreground hover:bg-(--rf-raised)"
            >
              <PenLine className="size-3.5" />New thread<Kbd reveal keys="N" className="ml-1" />
            </button>
            <InboxFilterButton filter={filter} onChange={setFilter} shown={list.length} total={otherThreads.length} />
          </>
        )}
        zero={loading ? <span className="text-sm text-muted-foreground">Loading…</span> : channelsFirst ? undefined : (
          <div className="flex flex-col gap-3">
            <button
              type="button"
              onClick={() => openNewIssue()}
              className="flex h-12 items-center border-b border-(--rf-hairline-strong) text-left text-[15px] text-(--rf-ink-3) hover:text-muted-foreground"
            >
              Give an agent something to do…
              <Kbd reveal keys="N" className="ml-auto" />
            </button>
            <span className="text-[13px] text-muted-foreground">
              Agents' questions, approvals, failed runs, and your Gmail, Calendar, Linear and Texts land here.
            </span>
          </div>
        )}
        footer={tab === "needs" && counts.closed > 0 ? (
          <InboxThreadFooter>
            {counts.closed} more {counts.closed === 1 ? "was" : "were"} answered this week. They're in Closed.
          </InboxThreadFooter>
        ) : null}
      />
      {laterPicker}
    </div>
  );
}
