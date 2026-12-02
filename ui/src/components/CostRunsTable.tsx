import { useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { costEventStatusSchema, type CostByAgent, type CostByProviderModel, type CostEventStatus, type ListCostEvents } from "@paperclipai/shared";
import { costsApi } from "../api/costs";
import { queryKeys } from "../lib/queryKeys";
import { Link } from "../lib/router";
import { formatDateTime, formatNumber, providerDisplayName } from "../lib/utils";
import { CostAmount } from "./CostAmount";
import { Button } from "./ui/button";
import { NativeSelect } from "./ui/select";

const statusLabels: Record<CostEventStatus, string> = {
  reported: "Reported",
  estimated: "Estimated",
  unpriced: "Unpriced",
  pending: "Pending",
};
const linkClassName = "hover:underline";

function RunFilter({ label, value, options, onChange }: {
  label: string;
  value?: string;
  options: ReadonlyMap<string, string>;
  onChange: (value: string | undefined) => void;
}) {
  return (
    <NativeSelect
      aria-label={label}
      className="w-auto max-w-48"
      value={value === undefined ? "" : `value:${value}`}
      onChange={(event) => onChange(event.target.value ? event.target.value.slice("value:".length) : undefined)}
    >
      <option value="">{label}</option>
      {value !== undefined && !options.has(value) && <option value={`value:${value}`}>{value || "Unknown"}</option>}
      {[...options].map(([id, name]) => <option key={id} value={`value:${id}`}>{name}</option>)}
    </NativeSelect>
  );
}

const statusOptions = new Map(Object.entries(statusLabels));

export function CostRunsTable({ companyId, from, to, reportFrom, reportTo, agents, models }: {
  companyId: string;
  from: string;
  to: string;
  reportFrom?: string;
  reportTo?: string;
  agents?: CostByAgent[];
  models?: CostByProviderModel[];
}) {
  const [filters, setFilters] = useState<Partial<ListCostEvents>>({});
  const mostExpensive = filters.sort === "cost";
  const runs = useInfiniteQuery({
    queryKey: [...queryKeys.costs(companyId, reportFrom, reportTo), "events", filters],
    initialPageParam: { offset: 0, from, to },
    queryFn: async ({ pageParam }) => {
      const { offset } = pageParam;
      // A refresh can reuse the saved first page parameter. Start it with the current range.
      const bounds = offset === 0 ? { from, to } : { from: pageParam.from, to: pageParam.to };
      return { ...await costsApi.events(companyId, bounds.from, bounds.to, { ...filters, offset }), bounds };
    },
    getNextPageParam: (page) => page.nextOffset === null ? undefined : { ...page.bounds, offset: page.nextOffset },
  });
  const agentOptions = useMemo(() => {
    const entries = new Map<string, string>();
    for (const agent of agents ?? []) {
      if (agent.agentId) entries.set(agent.agentId, agent.agentName ?? agent.agentId);
    }
    return entries;
  }, [agents]);
  const { providerOptions, modelOptions } = useMemo(() => {
    const providerOptions = new Map<string, string>();
    const modelOptions = new Map<string, string>();
    for (const row of models ?? []) {
      providerOptions.set(row.provider, providerDisplayName(row.provider) || "Unknown");
      if (filters.provider === undefined || row.provider === filters.provider) {
        modelOptions.set(row.model, row.model || "Unknown");
      }
    }
    return { providerOptions, modelOptions };
  }, [models, filters.provider]);
  const rows = useMemo(() => runs.data?.pages.flatMap((page) => page.rows) ?? [], [runs.data]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <RunFilter label="All agents" value={filters.agentId} options={agentOptions}
          onChange={(agentId) => setFilters((current) => ({ ...current, agentId }))} />
        <RunFilter label="All providers" value={filters.provider} options={providerOptions}
          onChange={(provider) => setFilters((current) => ({ ...current, provider, model: undefined }))} />
        <RunFilter label="All models" value={filters.model} options={modelOptions}
          onChange={(model) => setFilters((current) => ({ ...current, model }))} />
        <RunFilter label="All statuses" value={filters.status} options={statusOptions}
          onChange={(status) => setFilters((current) => ({ ...current, status: costEventStatusSchema.safeParse(status).data }))} />
        <Button size="sm" variant={mostExpensive ? "secondary" : "outline"} aria-pressed={mostExpensive}
          onClick={() => setFilters((current) => ({ ...current, sort: mostExpensive ? undefined : "cost" }))}>
          Most expensive
        </Button>
      </div>
      {runs.isPending && <p role="status" className="text-sm text-muted-foreground">Loading run costs…</p>}
      {runs.isError && <p role="alert" className="text-sm text-destructive">Could not load run costs.</p>}
      {runs.isLoadingError && <Button size="sm" variant="outline" onClick={() => void runs.refetch()}>Retry</Button>}
      {runs.isSuccess && !rows.length && <p className="text-sm text-muted-foreground">No cost events match this date range and these filters.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table aria-label="Run costs" className="w-full text-left text-sm">
            <thead className="whitespace-nowrap text-xs text-muted-foreground">
              <tr className="border-b border-border [&>th]:px-2 [&>th]:py-2 [&>th]:font-medium">
                <th scope="col" aria-sort={mostExpensive ? undefined : "descending"}>Time</th>
                <th scope="col">Agent</th>
                <th scope="col">Task</th>
                <th scope="col">Project</th>
                <th scope="col">Provider</th>
                <th scope="col">Model</th>
                <th scope="col" className="text-right">Input tokens</th>
                <th scope="col" className="text-right">Output tokens</th>
                <th scope="col" className="text-right">Cached tokens</th>
                <th scope="col" className="text-right" aria-sort={mostExpensive ? "descending" : undefined}>Cost</th>
                <th scope="col">Accounting status</th>
                <th scope="col">Run</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-border align-top [&>td]:px-2 [&>td]:py-2">
                  <td className="whitespace-nowrap font-mono"><time dateTime={row.occurredAt}>{formatDateTime(row.occurredAt)}</time></td>
                  <td>{row.agent?.name ?? "—"}</td>
                  <td>
                    {row.issue ? (
                      <Link className={linkClassName} to={`/issues/${row.issue.identifier ?? row.issue.id}`}>
                        {row.issue.identifier && <span className="mr-1 whitespace-nowrap font-mono text-xs text-muted-foreground">{row.issue.identifier}</span>}
                        {row.issue.title}
                      </Link>
                    ) : "—"}
                  </td>
                  <td>{row.project?.name ?? "—"}</td>
                  <td>{providerDisplayName(row.provider) || "Unknown"}</td>
                  <td>{row.model || "Unknown"}</td>
                  <td className="text-right font-mono tabular-nums">{formatNumber(row.inputTokens)}</td>
                  <td className="text-right font-mono tabular-nums">{formatNumber(row.outputTokens)}</td>
                  <td className="text-right font-mono tabular-nums">{formatNumber(row.cachedInputTokens)}</td>
                  <td><CostAmount costCents={row.costCents} eventCount={1} estimatedEventCount={Number(row.status === "estimated")} /></td>
                  <td>{statusLabels[row.status]}</td>
                  <td>
                    {row.heartbeatRunId && row.runAgentId ? (
                      <Link className={`font-mono ${linkClassName}`} aria-label={`Run ${row.heartbeatRunId}`}
                        to={`/agents/${row.runAgentId}/runs/${row.heartbeatRunId}`}>
                        {row.heartbeatRunId.slice(0, 8)}
                      </Link>
                    ) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {runs.hasNextPage && (
        <Button size="sm" variant="outline" disabled={runs.isFetching} onClick={() => void runs.fetchNextPage()}>
          {runs.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}
