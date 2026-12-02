import { AgentAvatar } from "./AgentAvatar";
import { deriveInitials } from "./Identity";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { Link } from "@/lib/router";
import { X } from "lucide-react";
import type { ToastItem, ToastTone } from "../context/ToastContext";
import { cn } from "../lib/utils";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const toneClasses: Record<ToastTone, string> = {
  info: "border-(--rf-live)/40 bg-(--rf-live-bg) text-(--rf-live) dark:border-(--rf-live)/25 dark:bg-(--rf-live-bg)",
  success: "border-(--rf-done)/40 bg-(--rf-done-bg) text-(--rf-done) dark:border-(--rf-done)/25 dark:bg-(--rf-done-bg)",
  warn: "border-(--rf-held)/40 bg-(--rf-held-bg) text-(--rf-held) dark:border-(--rf-held)/25 dark:bg-(--rf-held-bg)",
  error: "border-(--rf-failed)/40 bg-(--rf-failed-bg) text-(--rf-failed) dark:border-(--rf-failed)/30 dark:bg-(--rf-failed-bg)",
};

const toneDotClasses: Record<ToastTone, string> = {
  info: "bg-(--rf-live)",
  success: "bg-(--rf-done)",
  warn: "bg-(--rf-held)",
  error: "bg-(--rf-failed)",
};

export function ToastContent({
  toast,
  onDismiss,
}: {
  toast: ToastItem;
  onDismiss: () => void;
}) {
  return (
    <div
      className={cn(
        "w-full rounded-sm border shadow-lg backdrop-blur-xl",
        toneClasses[toast.tone],
      )}
    >
      <div className="flex items-start gap-3 px-3 py-2.5">
        {toast.actor?.type === "agent" ? (
          <AgentAvatar agent={{ id: toast.actor.id, name: toast.actor.name, appearance: toast.actor.appearance }} size={24} />
        ) : toast.actor?.type === "user" ? (
          <Avatar size="sm" aria-hidden="true">
            {toast.actor.image && <AvatarImage src={toast.actor.image} alt="" />}
            <AvatarFallback>{deriveInitials(toast.actor.name)}</AvatarFallback>
          </Avatar>
        ) : (
          <span className={cn("mt-1 h-2 w-2 shrink-0 rounded-full", toneDotClasses[toast.tone])} />
        )}
        <div className={cn("min-w-0 flex-1", ANALYTICS_MASK_CLASS)}>
          <p className="line-clamp-2 wrap-anywhere text-sm font-semibold leading-5">{toast.title}</p>
          {toast.body && (
            <p className="mt-1 wrap-anywhere text-xs leading-4 opacity-70">
              {toast.body}
            </p>
          )}
          {toast.action &&
            (toast.action.onClick ? (
              <button
                type="button"
                onClick={() => {
                  toast.action?.onClick?.();
                  onDismiss();
                }}
                className="mt-2 inline-flex text-xs font-medium underline underline-offset-4 hover:opacity-90"
              >
                {toast.action.label}
              </button>
            ) : toast.action.href ? (
              <Link
                to={toast.action.href}
                onClick={onDismiss}
                className="mt-2 inline-flex text-xs font-medium underline underline-offset-4 hover:opacity-90"
              >
                {toast.action.label}
              </Link>
            ) : null)}
        </div>
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={onDismiss}
          className="mt-0.5 shrink-0 rounded p-1 opacity-50 hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
