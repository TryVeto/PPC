import type { PersonalSnippets, UpdateSnippets } from "@paperclipai/shared";
import { api, detachInflightGet } from "./client";

export const SNIPPETS_SETTINGS_PATH = "/company/settings/snippets";

export const snippetsApi = {
  get: () => {
    const path = "/workspace-preferences/me/snippets";
    detachInflightGet(path);
    return api.get<PersonalSnippets>(path, { cache: "no-store" });
  },
  update: (companyId: string, data: UpdateSnippets) =>
    api.put<PersonalSnippets>(`/companies/${companyId}/workspace-preferences/me/snippets`, data),
};
