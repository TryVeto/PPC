import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Pencil, Sparkles, Trash2 } from "lucide-react";
import type { IssueAutoLabelStatus, IssueLabel } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToastActions } from "@/context/ToastContext";
import { Link } from "@/lib/router";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

// token-extraction: allowlisted — label colors are stored as hex in the label payload; a var() string would break it.
export const LABEL_COLORS = ["#6366f1", "#0ea5e9", "#10b981", "#84cc16", "#f59e0b", "#f97316", "#ef4444", "#ec4899", "#a855f7", "#64748b"];

const UNAVAILABLE_COPY: Record<string, string> = {
  not_configured: "Jev isn’t connected yet.",
  disabled: "Jev is turned off.",
  background_disabled: "Jev isn’t allowed to run in the background.",
  connection_unavailable: "Jev’s connection isn’t working right now.",
  incompatible_connection: "The connected model isn’t Jev.",
  access_denied: "Jev can’t read tasks in this company.",
  responsible_user_missing: "Jev’s connection has no owner.",
  budget_blocked: "Jev is paused by a budget limit.",
};

export interface LabelDraft {
  name: string;
  color: string;
  description: string;
  parentId: string | null;
}

const EMPTY_DRAFT: LabelDraft = { name: "", color: LABEL_COLORS[0]!, description: "", parentId: null };

/** Groups first, each followed by the labels inside it; ungrouped labels are their own rows. */
export function orderLabelTree(labels: IssueLabel[]) {
  const children = new Map<string, IssueLabel[]>();
  for (const label of labels) {
    if (label.parentId) children.set(label.parentId, [...(children.get(label.parentId) ?? []), label]);
  }
  const ids = new Set(labels.map((label) => label.id));
  const roots = labels.filter((label) => !label.parentId || !ids.has(label.parentId));
  const byName = (a: IssueLabel, b: IssueLabel) => a.name.localeCompare(b.name);
  return roots.sort(byName).flatMap((root) => [
    { label: root, depth: 0, isGroup: (children.get(root.id)?.length ?? 0) > 0 },
    ...(children.get(root.id) ?? []).sort(byName).map((label) => ({ label, depth: 1, isGroup: false })),
  ]);
}

function LabelForm({
  draft,
  groups,
  saving,
  submitLabel,
  onChange,
  onSubmit,
  onCancel,
}: {
  draft: LabelDraft;
  groups: IssueLabel[];
  saving: boolean;
  submitLabel: string;
  onChange: (draft: LabelDraft) => void;
  onSubmit: () => void;
  onCancel?: () => void;
}) {
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (draft.name.trim()) onSubmit();
      }}
    >
      <div className="flex flex-wrap items-center gap-3">
        <input
          value={draft.name}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
          placeholder="Label name"
          aria-label="Label name"
          maxLength={48}
          className="h-8 min-w-[180px] flex-1 rounded-md border border-border bg-transparent px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
        />
        <select
          value={draft.parentId ?? ""}
          onChange={(event) => onChange({ ...draft, parentId: event.target.value || null })}
          aria-label="Group"
          className="h-8 rounded-md border border-border bg-transparent px-2 text-sm"
        >
          <option value="">No group</option>
          {groups.map((group) => (
            <option key={group.id} value={group.id}>
              In {group.name}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Color">
        {LABEL_COLORS.map((color) => (
          <button
            key={color}
            type="button"
            role="radio"
            aria-checked={draft.color === color}
            aria-label={color}
            onClick={() => onChange({ ...draft, color })}
            className={`h-5 w-5 rounded-full border-2 ${draft.color === color ? "border-foreground" : "border-transparent"}`}
            style={{ backgroundColor: color }}
          />
        ))}
      </div>
      <textarea
        value={draft.description}
        onChange={(event) => onChange({ ...draft, description: event.target.value })}
        rows={2}
        maxLength={500}
        aria-label="Description"
        placeholder="What it means, in a sentence. Jev reads this to decide when the label fits."
        className="w-full resize-y rounded-md border border-border bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
      />
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={saving || !draft.name.trim()}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          {submitLabel}
        </Button>
        {onCancel ? (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

export interface CompanyLabelsViewProps {
  labels: IssueLabel[];
  autoStatus: IssueAutoLabelStatus | null;
  saving?: boolean;
  backfilling?: boolean;
  onCreate: (draft: LabelDraft) => void;
  onUpdate: (id: string, patch: Partial<LabelDraft> & { autoApply?: boolean }) => void;
  onDelete: (label: IssueLabel) => void;
  onBackfill: () => void;
}

/** The page body, kept free of data fetching so Storybook can render it. */
export function CompanyLabelsView({
  labels,
  autoStatus,
  saving = false,
  backfilling = false,
  onCreate,
  onUpdate,
  onDelete,
  onBackfill,
}: CompanyLabelsViewProps) {
  const [newDraft, setNewDraft] = useState<LabelDraft>(EMPTY_DRAFT);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<LabelDraft>(EMPTY_DRAFT);
  const rows = useMemo(() => orderLabelTree(labels), [labels]);
  // A group can hold labels but can't sit inside another group.
  const groupOptions = (excludeId?: string) =>
    labels.filter((label) => !label.parentId && label.id !== excludeId).sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-lg font-semibold">Labels</h1>
        <p className="text-sm text-muted-foreground">
          Jev reads each new task and adds the labels that fit. You can still add or remove labels on any task by hand.
        </p>
      </div>

      <section className="flex items-center gap-4 rounded-xl border border-border px-5 py-4">
        <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="flex flex-1 flex-col gap-0.5">
          {autoStatus === null ? (
            <span className="text-[15px] text-muted-foreground">Checking Jev…</span>
          ) : autoStatus.available ? (
            <>
              <span className="text-[15px]">Jev is labeling new tasks</span>
              <span className="text-[13px] text-muted-foreground">
                {autoStatus.labeledCount === 0
                  ? "No tasks labeled yet."
                  : `${autoStatus.labeledCount.toLocaleString()} task${autoStatus.labeledCount === 1 ? "" : "s"} labeled so far.`}
              </span>
            </>
          ) : (
            <>
              <span className="text-[15px]">{UNAVAILABLE_COPY[autoStatus.reason ?? ""] ?? "Jev isn’t available."}</span>
              <span className="text-[13px] text-muted-foreground">
                Turn on decisions in{" "}
                <Link to="/company/settings/connections" className="underline underline-offset-2">
                  Connections
                </Link>{" "}
                and Jev starts labeling new tasks.
              </span>
            </>
          )}
        </span>
        <Button variant="outline" size="sm" disabled={!autoStatus?.available || backfilling} onClick={onBackfill}>
          {backfilling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          Label recent tasks
        </Button>
      </section>

      <section className="flex flex-col rounded-xl border border-border">
        <div className="flex items-center gap-3 px-5 pt-5">
          <h2 className="flex-1 text-[15px] font-medium">Label hierarchy</h2>
          <span className="text-[13px] text-muted-foreground">Jev</span>
        </div>
        {rows.length === 0 ? (
          <p className="px-5 pb-5 pt-3 text-[13px] text-muted-foreground">No labels yet. Add one below.</p>
        ) : (
          <ul className="flex flex-col pb-2 pt-3">
            {rows.map(({ label, depth, isGroup }) =>
              editingId === label.id ? (
                <li key={label.id} className="border-t border-border px-5 py-4">
                  <LabelForm
                    draft={editDraft}
                    groups={isGroup ? [] : groupOptions(label.id)}
                    saving={saving}
                    submitLabel="Save"
                    onChange={setEditDraft}
                    onCancel={() => setEditingId(null)}
                    onSubmit={() => {
                      onUpdate(label.id, {
                        name: editDraft.name.trim(),
                        color: editDraft.color,
                        description: editDraft.description.trim() || null,
                        parentId: editDraft.parentId,
                      } as Partial<LabelDraft>);
                      setEditingId(null);
                    }}
                  />
                </li>
              ) : (
                <li
                  key={label.id}
                  className="group flex items-center gap-3 border-t border-border px-5 py-2.5"
                  style={{ paddingLeft: depth ? 44 : undefined }}
                >
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: label.color }} aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={`truncate text-sm ${isGroup ? "font-medium" : ""}`}>{label.name}</span>
                    {label.description ? (
                      <span className="truncate text-[13px] text-muted-foreground">{label.description}</span>
                    ) : null}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Edit ${label.name}`}
                    onClick={() => {
                      setEditingId(label.id);
                      setEditDraft({
                        name: label.name,
                        color: label.color,
                        description: label.description ?? "",
                        parentId: label.parentId ?? null,
                      });
                    }}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon-sm" aria-label={`Delete ${label.name}`} onClick={() => onDelete(label)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                  <ToggleSwitch
                    checked={label.autoApply !== false}
                    disabled={saving}
                    onCheckedChange={(autoApply) => onUpdate(label.id, { autoApply })}
                    aria-label={`Let Jev apply ${label.name}`}
                  />
                </li>
              ),
            )}
          </ul>
        )}
        <div className="border-t border-border px-5 py-3 text-xs text-muted-foreground">
          Jev applies only the labels switched on here. Turning off a group turns off every label in it.
        </div>
      </section>

      <section className="flex flex-col gap-4 rounded-xl border border-border px-5 py-5">
        <h2 className="text-[15px] font-medium">New label</h2>
        <LabelForm
          draft={newDraft}
          groups={groupOptions()}
          saving={saving}
          submitLabel="Add label"
          onChange={setNewDraft}
          onSubmit={() => {
            onCreate(newDraft);
            setNewDraft({ ...EMPTY_DRAFT, parentId: newDraft.parentId });
          }}
        />
      </section>
    </div>
  );
}

export function CompanyLabels() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const labelsKey = queryKeys.issues.labels(selectedCompanyId ?? "");
  const statusKey = ["issues", selectedCompanyId, "labels", "auto-status"] as const;

  useEffect(() => {
    setBreadcrumbs([{ label: "Settings", href: "/company/settings" }, { label: "Labels" }]);
  }, [setBreadcrumbs]);

  const labelsQuery = useQuery({
    queryKey: labelsKey,
    queryFn: () => issuesApi.listLabels(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const statusQuery = useQuery({
    queryKey: statusKey,
    queryFn: () => issuesApi.autoLabelStatus(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const onError = (title: string) => (error: unknown) =>
    pushToast({ title, body: error instanceof Error ? error.message : String(error), tone: "error" });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["issues", selectedCompanyId, "labels"] });

  const create = useMutation({
    mutationFn: (draft: LabelDraft) =>
      issuesApi.createLabel(selectedCompanyId!, {
        name: draft.name.trim(),
        color: draft.color,
        description: draft.description.trim() || null,
        parentId: draft.parentId,
      }),
    onSuccess: refresh,
    onError: onError("Couldn’t add the label"),
  });
  const update = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<LabelDraft> & { autoApply?: boolean } }) =>
      issuesApi.updateLabel(id, patch),
    onSuccess: refresh,
    onError: onError("Couldn’t save the label"),
  });
  const remove = useMutation({
    mutationFn: (label: IssueLabel) => issuesApi.deleteLabel(label.id),
    onSuccess: refresh,
    onError: onError("Couldn’t delete the label"),
  });
  const backfill = useMutation({
    mutationFn: () => issuesApi.autoLabelBackfill(selectedCompanyId!),
    onSuccess: (result) => {
      pushToast({
        title: result.queued === 0 ? "Nothing to label" : `Jev is labeling ${result.queued} task${result.queued === 1 ? "" : "s"}`,
        body: result.queued === 0 ? "Jev has already looked at your recent tasks." : "Labels show up on each task as Jev finishes it.",
        tone: "success",
      });
      setTimeout(refresh, 15_000);
    },
    onError: onError("Couldn’t start labeling"),
  });

  if (labelsQuery.isLoading || !labelsQuery.data) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        {labelsQuery.error ? "Couldn’t load labels." : <><Loader2 className="h-4 w-4 animate-spin" /> Loading…</>}
      </div>
    );
  }

  return (
    <CompanyLabelsView
      labels={labelsQuery.data}
      autoStatus={statusQuery.data ?? null}
      saving={create.isPending || update.isPending || remove.isPending}
      backfilling={backfill.isPending}
      onCreate={(draft) => create.mutate(draft)}
      onUpdate={(id, patch) => update.mutate({ id, patch })}
      onDelete={(label) => {
        if (window.confirm(`Delete “${label.name}”? It comes off every task that has it.`)) remove.mutate(label);
      }}
      onBackfill={() => backfill.mutate()}
    />
  );
}
