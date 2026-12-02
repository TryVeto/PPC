import { useToastActions, useToastState } from "../context/ToastContext";
import { ToastContent } from "./ToastContent";

export function ToastViewport() {
  const toasts = useToastState();
  const { dismissToast } = useToastActions();

  return (
    <aside
      aria-label="Notifications"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-3 bottom-(--mobile-nav-overlay-bottom) z-(--z-120) max-w-sm px-1 sm:inset-x-auto sm:left-3 sm:w-full md:bottom-3"
    >
      <ol className="flex w-full flex-col-reverse gap-2">
        {toasts.map((toast) => (
          <li key={toast.id} className="pointer-events-auto">
            <ToastContent toast={toast} onDismiss={() => dismissToast(toast.id)} />
          </li>
        ))}
      </ol>
    </aside>
  );
}
