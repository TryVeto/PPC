import { useEffect, useRef, useState } from "react";
import type { Canvas, CanvasScene } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { useCurrentAccountGuard } from "@/hooks/useAccountBoundMutation";
import { canvasesApi } from "@/api/canvases";

interface Draft { scene: CanvasScene; title: string }
type SaveState = "saved" | "pending" | "saving" | "error" | "conflict" | "reloading";

export function useCanvasSave(canvas: Canvas, onReload: (canvas: Canvas, conflict: boolean) => void) {
  const isCurrentAccount = useCurrentAccountGuard();
  const [state, setState] = useState<SaveState>("saved");
  const [error, setError] = useState("");
  const current = useRef({
    revision: canvas.revision, visible: true, pending: null as Draft | null, saving: false, blocked: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  }).current;

  async function reload(conflict = false) {
    if (!isCurrentAccount() || current.saving || (!conflict && (current.pending || current.blocked))) return;
    setState("reloading");
    try {
      const latest = await canvasesApi.get(canvas.companyId, canvas.id);
      if (current.visible) onReload(latest, conflict);
    } catch (err) {
      if (current.visible) {
        setState(conflict ? "conflict" : "saved");
        setError(err instanceof Error ? err.message : "Couldn’t reload the canvas.");
      }
    }
  }

  async function flush() {
    clearTimeout(current.timer);
    if (!isCurrentAccount() || current.saving || current.blocked || !current.pending) return;
    const draft = current.pending;
    current.pending = null;
    current.saving = true;
    if (current.visible) {
      setState("saving");
      setError("");
    }
    try {
      const result = await canvasesApi.save(canvas.companyId, canvas.id, { ...draft, revision: current.revision });
      current.revision = result.revision;
      current.saving = false;
      if (current.pending) {
        void flush();
      } else if (current.visible) {
        setState("saved");
      }
    } catch (err) {
      current.saving = false;
      if (err instanceof ApiError && err.status === 409) {
        current.blocked = true;
        current.pending = null;
        if (current.visible) await reload(true);
      } else {
        current.pending ??= draft;
        if (current.visible) {
          setState("error");
          setError(err instanceof Error ? err.message : "Couldn’t save the canvas.");
        }
      }
    }
  }

  function schedule(draft: Draft) {
    if (current.blocked) return;
    current.pending = draft;
    clearTimeout(current.timer);
    current.timer = setTimeout(() => void flush(), 600);
    if (!current.saving) setState("pending");
  }

  useEffect(() => {
    current.visible = true;
    function guard(event: BeforeUnloadEvent) {
      if (!current.pending && !current.saving) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", guard);
    return () => {
      current.visible = false;
      window.removeEventListener("beforeunload", guard);
      void flush();
    };
    // The editor remounts when the canvas or loaded revision changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { state, error, schedule, retry: flush, reload };
}
