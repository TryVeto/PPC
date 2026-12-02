import type { ReactNode } from "react";

export function ImportPreviewSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-md border border-border">
      <h3 className="border-b border-border px-3 py-2 text-xs font-semibold text-muted-foreground">{title}</h3>
      <ul className="divide-y divide-border/60">{children}</ul>
    </div>
  );
}
