import type { CSSProperties } from "react";
import { Toaster } from "sonner";
import { MAX_TOASTS, useToastViewportId } from "../context/ToastContext";

const viewportStyle = {
  "--width": "var(--container-sm)",
  "--gap": "calc(var(--spacing) * 2)",
} as CSSProperties;

export function ToastViewport() {
  const id = useToastViewportId();

  return (
    <Toaster
      id={id}
      position="bottom-left"
      expand
      visibleToasts={MAX_TOASTS}
      swipeDirections={[]}
      className="paperclip-toaster max-w-sm"
      offset={{ left: "calc(var(--spacing) * 4)", bottom: "var(--toast-bottom)" }}
      mobileOffset={{ left: "calc(var(--spacing) * 4)", right: "calc(var(--spacing) * 4)", bottom: "var(--toast-bottom)" }}
      style={viewportStyle}
    />
  );
}
