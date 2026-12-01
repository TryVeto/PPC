import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  currentAgentModel, defaultJobTypeEffort, DEFAULT_JOB_TYPE_CONFIDENCE_BAR, jobTypeEfforts, MAX_JOB_TYPES,
  updateJobTypeModelsSchema,
  type JobTypeFallback, type JobTypeModel, type JobTypeModelsView, type UpdateJobTypeModels,
} from "@paperclipai/shared";
import { jobTypeModelsApi } from "@/api/default-models";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { Textarea } from "@/components/ui/textarea";
import { Link } from "@/lib/router";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const emptyJob: JobTypeModel = { name: "", useWhen: "", connectionId: "", grantId: "", model: "" };
const exampleName = "Designing frontends";
const exampleUseWhen = "Building or restyling UI pages and components";
const modelLabel = (id: string) => currentAgentModel(id)?.label ?? id;
const connectionKey = (value: { connectionId: string; grantId: string }) => `${value.connectionId}:${value.grantId}`;
const selectClassName = "h-8 min-w-0 rounded-md border border-border bg-background px-2 text-sm";

interface Draft {
  enabled: boolean;
  confidenceBar: string;
  fallback: JobTypeFallback | null;
  holdFallback: JobTypeFallback | null;
  rows: { key: string; job: JobTypeModel }[];
}

function ModelFields({ target, connections, defaultLabel, onChange }: {
  target: JobTypeFallback | null;
  connections: JobTypeModelsView["connections"];
  defaultLabel?: string;
  onChange: (target: JobTypeFallback | null) => void;
}) {
  const connection = target && connections.find((choice) => connectionKey(choice) === connectionKey(target));
  const model = target?.model ?? "";
  const efforts = jobTypeEfforts(model);
  return (
    <>
      <label className="grid min-w-0 flex-1 gap-1 text-xs">
        Connection
        <select className={`${selectClassName} ${ANALYTICS_MASK_CLASS}`} value={connection ? connectionKey(connection) : ""}
          onChange={(event) => {
            const choice = connections.find((item) => connectionKey(item) === event.target.value);
            if (!choice) {
              onChange(null);
              return;
            }
            const keepModel = choice.models.includes(model);
            onChange({
              connectionId: choice.connectionId, grantId: choice.grantId,
              model: keepModel ? model : choice.models[0] ?? "",
              effort: keepModel ? target?.effort : undefined,
            });
          }}>
          {target?.connectionId && !connection
            ? <option value="" disabled>Connection unavailable</option>
            : <option value="" disabled={!defaultLabel}>{defaultLabel ?? "Choose a connection"}</option>}
          {connections.map((choice) => (
            <option key={connectionKey(choice)} value={connectionKey(choice)} disabled={choice.status !== "connected"}>
              {choice.name}{choice.status === "connected" ? "" : " (needs attention)"}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 text-xs">
        Model
        <select className={selectClassName} value={model} disabled={!connection}
          onChange={(event) => target && onChange({ ...target, model: event.target.value, effort: undefined })}>
          {!connection?.models.includes(model) && <option value={model} disabled>{modelLabel(model) || "Default model"}</option>}
          {connection?.models.map((id) => <option key={id} value={id}>{modelLabel(id)}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-xs">
        Effort
        <select className={selectClassName} value={target?.effort ?? ""} disabled={!efforts.length}
          onChange={(event) => target && onChange({ ...target, effort: event.target.value || undefined })}>
          <option value="">Default</option>
          {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
      </label>
    </>
  );
}

const fallbackLabels = { fallback: "If unsure, use", holdFallback: "If no safe progress, use" } as const;

export function JobTypeModelsSettingsView({ view, saving, error, onSave }: {
  view: JobTypeModelsView;
  saving: boolean;
  error?: string | null;
  onSave: (value: UpdateJobTypeModels) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const current = draft ?? {
    enabled: view.enabled,
    confidenceBar: String(view.confidenceBar ?? DEFAULT_JOB_TYPE_CONFIDENCE_BAR),
    fallback: view.fallback ?? null,
    holdFallback: view.holdFallback ?? null,
    rows: view.jobTypes.map((job, index) => ({ key: String(index), job })),
  };
  const updateJob = (key: string, patch: Partial<JobTypeModel>) => setDraft({
    ...current,
    rows: current.rows.map((row) => row.key === key ? { ...row, job: { ...row.job, ...patch } } : row),
  });
  const validated = updateJobTypeModelsSchema.safeParse({
    enabled: current.enabled, jobTypes: current.rows.map((row) => row.job),
    confidenceBar: current.confidenceBar === "" ? undefined : Number(current.confidenceBar),
    fallback: current.fallback, holdFallback: current.holdFallback,
  });

  const settingsError = validated.error?.issues.find((issue) =>
    issue.path[0] === "confidenceBar" || issue.path.length === 1 && issue.path[0] === "jobTypes");

  return (
    <section aria-labelledby="auto-model-selection-heading" className="space-y-3">
      <div className="space-y-1">
        <h2 id="auto-model-selection-heading" className="text-sm font-medium">Auto model selection</h2>
        <p className="text-xs text-muted-foreground">
          The decision model matches tasks to job types. A confident “none” answer keeps the agent’s usual model.
        </p>
      </div>
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="auto-model-selection-enabled" className="text-sm">Route tasks by job type</label>
        <ToggleSwitch id="auto-model-selection-enabled" checked={current.enabled}
          disabled={!view.canManage || saving || (!view.availability.available && !current.enabled)}
          onCheckedChange={(enabled) => setDraft({ ...current, enabled })} />
      </div>
      {!view.availability.available && (
        <p className="text-xs text-muted-foreground">
          {view.availability.reason === "background_disabled"
            ? "Background decisions are disabled. "
            : "The company has no usable decision model. "}
          <Link to="/company/settings/connections#decision-model-heading" className="underline">Decision model settings</Link>
        </p>
      )}
      <div className="space-y-3">
        <label className="grid w-fit gap-1 text-xs">
          Confidence bar
          <Input type="number" min={0} max={1} step="any" className="w-24 font-mono"
            value={current.confidenceBar} placeholder={String(DEFAULT_JOB_TYPE_CONFIDENCE_BAR)}
            readOnly={!view.canManage} disabled={saving}
            onChange={(event) => setDraft({ ...current, confidenceBar: event.target.value })} />
        </label>
        {(Object.keys(fallbackLabels) as (keyof typeof fallbackLabels)[]).map((key) => {
          const target = current[key];
          const light = view.lightDefault;
          const effort = defaultJobTypeEffort(light.model, key === "holdFallback");
          const defaultModel = `${modelLabel(light.model)}${effort ? ` · ${effort} effort` : ""}`;
          return (
            <fieldset key={key} disabled={saving} className="space-y-1">
              <legend className="text-sm font-medium">{fallbackLabels[key]}</legend>
              {view.canManage ? (
                <div className="flex flex-wrap items-end gap-2">
                  <ModelFields target={target} connections={view.connections} defaultLabel="Light jobs default"
                    onChange={(value) => setDraft({ ...current, [key]: value })} />
                  {target && <Button variant="ghost" size="sm" onClick={() => setDraft({ ...current, [key]: null })}>Use default</Button>}
                </div>
              ) : target && (
                <p className="text-xs">{modelLabel(target.model)}{target.effort ? ` · ${target.effort} effort` : ""}</p>
              )}
              {(!target || view.canManage) && (
                <p className="text-xs text-muted-foreground">
                  Default · {defaultModel}{light.connectionName ? ` · ${light.connectionName}` : ""}
                  {!light.hasConnection && " · Uses the agent’s configured model until Light jobs has a connection"}
                </p>
              )}
            </fieldset>
          );
        })}
      </div>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
        {current.rows.length === 0 && (
          <li className="space-y-1 px-3 py-3 text-sm text-muted-foreground">
            <p className="font-medium">{exampleName}</p>
            <p>{exampleUseWhen}</p>
          </li>
        )}
        {current.rows.map(({ key, job }, index) => {
          if (!view.canManage) return (
            <li key={key} className={`space-y-1 px-3 py-3 ${ANALYTICS_MASK_CLASS}`}>
              <h3 className="text-sm font-medium">{job.name}</h3>
              <p className="whitespace-pre-wrap text-xs text-muted-foreground">{job.useWhen}</p>
              <p className="text-xs">{modelLabel(job.model)}{job.effort ? ` · ${job.effort} effort` : ""}</p>
            </li>
          );
          return (
            <li key={key} className="space-y-2 px-3 py-3">
              <fieldset disabled={saving} className="space-y-2">
                <legend className="sr-only">Job type {index + 1}</legend>
                <label className="block space-y-1 text-xs">
                  <span>Name</span>
                  <Input className={ANALYTICS_MASK_CLASS} value={job.name} placeholder={exampleName} maxLength={100}
                    onChange={(event) => updateJob(key, { name: event.target.value })} />
                </label>
                <label className="block space-y-1 text-xs">
                  <span>Use when</span>
                  <Textarea className={ANALYTICS_MASK_CLASS} value={job.useWhen} placeholder={exampleUseWhen} maxLength={1800}
                    rows={2} onChange={(event) => updateJob(key, { useWhen: event.target.value })} />
                </label>
                <div className="flex flex-wrap items-end gap-2">
                  <ModelFields target={job} connections={view.connections}
                    onChange={(target) => { if (target) updateJob(key, target); }} />
                  <Button variant="ghost" size="sm" aria-label={`Remove job type ${index + 1}`}
                    onClick={() => setDraft({ ...current, rows: current.rows.filter((row) => row.key !== key) })}>Remove</Button>
                </div>
              </fieldset>
            </li>
          );
        })}
      </ul>
      {(error || settingsError) && <p role="alert" className="text-sm text-destructive">{error ?? settingsError?.message}</p>}
      {view.canManage && (
        <div className="flex items-center justify-between gap-2">
          <Button variant="outline" size="sm" disabled={saving || current.rows.length >= MAX_JOB_TYPES}
            onClick={() => setDraft({ ...current, rows: [...current.rows, { key: crypto.randomUUID(), job: emptyJob }] })}>Add job type</Button>
          <Button size="sm" disabled={saving || !draft || !validated.success}
            onClick={() => { if (validated.success) onSave(validated.data); }}>{saving ? "Saving…" : "Save"}</Button>
        </div>
      )}
    </section>
  );
}

export function JobTypeModelsSettings({ companyId }: { companyId: string }) {
  const client = useQueryClient();
  const queryKey = ["job-type-models", companyId];
  const query = useQuery({ queryKey, queryFn: () => jobTypeModelsApi.get(companyId) });
  const view = useQueryView(query);
  const [saveVersion, setSaveVersion] = useState(0);
  const save = useMutation({
    mutationFn: (value: UpdateJobTypeModels) => jobTypeModelsApi.update(companyId, value),
    onSuccess: (value) => {
      client.setQueryData<JobTypeModelsView>(queryKey, (previous) => previous && {
        ...previous,
        ...value,
        confidenceBar: value.confidenceBar,
      });
      setSaveVersion((version) => version + 1);
    },
  });
  if (query.isPending) return <p role="status" className="text-sm text-muted-foreground">Loading Auto model selection…</p>;
  if (view.kind === "error" || !query.data) {
    return <QueryErrorState size="inline" error={query.error} action="load Auto model selection" onRetry={view.retry} retrying={view.isFetching} />;
  }
  return <JobTypeModelsSettingsView key={saveVersion} view={query.data} saving={save.isPending}
    error={save.error ? describeError(save.error).body : null} onSave={(value) => save.mutate(value)} />;
}
