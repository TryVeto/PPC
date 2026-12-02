import type { Request, RequestHandler } from "express";
import { captureSlowApiRequest, sentrySlowWarningsEnabled, slowApiRequestThreshold, type SlowApiRequestOutcome } from "../sentry.js";

// Express exposes the concrete mount URL, so only use the fixed API mounts.
const STATIC_API_MOUNTS = new Set([
  "", "/api", "/api/auth", "/api/cloud", "/api/companies", "/api/customer-success/v1",
  "/api/health", "/api/internal/cloud-inference", "/api/liveness", "/api/ready",
]);
const EXCLUDED_ROUTES = new Set([
  "/api/board/chat/stream",
  "/api/plugins/:pluginId/bridge/stream/:channel",
  "/api/heartbeat-runs/:runId/log",
  "/api/workspace-operations/:operationId/log",
  "/api/plugins/:pluginId/logs",
]);
const UNMATCHED_ROUTE = "/api/[unmatched]";
const MIN_PENDING_WARNING_MS = 30_000;

function matchedApiRoute(req: Request): string | undefined {
  const path: unknown = req.route?.path;
  if (typeof path !== "string" || typeof req.baseUrl !== "string") return;
  const mount = req.baseUrl.toLowerCase();
  if (!STATIC_API_MOUNTS.has(mount)) return;
  const pattern = `${mount}${path === "/" && mount ? "" : path}`;
  if (pattern === "/api" || pattern.startsWith("/api/")) return pattern;
}

export const slowApiRequest: RequestHandler = (req, res, next) => {
  if (!sentrySlowWarningsEnabled() || req.headers.upgrade) return next();
  const startedAt = performance.now();
  let routeAtHeaders: string | undefined;
  let reported = false;
  const writeHead = res.writeHead as (...args: unknown[]) => typeof res;
  res.writeHead = function (this: typeof res, ...args: unknown[]) {
    // The router's base URL is still in scope when it writes the response.
    routeAtHeaders = matchedApiRoute(req);
    return writeHead.apply(this, args);
  } as typeof res.writeHead;

  function report(outcome: SlowApiRequestOutcome) {
    if (reported) return;
    // Before headers, Express may still be in admission or an unknown mount.
    // Never use the concrete request URL to identify those requests.
    const routePattern = routeAtHeaders
      ?? (outcome === "finished" ? undefined : matchedApiRoute(req) ?? UNMATCHED_ROUTE);
    if (!routePattern || EXCLUDED_ROUTES.has(routePattern)) return;
    const contentType = String(res.getHeader("Content-Type") ?? "");
    if (/^(text\/event-stream|application\/x-ndjson)\b/i.test(contentType)) return;
    if (String(res.getHeader("Content-Disposition") ?? "").startsWith("attachment")) return;
    reported = true;
    captureSlowApiRequest(req.method, routePattern, performance.now() - startedAt, outcome);
  }

  // Keep completed durations for ordinary slow requests. Report longer waits
  // once while they are still observable, even if the client never gets headers.
  const delay = Math.max(MIN_PENDING_WARNING_MS, Math.floor(slowApiRequestThreshold()) + 1);
  const timer = delay <= 2_147_483_647 ? setTimeout(() => {
    if (!res.writableFinished && !res.destroyed) report("pending");
  }, delay).unref() : undefined;
  res.once("finish", () => {
    clearTimeout(timer);
    report("finished");
  });
  res.once("close", () => {
    clearTimeout(timer);
    if (!res.writableFinished) report("closed");
  });
  next();
};
