import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Canvas as CanvasData } from "@paperclipai/shared";
import { useAccountIdentity } from "@/api/companies-query";
import { canvasQueries, canvasesApi } from "@/api/canvases";
import { QueryErrorState } from "@/components/QueryView";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useParams } from "@/lib/router";
import { useCanvasCompany } from "./Canvases";

const CanvasEditor = lazy(() => import("@/components/canvas/CanvasEditor").then(module => ({ default: module.CanvasEditor })));
const loading = <p role="status" className="text-sm text-muted-foreground">Loading canvas…</p>;

export default function Canvas() {
  const companyId = useCanvasCompany();
  const { canvasId } = useParams();
  const { userId, current } = useAccountIdentity();
  return companyId && canvasId && current
    ? <CanvasPage key={`${companyId}:${canvasId}:${userId}`} companyId={companyId} id={canvasId} userId={userId} />
    : null;
}

function CanvasPage({ companyId, id, userId }: { companyId: string; id: string; userId: string | null }) {
  const { setBreadcrumbs } = useBreadcrumbs();
  const client = useQueryClient();
  const key = [...canvasQueries.get(companyId, id), userId];
  const query = useQuery({ queryKey: key, queryFn: () => canvasesApi.get(companyId, id), gcTime: 0, retry: false, refetchOnWindowFocus: false });
  // Once mounted, only explicit reloads can replace the editor's working copy.
  const [loaded, setLoaded] = useState<{ canvas: CanvasData; generation: number; conflict: boolean } | null>(null);
  const canvas = loaded?.canvas ?? query.data;

  useEffect(() => {
    if (query.data) {
      const data = query.data;
      setLoaded(current => current ?? { canvas: data, generation: 0, conflict: false });
    }
  }, [query.data]);
  useEffect(() => setBreadcrumbs([{ label: "Canvas", href: "/canvases" }, { label: canvas?.title ?? "Canvas" }]), [setBreadcrumbs, canvas?.title]);

  if (!canvas && query.error) return <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!canvas) return loading;
  return <Suspense fallback={loading}>
    <CanvasEditor canvas={canvas} key={loaded?.generation ?? 0} userId={userId} conflict={!!loaded?.conflict} onReload={(latest, conflict) => {
      client.setQueryData(key, latest);
      setLoaded(previous => ({ canvas: latest, conflict, generation: (previous?.generation ?? 0) + 1 }));
    }} />
  </Suspense>;
}
