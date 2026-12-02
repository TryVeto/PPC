import { sessionPath } from "@/hooks/useSessions";
import { createUuid } from "@/lib/uuid";

const paneParam = "pane";
const draftParam = "activeDraft";

export type SessionStripState = { ids: string[]; active: string | null };

export function isSessionDraft(id: string) {
  return id.startsWith("draft:");
}

export function matchSessionStripPath(pathname: string) {
  const match = pathname.match(/^((?:\/[^/]+)?\/sessions)(?:\/([^/]+))?\/?$/i);
  if (!match) return null;
  try {
    return { base: match[1], ref: match[2] ? decodeURIComponent(match[2]) : null };
  } catch {
    return { base: match[1], ref: null };
  }
}

export function readSessionStrip(search: string, ref: string | null, canonical = (id: string) => id): SessionStripState {
  const params = new URLSearchParams(search);
  const draft = params.get(draftParam);
  const active = ref ? canonical(ref) : draft && isSessionDraft(draft) ? draft : null;
  const ids = new Set(params.getAll(paneParam).filter((id) => /^[\w-]+$/.test(id) || isSessionDraft(id)).map(canonical));
  if (active) ids.add(active);
  return { ids: [...ids], active };
}

function sessionStripParams(search: string, ids: readonly string[]) {
  const params = new URLSearchParams(search);
  params.delete(paneParam);
  params.delete(draftParam);
  for (const id of ids) params.append(paneParam, id);
  return params;
}

export function sessionStripHref(search: string, { ids, active }: SessionStripState) {
  const params = sessionStripParams(search, ids);
  if (active && !isSessionDraft(active)) return sessionPath({ identifier: active, id: active }, params.toString());
  if (active) {
    params.delete("view");
    params.set(draftParam, active);
  }
  const query = params.toString();
  return query ? `/sessions?${query}` : "/sessions";
}

/** Session rows share the serialized history rather than traversing it for each href. */
export function sessionStripRowHref(search: string, ids: readonly string[]) {
  const params = sessionStripParams(search, ids);
  params.delete("view");
  const common = params.toString();
  const existing = new Set(ids);
  return (id: string) => {
    const extra = existing.has(id) ? "" : new URLSearchParams([[paneParam, id]]).toString();
    const query = [common, extra].filter(Boolean).join("&");
    return `${sessionPath({ identifier: id, id })}?${query}`;
  };
}

export function openSessionStripPane(state: SessionStripState, id: string): SessionStripState {
  return { ids: state.ids.includes(id) ? state.ids : [...state.ids, id], active: id };
}

export function closeSessionStripPane(state: SessionStripState, id: string): SessionStripState {
  const index = state.ids.indexOf(id);
  if (index < 0) return state;
  const ids = state.ids.filter((paneId) => paneId !== id);
  return {
    ids,
    active: state.active === id ? ids[Math.max(0, index - 1)] ?? null : state.active,
  };
}

export function newSessionDraftId() {
  return `draft:${createUuid()}`;
}
