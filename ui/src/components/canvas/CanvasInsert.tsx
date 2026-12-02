import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { canvasCardKinds, isCanvasHttpsUrl, type CanvasCard } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { canvasCardLabels, listCanvasCardOptions } from "./canvas-cards";

export type CanvasInsertValue = { card: CanvasCard } | { url: string };
type Kind = CanvasCard["kind"] | "url";

export function CanvasInsert({ companyId, userId, onClose, onInsert }: {
  companyId: string; userId: string | null; onClose: () => void; onInsert: (value: CanvasInsertValue) => void;
}) {
  const [kind, setKind] = useState<Kind>("issue");
  const [search, setSearch] = useState("");
  const [queryText, setQueryText] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setQueryText(search.trim()), 200);
    return () => clearTimeout(timer);
  }, [search]);
  const query = useQuery({
    queryKey: ["canvas-card-options", companyId, userId, kind, queryText],
    queryFn: () => kind === "url" ? [] : listCanvasCardOptions(companyId, kind, queryText),
    enabled: kind !== "url",
  });
  const url = search.trim();
  const value: CanvasInsertValue | null = kind === "url"
    ? isCanvasHttpsUrl(url) ? { url } : null
    : selected && query.data?.some(item => item.id === selected) ? { card: { kind, id: selected } } : null;

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent>
      <form className="flex flex-col gap-4" onSubmit={event => {
        event.preventDefault();
        if (value) onInsert(value);
      }}>
        <DialogHeader>
          <DialogTitle>Add from PPC</DialogTitle>
          <DialogDescription>Choose company work or paste an HTTPS link to embed.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Label htmlFor="canvas-insert-kind">Type</Label>
          <select className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" id="canvas-insert-kind" value={kind} onChange={event => {
            setKind(event.target.value as Kind);
            setSelected(null);
            setSearch("");
            setQueryText("");
          }}>
            {canvasCardKinds.map(item => <option key={item} value={item}>{canvasCardLabels[item]}</option>)}
            <option value="url">Web link</option>
          </select>
          <Label htmlFor="canvas-insert-query">{kind === "url" ? "HTTPS URL" : "Search"}</Label>
          <Input id="canvas-insert-query" value={search} maxLength={kind === "url" ? 2048 : 160}
            type={kind === "url" ? "url" : "search"} onChange={event => {
              setSearch(event.target.value);
              setSelected(null);
            }} />
        </div>
        {kind !== "url" && <div className="max-h-56 overflow-y-auto rounded-md border border-border">
          {query.isPending && <p role="status" className="p-3 text-sm text-muted-foreground">Loading…</p>}
          {query.isError && <p role="alert" className="p-3 text-sm text-destructive">
            Couldn’t load items. <button type="button" className="underline" onClick={() => void query.refetch()}>Retry</button>
          </p>}
          {query.data?.length === 0 && <p className="p-3 text-sm text-muted-foreground">No matching items.</p>}
          {query.data?.map(item => <button key={item.id} type="button" aria-pressed={selected === item.id}
            className="block w-full px-3 py-2 text-left text-sm hover:bg-accent aria-pressed:bg-accent aria-pressed:font-semibold"
            onClick={() => setSelected(item.id)}>{item.title}</button>)}
        </div>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={!value}>Add to canvas</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
