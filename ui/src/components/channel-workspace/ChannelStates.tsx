import { ApiError } from "@/api/api-error";
import { Button } from "@/components/ui/button";

export function ChannelSkeleton({ label = "Loading conversation" }: { label?: string }) {
  return <div role="status" aria-label={label} className="flex flex-col gap-3 p-4">
    <div aria-hidden className="h-3 w-2/5 rounded bg-(--channels-first-line)" />
    <div aria-hidden className="h-3 w-4/5 rounded bg-(--channels-first-line)" />
    <div aria-hidden className="h-3 w-3/5 rounded bg-(--channels-first-line)" />
  </div>;
}

export function ChannelLoadError({ label, error, retry }: { label: string; error: unknown; retry: () => void }) {
  if (error instanceof ApiError) {
    if (error.status === 403) return <p role="status" className="channel-notice">You don’t have access to {label}.</p>;
    if (error.status === 404) return <p role="status" className="channel-notice">{label} is unavailable.</p>;
  }
  return <div role="alert" className="channel-notice flex items-center gap-2">
    <span>Couldn’t load {label}.</span>
    <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
  </div>;
}

export function ChannelStatus({ tone, children }: {
  tone?: "needs-you" | "running" | "done" | "failed";
  children: React.ReactNode;
}) {
  return <span data-tone={tone} className="channel-status">
    {tone && <span aria-hidden className={tone === "running" ? "motion-safe:animate-pulse" : undefined} />}
    {children}
  </span>;
}
