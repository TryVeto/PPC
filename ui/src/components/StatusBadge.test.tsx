import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExternalObjectStatusIcon } from "./ExternalObjectStatusIcon";
import { RunningStatus } from "./StatusBadge";

describe("running status", () => {
  it("uses a steady teal label distinct from Open for external objects", () => {
    const running = renderToStaticMarkup(<ExternalObjectStatusIcon category="running" liveness="fresh" />);
    const open = renderToStaticMarkup(<ExternalObjectStatusIcon category="open" liveness="fresh" />);

    expect(running).toContain(">Running</span>");
    expect(running).toContain("text-(--status-agent-running)");
    expect(running).not.toContain("animate-");
    expect(open).toContain("text-(--rf-live)");
    expect(open).not.toContain("text-(--status-agent-running)");
  });

  it("adds motion for the watched run only and leaves the dot and label in place", () => {
    const watching = renderToStaticMarkup(<RunningStatus watching />);

    expect(watching).toContain("rounded-full bg-current");
    expect(watching).toContain(">Running</span>");
    expect(watching).toContain("motion-safe:animate-spin");
    expect(renderToStaticMarkup(<RunningStatus />)).not.toContain("animate-");
  });
});
