import type { MarketplaceInstall, MarketplaceSource, PluginMarketplace } from "@paperclipai/shared";
import { api } from "./client";

const path = (companyId: string) => `/companies/${companyId}/plugin-marketplace`;

export const pluginMarketplaceApi = {
  list: (companyId: string) => api.get<PluginMarketplace>(path(companyId)),
  add: (companyId: string, input: { repositoryUrl: string; ref: string }) =>
    api.post<MarketplaceSource>(`${path(companyId)}/sources`, input),
  refresh: (companyId: string, id: string) =>
    api.post<MarketplaceSource>(`${path(companyId)}/sources/${encodeURIComponent(id)}/refresh`, {}),
  removeSource: (companyId: string, id: string) =>
    api.delete<void>(`${path(companyId)}/sources/${encodeURIComponent(id)}`),
  install: (companyId: string, input: { sourceId: string; name: string; commitSha: string }) =>
    api.post<MarketplaceInstall>(`${path(companyId)}/installs`, input),
  uninstall: (companyId: string, id: string) => api.delete<void>(`${path(companyId)}/installs/${id}`),
};
