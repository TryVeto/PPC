import { useContext } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import type { EnterWhileWorkingMode, UpdateWorkspacePreference, WorkspacePreference } from "@paperclipai/shared";
import { useAccountBoundMutation } from "./useAccountBoundMutation";
import { useResolvedViewerId } from "./useResolvedViewerId";
import { workspacePreferencesApi } from "@/api/workspacePreferences";
import { queryKeys } from "@/lib/queryKeys";

let detachedClient: QueryClient | null = null;
const getDetachedClient = () => detachedClient ??= new QueryClient();

/** The signed-in person's own preferences (name, place, notes, time zone and
 * how Enter behaves while an agent works), read and saved per account. */
export function usePersonalPreferences() {
  const contextClient = useContext(QueryClientContext);
  const client = contextClient ?? getDetachedClient();
  const viewer = useResolvedViewerId({ client, enabled: contextClient != null });
  const { userId } = viewer;
  const preference = useQuery({
    queryKey: queryKeys.workspacePreferences.mine(userId),
    queryFn: () => workspacePreferencesApi.get(),
    enabled: contextClient != null && !!userId,
  }, client);
  const mutation = useAccountBoundMutation({
    mutationFn: async ({ companyId, update, owner }: { companyId: string; update: UpdateWorkspacePreference; owner: string }) => {
      const result = await workspacePreferencesApi.update(companyId, update);
      if (result.userId !== owner) throw new Error("Your account changed. Reload your preferences and try again.");
      return result;
    },
    onSuccess: (result) => {
      client.setQueryData(queryKeys.workspacePreferences.mine(result.userId), result);
    },
  }, client);
  const data: WorkspacePreference | null = preference.isSuccess && preference.data.userId === userId ? preference.data : null;
  return {
    data,
    userId,
    loaded: !contextClient || (viewer.loaded && (!userId || preference.isFetched)),
    loadError: viewer.error ?? preference.error ?? null,
    saveError: mutation.variables?.owner === userId ? mutation.error : null,
    isSaving: mutation.isPending && mutation.variables?.owner === userId,
    save: async (companyId: string, update: UpdateWorkspacePreference) => {
      if (!contextClient || !userId) throw new Error("Sign in before changing your preferences.");
      return mutation.mutateAsync({ companyId, update, owner: userId });
    },
    retry: async () => {
      mutation.reset();
      if (viewer.error) return viewer.retry();
      if (userId) return preference.refetch();
    },
  };
}

/** What Enter does with a message sent while an agent is still working.
 * "steer" hands it to the live turn after a short countdown; "queue" keeps it
 * until the turn ends (Steer stays available by hand). Defaults to "steer". */
export function useEnterWhileWorking(): EnterWhileWorkingMode {
  const contextClient = useContext(QueryClientContext);
  const client = contextClient ?? getDetachedClient();
  // Reads the cache only: the app shell already loads the viewer and these
  // preferences, and the chat must never wait on (or fetch for) this setting.
  const { userId } = useResolvedViewerId({ client, enabled: false });
  const preference = useQuery({
    queryKey: queryKeys.workspacePreferences.mine(userId),
    queryFn: () => workspacePreferencesApi.get(),
    enabled: false,
  }, client);
  return preference.isSuccess && preference.data.userId === userId && preference.data.enterWhileWorking === "queue"
    ? "queue" : "steer";
}
