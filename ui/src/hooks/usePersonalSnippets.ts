import { useContext } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { snippetsApi } from "@/api/snippets";
import { useResolvedViewerId } from "./useResolvedViewerId";

let detachedClient: QueryClient | undefined;
export const personalSnippetsKey = (userId: string | null) => ["personal", "snippets", userId] as const;

export function usePersonalSnippets(enabled = true) {
  const contextClient = useContext(QueryClientContext);
  const client = contextClient ?? (detachedClient ??= new QueryClient());
  const viewer = useResolvedViewerId({ client, enabled: enabled && !!contextClient });
  const query = useQuery({
    queryKey: personalSnippetsKey(viewer.userId),
    queryFn: snippetsApi.get,
    enabled: enabled && !!contextClient && !!viewer.userId,
    staleTime: 30_000,
  }, client);
  return {
    ...query,
    data: enabled && viewer.userId && query.data?.userId === viewer.userId ? query.data : undefined,
    error: viewer.error ?? query.error,
    userId: viewer.userId,
    isLoading: enabled && (!viewer.loaded || query.isLoading),
    retry: () => viewer.error ? viewer.retry() : query.refetch(),
  };
}
