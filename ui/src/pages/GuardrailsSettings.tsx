import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Shield } from "lucide-react";
import {
  companyGuardrailsSchema, describeCompanyGuardrails, initialCompanyGuardrails, type CompanyGuardrails,
} from "@paperclipai/shared";
import { api } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCompany } from "@/context/CompanyContext";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";

type ToolPair = CompanyGuardrails["deleteAllowList"][number];
interface GuardrailsResponse {
  settings: CompanyGuardrails | null;
  instructions: string;
  canManage: boolean;
  deleteTools: ToolPair[];
}

const pairKey = (pair: ToolPair) => JSON.stringify([pair.connector, pair.tool]);
const sendOptions = { allow: "Allow", never: "Never" } as const;

function Section({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

function Choice<T extends string>({ label, value, options, disabled, onChange }: {
  label: string;
  value: T;
  options: Record<T, string>;
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {label}
      <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as T)}>
        <SelectTrigger aria-label={label} className="w-auto min-w-40"><SelectValue /></SelectTrigger>
        <SelectContent>
          {(Object.entries(options) as [T, string][]).map(([key, text]) => <SelectItem key={key} value={key}>{text}</SelectItem>)}
        </SelectContent>
      </Select>
    </label>
  );
}

function GuardrailsForm({ companyId, data }: { companyId: string; data: GuardrailsResponse }) {
  const [settings, setSettings] = useState(data.settings ?? initialCompanyGuardrails);
  const [saved, setSaved] = useState(data.settings);
  const [budget, setBudget] = useState(settings.monthlySpendUsdCents === null ? "" : (settings.monthlySpendUsdCents / 100).toFixed(2));
  const [people, setPeople] = useState(settings.peopleIKnow.join("\n"));
  const [error, setError] = useState<string | null>(null);
  const [selectedTool, setSelectedTool] = useState("");
  const draft = {
    ...settings,
    monthlySpendUsdCents: budget === "" ? null : /^\d+(?:\.\d{1,2})?$/.test(budget) ? Math.round(Number(budget) * 100) : NaN,
    peopleIKnow: people.split(/[\n,]+/).map(value => value.trim()).filter(Boolean),
  };
  const parsed = companyGuardrailsSchema.safeParse(draft);
  const save = useMutation({
    mutationFn: (next: CompanyGuardrails) => api.put<Pick<GuardrailsResponse, "settings" | "instructions">>(`/companies/${companyId}/guardrails`, next),
    onSuccess: result => setSaved(result.settings),
  });
  const locked = !data.canManage || save.isPending;
  const availableTools = (data.deleteTools ?? []).filter(tool => !settings.deleteAllowList.some(pair => pairKey(pair) === pairKey(tool)));
  const update = <K extends keyof CompanyGuardrails>(key: K, value: CompanyGuardrails[K]) => {
    setSettings(current => ({ ...current, [key]: value }));
    setError(null);
  };
  const dirty = !saved || !parsed.success || JSON.stringify(saved) !== JSON.stringify(parsed.data);

  return (
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      if (locked) return;
      if (!parsed.success) {
        setError("Enter a USD amount with up to two decimal places and use bare email addresses or domains.");
        return;
      }
      save.mutate(parsed.data);
    }}>
      {!saved && <p className="text-sm text-muted-foreground">This company follows its existing permissions and approvals until guardrails are saved.</p>}
      <Section title="Asking a person" description="Choose whether agents can create questions or approvals that wait for a person.">
        <Choice label="Ask a person" value={settings.askPerson} options={{ allowed: "Allowed", never: "Never" }} disabled={locked} onChange={value => update("askPerson", value)} />
      </Section>
      <Section title="Spend budget" description="Set the company’s real-money budget per UTC calendar month. Leave blank to use existing tool approvals.">
        <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
          Monthly budget (USD)
          <Input className="w-40" type="text" inputMode="decimal" value={budget} disabled={locked}
            onChange={event => { setBudget(event.target.value); setError(null); }} />
        </label>
      </Section>
      <Section title="Deletes" description="Choose what agents can delete and which destructive connector tools are exceptions.">
        <Choice label="Paperclip deletes" value={settings.deletes} options={{ own: "Only what the agent made", never: "Never" }} disabled={locked} onChange={value => update("deletes", value)} />
        <div className="space-y-2">
          <p className="text-sm font-medium">Allowed destructive tools</p>
          {settings.deleteAllowList.map(pair => (
            <div key={pairKey(pair)} className="flex items-center justify-between gap-2 text-sm">
              <span className="break-all">{pair.connector} · {pair.tool}</span>
              {!locked && <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${pair.connector} ${pair.tool}`}
                onClick={() => update("deleteAllowList", settings.deleteAllowList.filter(item => pairKey(item) !== pairKey(pair)))}>Remove</Button>}
            </div>
          ))}
          {!settings.deleteAllowList.length && <p className="text-sm text-muted-foreground">No exceptions.</p>}
          {!locked && !!availableTools.length && (
            <div className="flex gap-2">
              <Select value={selectedTool} onValueChange={setSelectedTool}>
                <SelectTrigger aria-label="Destructive catalog tool" className="min-w-0 flex-1"><SelectValue placeholder="Select a catalog tool" /></SelectTrigger>
                <SelectContent>{availableTools.map(pair => <SelectItem key={pairKey(pair)} value={pairKey(pair)}>{pair.connector} · {pair.tool}</SelectItem>)}</SelectContent>
              </Select>
              <Button type="button" variant="outline" disabled={!selectedTool} onClick={() => {
                const pair = availableTools.find(item => pairKey(item) === selectedTool);
                if (pair) update("deleteAllowList", [...settings.deleteAllowList, pair]);
                setSelectedTool("");
              }}>Add</Button>
            </div>
          )}
        </div>
      </Section>
      <Section title="Sends" description="Drafts are allowed. Set who agents can reach from their own inbox.">
        <Choice label="From a person’s account" value={settings.personSends} options={{ never: "Never send", drafts_only: "Drafts only" }} disabled={locked} onChange={value => update("personSends", value)} />
        <Choice label="Inside the company" value={settings.insideSends} options={sendOptions} disabled={locked} onChange={value => update("insideSends", value)} />
        <Choice label="People the owner knows" value={settings.knownSends} options={sendOptions} disabled={locked} onChange={value => update("knownSends", value)} />
        <Choice label="Everyone else" value={settings.unknownSends} options={sendOptions} disabled={locked} onChange={value => update("unknownSends", value)} />
        <label className="block space-y-2 text-sm">
          <span>People I know</span>
          <Textarea value={people} onChange={event => { setPeople(event.target.value); setError(null); }} disabled={locked}
            placeholder="One email address or domain per line" />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={settings.signAsAgent} onChange={event => update("signAsAgent", event.target.checked)} disabled={locked} />
          Sign as the agent
        </label>
      </Section>
      {data.canManage && (
        <div className="flex items-center justify-end gap-3">
          {error || save.error ? <p role="alert" className="text-sm text-destructive">{error ?? save.error?.message}</p> : null}
          {!dirty && save.isSuccess && <p role="status" className="text-sm text-muted-foreground">Saved</p>}
          <Button type="submit" disabled={locked || !dirty}>{save.isPending ? "Saving…" : "Save"}</Button>
        </div>
      )}
      <Section title="What agents are told" description="This text is included in agent run context.">
        <p className="whitespace-pre-wrap text-sm">{describeCompanyGuardrails(saved)}</p>
      </Section>
    </form>
  );
}

export function GuardrailsSettings() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const query = useQuery({
    queryKey: ["company-guardrails", selectedCompanyId],
    queryFn: () => api.get<GuardrailsResponse>(`/companies/${selectedCompanyId}/guardrails`, { fresh: true }),
    enabled: !!selectedCompanyId,
    staleTime: 0,
  });
  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Guardrails" },
    ]);
  }, [selectedCompany?.name, setBreadcrumbs]);
  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-center gap-2"><Shield className="size-5 text-muted-foreground" /><h1 className="text-lg font-semibold">Guardrails</h1></div>
      {!selectedCompanyId ? <p className="text-sm text-muted-foreground">Select a company to view its guardrails.</p>
        : query.error ? <p role="alert" className="text-sm text-destructive">{query.error.message}</p>
          : query.data ? <GuardrailsForm key={selectedCompanyId} companyId={selectedCompanyId} data={query.data} />
            : <p role="status" className="text-sm text-muted-foreground">Loading guardrails…</p>}
    </div>
  );
}
