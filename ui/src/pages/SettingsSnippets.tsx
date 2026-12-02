import { useEffect, useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from "lucide-react";
import {
  SNIPPET_COUNT_MAX, SNIPPET_NAME_MAX, SNIPPET_TEXT_MAX, snippetSchema,
  type PersonalSnippets, type Snippet, type UpdateSnippets,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { snippetsApi } from "@/api/snippets";
import { SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { personalSnippetsKey, usePersonalSnippets } from "@/hooks/usePersonalSnippets";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { createUuid } from "@/lib/uuid";

function SnippetList({ data, companyId }: { data: PersonalSnippets; companyId: string | null }) {
  const client = useQueryClient();
  const fieldId = useId();
  const [draft, setDraft] = useState<Snippet | null>(null);
  const parsedDraft = snippetSchema.safeParse(draft);
  const key = personalSnippetsKey(data.userId);
  const save = useAccountBoundMutation({
    mutationFn: async (update: UpdateSnippets) => {
      if (!companyId) throw new Error("Select a company to save your snippets.");
      // The revision is account-specific, so a stale session cannot write into the next account.
      const result = await snippetsApi.update(companyId, update);
      if (result.userId !== data.userId) throw new Error("Your account changed. Reload your snippets.");
      return result;
    },
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, result);
      setDraft(null);
    },
    onError: () => client.invalidateQueries({ queryKey: key, exact: true }),
  });
  const { snippets, revision } = data;
  const disabled = !companyId || save.isPending;
  const editing = draft !== null && snippets.some(snippet => snippet.id === draft.id);
  const startEditing = (snippet: Snippet) => {
    save.reset();
    setDraft(snippet);
  };

  function move(index: number, direction: -1 | 1) {
    const reordered = snippets.slice();
    const [item] = reordered.splice(index, 1);
    reordered.splice(index + direction, 0, item);
    save.mutate({ revision, snippets: reordered });
  }

  return (
    <div className="flex flex-col gap-4">
      {!companyId && <p className="text-sm text-muted-foreground">Select a company to manage your snippets.</p>}
      <SettingsGroup>
        {snippets.length === 0 && <SettingsRow label="No snippets yet" />}
        {snippets.map((snippet, index) => (
          <SettingsRow
            key={snippet.id}
            className={ANALYTICS_MASK_CLASS}
            label={snippet.name}
            description={<span className="block truncate">{snippet.text.replace(/\s+/g, " ")}</span>}
          >
            <Button variant="ghost" size="icon-sm" aria-label={`Move ${snippet.name} up`} disabled={disabled || !!draft || index === 0} onClick={() => move(index, -1)}><ArrowUp /></Button>
            <Button variant="ghost" size="icon-sm" aria-label={`Move ${snippet.name} down`} disabled={disabled || !!draft || index === snippets.length - 1} onClick={() => move(index, 1)}><ArrowDown /></Button>
            <Button variant="ghost" size="icon-sm" aria-label={`Edit ${snippet.name}`} disabled={disabled || !!draft} onClick={() => startEditing(snippet)}><Pencil /></Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Delete ${snippet.name}`}
              disabled={disabled || !!draft}
              onClick={() => save.mutate({ revision, snippets: snippets.filter(item => item.id !== snippet.id) })}
            ><Trash2 /></Button>
          </SettingsRow>
        ))}
      </SettingsGroup>

      {draft ? (
        <form
          className={ANALYTICS_MASK_CLASS}
          onSubmit={event => {
            event.preventDefault();
            if (disabled || !parsedDraft.success || (!editing && snippets.length >= SNIPPET_COUNT_MAX)) return;
            const snippet = parsedDraft.data;
            save.mutate({
              revision,
              snippets: editing ? snippets.map(item => item.id === snippet.id ? snippet : item) : [...snippets, snippet],
            });
          }}
        >
          <SettingsGroup title={editing ? "Edit snippet" : "New snippet"}>
            <SettingsRow label="Name" htmlFor={`${fieldId}-name`} stacked>
              <Input
                id={`${fieldId}-name`}
                value={draft.name}
                maxLength={SNIPPET_NAME_MAX}
                required
                autoFocus
                disabled={disabled}
                onChange={event => setDraft({ ...draft, name: event.target.value })}
              />
            </SettingsRow>
            <SettingsRow label="Text" htmlFor={`${fieldId}-text`} stacked>
              <Textarea
                id={`${fieldId}-text`}
                value={draft.text}
                maxLength={SNIPPET_TEXT_MAX}
                rows={4}
                required
                disabled={disabled}
                onChange={event => setDraft({ ...draft, text: event.target.value })}
              />
            </SettingsRow>
            <div className="flex items-center justify-between gap-2 px-5 py-4">
              <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => { save.reset(); setDraft(null); }}>Cancel</Button>
              <Button type="submit" disabled={disabled || !parsedDraft.success || (!editing && snippets.length >= SNIPPET_COUNT_MAX)}>
                {save.isPending ? "Saving…" : "Save snippet"}
              </Button>
            </div>
          </SettingsGroup>
        </form>
      ) : (
        <div>
          <Button variant="outline" disabled={disabled || snippets.length >= SNIPPET_COUNT_MAX} onClick={() => startEditing({ id: createUuid(), name: "", text: "" })}>
            <Plus /> Add snippet
          </Button>
          {snippets.length >= SNIPPET_COUNT_MAX && <p className="mt-2 text-sm text-muted-foreground">You can save up to {SNIPPET_COUNT_MAX} snippets.</p>}
        </div>
      )}
      {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
    </div>
  );
}

export function SettingsSnippets() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();
  const snippets = usePersonalSnippets();
  useEffect(() => {
    setBreadcrumbs([{ label: "Settings", href: "/company/settings" }, { label: "Snippets" }]);
  }, [setBreadcrumbs]);

  return (
    <SettingsPage>
      <SettingsPageHeader title="Snippets" description={<>Type <kbd>;</kbd> in a message to insert a saved prompt. Your snippets follow your account across companies and devices.</>} />
      {snippets.error && (
        <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
          {describeError(snippets.error).body}
          <Button variant="outline" size="sm" onClick={() => void snippets.retry()}>Retry</Button>
        </div>
      )}
      {snippets.data
        ? <SnippetList key={snippets.data.userId} data={snippets.data} companyId={selectedCompanyId} />
        : !snippets.error && <p role="status" className="text-sm text-muted-foreground">{snippets.isLoading ? "Loading snippets…" : "Sign in to manage snippets."}</p>}
    </SettingsPage>
  );
}
