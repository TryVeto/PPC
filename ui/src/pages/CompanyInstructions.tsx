import { resolveRepoInstructionFiles } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToastActions } from "@/context/ToastContext";
import {
  companyInstructionsApi,
  type CompanyInstructions as CompanyInstructionsData,
  type UpdateCompanyInstructions,
} from "@/api/companyInstructions";

const READ_ORDER = ["System prompt", "Company instructions", "the agent’s own instructions", "the task"];

function savedLabel(iso: string | null) {
  if (!iso) return "Not set yet";
  const date = new Date(iso);
  return `Saved ${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

export interface CompanyInstructionsViewProps {
  data: CompanyInstructionsData;
  agents?: ReadonlyArray<{ id: string; name: string; role: string }>;
  agentsStatus?: "loading" | "error";
  saving?: boolean;
  onSave: (input: UpdateCompanyInstructions) => void;
}

/** The page body, kept free of data fetching so Storybook can render it. */
export function CompanyInstructionsView({ data, agents = [], agentsStatus, saving = false, onSave }: CompanyInstructionsViewProps) {
  const [draft, setDraft] = useState(data.instructions);
  const [writingGuide, setWritingGuide] = useState(data.writingGuide || data.defaultWritingGuide);
  useEffect(() => setWritingGuide(data.writingGuide || data.defaultWritingGuide), [data.writingGuide, data.defaultWritingGuide]);
  const writingGuideChanged = writingGuide.trim() !== (data.writingGuide || data.defaultWritingGuide).trim();
  const repoFiles = data.repoInstructionFiles;

  function saveAgentOverride(agentId: string, value?: "on" | "off") {
    const agentOverrides = { ...repoFiles.agentOverrides };
    if (value === undefined) delete agentOverrides[agentId];
    else agentOverrides[agentId] = value;
    onSave({ repoInstructionFiles: { ...repoFiles, agentOverrides } });
  }
  useEffect(() => setDraft(data.instructions), [data.instructions]);
  const clean = draft.trim() === data.instructions.trim();
  const tooLong = draft.length > data.maxChars;

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-lg font-semibold">Instructions for every agent</h1>
        <p className="text-sm text-muted-foreground">
          Write it once here and every agent in this company follows it, on every run.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span className="text-muted-foreground">Every run reads, in order:</span>
        {READ_ORDER.map((step, i) => (
          <span key={step} className="flex items-center gap-2 text-muted-foreground">
            {i > 0 && <ArrowRight className="h-3 w-3" aria-hidden />}
            <span
              className={
                i === 1
                  ? "rounded-md border border-foreground/40 px-2 py-1 text-foreground"
                  : "rounded-md border border-border px-2 py-1 text-foreground"
              }
            >
              {step}
            </span>
          </span>
        ))}
      </div>

      <section className="flex flex-col rounded-xl border border-border">
        <div className="flex items-center gap-3 px-5 pt-5">
          <h2 className="flex-1 text-[15px] font-medium">Company instructions</h2>
          <Button variant="ghost" size="sm" disabled={clean || saving} onClick={() => setDraft(data.instructions)}>
            Revert
          </Button>
          <Button size="sm" disabled={clean || saving || tooLong} onClick={() => onSave({ instructions: draft })}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Save
          </Button>
        </div>
        <div className="px-5 pb-3 pt-4">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={10}
            spellCheck={false}
            aria-label="Company instructions"
            placeholder={"# How we work\n\n- Run the typecheck, lint and tests before you open a pull request.\n- Write in plain words: what you did, what you need, what you didn't check."}
            className="w-full resize-y rounded-lg border-l-2 border-amber-500 bg-muted/60 p-4 font-mono text-[13px] leading-[1.7] text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring/30"
          />
        </div>
        <div className="flex items-center gap-3 px-5 pb-4 text-[13px] text-muted-foreground">
          <span className="flex-1">
            Agents read this before their own instructions. Each agent’s own instructions and Slite page stay as they are.
          </span>
          <span className={tooLong ? "text-destructive" : undefined}>
            {draft.length.toLocaleString()} / {data.maxChars.toLocaleString()}
          </span>
        </div>

        <div className="flex items-center gap-4 border-t border-border px-5 py-4">
          <span className="flex flex-1 flex-col gap-1">
            <span className="text-[15px]">ADHD mode</span>
            <span className="text-[13px] text-muted-foreground">Agents write to you in two lines or fewer, the ask first.</span>
          </span>
          <ToggleSwitch
            checked={data.adhdMode}
            disabled={saving}
            onCheckedChange={(adhdMode) => onSave({ adhdMode })}
            aria-label="ADHD mode"
          />
        </div>
        {data.adhdMode && (
          <div className="flex flex-col gap-1.5 px-5 pb-5">
            <span className="text-[13px] text-muted-foreground">Added to every agent’s prompt, after the system prompt:</span>
            {data.adhdRules.map((rule, i) => (
              <span key={rule} className="flex gap-2 font-mono text-[13px] leading-[1.6] text-muted-foreground">
                <span className="text-muted-foreground/70">{i + 1}.</span>
                {rule}
              </span>
            ))}
            <span className="pt-1 text-xs text-muted-foreground/80">Based on i-have-adhd (ayghri/i-have-adhd on skills.sh).</span>
          </div>
        )}
        <div className="border-t border-border px-5 py-3 text-xs text-muted-foreground">{savedLabel(data.updatedAt)}</div>
      </section>

      <section className="flex flex-col rounded-xl border border-border">
        <h2 className="px-5 pt-5 text-[15px] font-medium">System prompt</h2>

        <div className="space-y-3 px-5 py-4">
          <div className="space-y-1">
            <label htmlFor="writing-guide" className="text-sm font-medium">Writing guide</label>
            <p className="text-sm text-muted-foreground">Agents use this when writing to people. An empty guide uses the built-in text.</p>
          </div>
          <textarea
            id="writing-guide"
            value={writingGuide}
            onChange={(event) => setWritingGuide(event.target.value)}
            rows={8}
            spellCheck={false}
            className="w-full resize-y rounded-lg bg-muted/60 p-4 font-mono text-sm leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
          />
          <div className="flex items-center justify-between gap-3">
            <span className={writingGuide.length > data.maxChars ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
              {writingGuide.length.toLocaleString()} / {data.maxChars.toLocaleString()}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" disabled={saving || (!data.writingGuide && !writingGuideChanged)} onClick={() => {
                if (data.writingGuide) onSave({ writingGuide: "" });
                else setWritingGuide(data.defaultWritingGuide);
              }}>
                Reset to default
              </Button>
              <Button size="sm" disabled={saving || !writingGuideChanged || writingGuide.length > data.maxChars} onClick={() => {
                const guide = writingGuide.trim() === data.defaultWritingGuide.trim() ? "" : writingGuide;
                if (!data.writingGuide && !guide.trim()) setWritingGuide(data.defaultWritingGuide);
                else onSave({ writingGuide: guide });
              }}>
                Save guide
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-3 border-t border-border px-5 py-4">
          <div className="flex items-center gap-4">
            <div className="flex-1 space-y-1">
              <h3 className="text-sm font-medium">Repo instruction files (AGENTS.md / CLAUDE.md)</h3>
              <p className="text-sm text-muted-foreground">Codex uses this company default unless the agent has a role default or an override. Claude keeps its own file-loading behavior.</p>
            </div>
            <ToggleSwitch
              checked={repoFiles.default === "on"}
              disabled={saving}
              onCheckedChange={(checked) => onSave({ repoInstructionFiles: { ...repoFiles, default: checked ? "on" : "off" } })}
              aria-label="Load repo instruction files by company default"
            />
          </div>
          {agentsStatus && <p className="text-sm text-muted-foreground" role="status">{agentsStatus === "loading" ? "Loading agents…" : "Couldn’t load agents."}</p>}
          {agents.length > 0 && (
            <ul className="divide-y divide-border">
              {agents.map((agent) => {
                const { value, source } = resolveRepoInstructionFiles(repoFiles, agent);
                const label = source === "override" ? "Override" : source === "role" ? "Role default" : "Company default";
                return (
                  <li key={agent.id} className="flex items-center gap-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">{agent.name}</p>
                      <p className="text-xs text-muted-foreground">{label}{source === "role" ? " is on for engineering and QA" : ""}</p>
                    </div>
                    {source === "override" && (
                      <Button variant="ghost" size="sm" disabled={saving} aria-label={`Clear override for ${agent.name}`} onClick={() => saveAgentOverride(agent.id)}>
                        Clear override
                      </Button>
                    )}
                    <ToggleSwitch
                      aria-label={`Load repo instruction files for ${agent.name}`}
                      checked={value === "on"}
                      disabled={saving}
                      onCheckedChange={(checked) => saveAgentOverride(agent.id, checked ? "on" : "off")}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="border-t border-border px-5 py-4">
          <details>
            <summary className="cursor-pointer text-sm font-medium">Built-in harness text</summary>
            <div className="mt-3 space-y-3">
              {[
                ["Runner execution prompt", data.systemPrompt.text],
                ["Runner turn guidance", data.nativeTurnGuidance],
                ["Default adapter prompt", data.defaultAdapterPromptTemplate],
              ].map(([title, prompt]) => (
                <div key={title} className="space-y-2">
                  <h3 className="text-sm font-medium">{title}</h3>
                  <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-muted/60 p-4 font-mono text-xs leading-relaxed text-muted-foreground">{prompt}</pre>
                </div>
              ))}
            </div>
          </details>
          <p className="mt-1 text-sm text-muted-foreground">These sections are read-only for now.</p>
        </div>
      </section>
    </div>
  );
}

export function CompanyInstructions() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const queryKey = ["company-instructions", selectedCompanyId] as const;

  useEffect(() => {
    setBreadcrumbs([{ label: "Settings", href: "/company/settings" }, { label: "Instructions" }]);
  }, [setBreadcrumbs]);

  const query = useQuery({
    queryKey,
    queryFn: () => companyInstructionsApi.get(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const mutation = useMutation({
    mutationFn: (input: UpdateCompanyInstructions) => companyInstructionsApi.update(selectedCompanyId!, input),
    onSuccess: (next, input) => {
      queryClient.setQueryData(queryKey, next);
      pushToast({
        title: input.adhdMode === undefined ? "Instructions saved" : `ADHD mode ${next.adhdMode ? "on" : "off"}`,
        body: "Agents pick this up on their next run.",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({ title: "Couldn’t save", body: error instanceof Error ? error.message : String(error), tone: "error" });
    },
  });

  if (query.isLoading || !query.data) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        {query.error ? "Couldn’t load instructions." : <><Loader2 className="h-4 w-4 animate-spin" /> Loading…</>}
      </div>
    );
  }

  return (
    <CompanyInstructionsView
      key={query.data.companyId}
      data={query.data}
      agents={agentsQuery.data}
      agentsStatus={agentsQuery.isLoading ? "loading" : agentsQuery.isError ? "error" : undefined}
      saving={mutation.isPending}
      onSave={(input) => mutation.mutate(input)}
    />
  );
}
