import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { Card } from "./ui/card";

interface MetricCardProps {
  icon: LucideIcon;
  value: string | number;
  valueTitle?: string;
  label: string;
  description?: ReactNode;
  to?: string;
  /** Use the shared bordered Card surface instead of an unframed metric. */
  appearance?: "plain" | "card";
}

export function MetricCard({ value, valueTitle, label, description, to, appearance = "plain" }: MetricCardProps) {

  const content = (
    // The number first, then what it counts, then what it means. The icon prop
    // is kept for callers but not drawn: it repeated the label.
    <div className="flex min-w-0 flex-col gap-1">
      <p title={valueTitle} className="text-3xl font-semibold leading-tight tracking-tight tabular-nums text-foreground">
        {value}
      </p>
      <p className="text-sm text-muted-foreground">{label}</p>
      {description && (
        <div className="hidden text-xs tabular-nums text-(--rf-ink-3) sm:block">{description}</div>
      )}
    </div>
  );
  const surfaceClassName = `h-full rounded-xl border border-border px-5 py-4 transition-colors${to ? " hover:bg-accent" : ""}`;
  const inner = appearance === "card"
    ? <Card elevation="low" className={surfaceClassName}>{content}</Card>
    : <div className={surfaceClassName}>{content}</div>;

  if (to) {
    return (
      <Link to={to} className="block h-full rounded-xl text-inherit no-underline focus-visible:outline-ring">
        {inner}
      </Link>
    );
  }

  return inner;
}
