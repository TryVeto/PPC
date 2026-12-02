import { parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";

export type ChannelPaneKind = "task" | "session" | "file" | "thread";
export type ChannelPane = { kind: ChannelPaneKind; ref: string; detail?: string };

export function channelPaneKey(pane: ChannelPane) {
  const run = pane.kind === "session" && pane.detail?.startsWith("?")
    ? new URLSearchParams(pane.detail.split("#", 1)[0]).get("run") : null;
  return `${pane.kind}:${pane.ref}${run ? `:${run}` : ""}`;
}

function decode(value: string) {
  try { return decodeURIComponent(value); } catch { return ""; }
}

export function readChannelPanes(search: URLSearchParams) {
  const panes = new Map<string, ChannelPane>();
  for (const entry of search.getAll("pane")) {
    const [kind, encodedRef, encodedDetail] = entry.split(":");
    if (!(kind === "task" || kind === "session" || kind === "file" || kind === "thread") || !encodedRef) continue;
    const ref = decode(encodedRef);
    if (!ref || !/^[\w:-]+$/.test(ref) || (kind !== "file" && ref.includes(":"))) continue;
    const detail = encodedDetail ? decode(encodedDetail) : undefined;
    const pane: ChannelPane = { kind, ref, detail };
    const key = channelPaneKey(pane);
    if (!panes.has(key)) panes.set(key, pane);
  }
  const requested = search.get("active");
  const active = requested === "conversation" || (requested && panes.has(requested))
    ? requested : [...panes.keys()].at(-1) ?? "conversation";
  return { panes, active };
}

export function writeChannelPanes(search: URLSearchParams, panes: Map<string, ChannelPane>, active: string) {
  const next = new URLSearchParams(search);
  next.delete("pane");
  next.delete("active");
  for (const pane of panes.values()) {
    const entry = `${pane.kind}:${encodeURIComponent(pane.ref)}`;
    next.append("pane", pane.detail ? `${entry}:${encodeURIComponent(pane.detail)}` : entry);
  }
  if (panes.size) next.set("active", active);
  return next;
}

export function channelPaneFromLink(href: string, companyPrefix: string): ChannelPane | null {
  const url = new URL(href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  const [company, surface, rawRef, extra] = segments;
  if (company?.toLowerCase() !== companyPrefix.toLowerCase()) return null;
  const ref = rawRef && decode(rawRef);
  if (surface === "issues" && ref && !extra) {
    const document = parseDocumentAnnotationHash(url.hash);
    if (document) return {
      kind: "file",
      ref: `task-document:${document.documentIssueId ?? ref}:${document.documentKey}`,
      detail: url.hash,
    };
    const attachment = url.searchParams.get("attachmentId");
    if (attachment) return { kind: "file", ref: `task-attachment:${ref}:${attachment}` };
    return { kind: "task", ref, detail: url.search + url.hash || undefined };
  }
  if (surface === "sessions" && ref && !extra)
    return { kind: "session", ref, detail: url.search + url.hash || undefined };
  if (surface === "artifacts" && !ref && url.searchParams.has("file"))
    return { kind: "file", ref: url.searchParams.get("file")!, detail: url.searchParams.get("groupIssueId") ?? undefined };
  if (surface === "channels" && ref === "t" && extra && segments.length === 4)
    return { kind: "thread", ref: decode(extra), detail: url.searchParams.get("c") ?? undefined };
  return null;
}
