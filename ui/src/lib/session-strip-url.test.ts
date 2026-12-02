import { describe, expect, it } from "vitest";
import { closeSessionStripPane, matchSessionStripPath, openSessionStripPane, readSessionStrip, sessionStripHref, sessionStripRowHref } from "./session-strip-url";

describe("session strip URL", () => {
  it("reopens an existing session in place and deduplicates known aliases", () => {
    const state = readSessionStrip("?pane=PAP-7&pane=task-uuid&pane=PAP-9", "pap-7",
      (id) => id === "task-uuid" || id === "pap-7" ? "PAP-7" : id);
    expect(state).toEqual({ ids: ["PAP-7", "PAP-9"], active: "PAP-7" });
    expect(openSessionStripPane(state, "PAP-9")).toEqual({ ids: state.ids, active: "PAP-9" });
  });

  it("round-trips an uncapped order, preserving unrelated query parameters", () => {
    const ids = ["PAP-1", "PAP-6", "draft:one", "PAP-2", "PAP-4"];
    const link = new URL(sessionStripHref("?filter=flagged&view=board&attachmentId=result", { ids, active: "PAP-4" }), "https://fixture.example");
    expect(link.pathname).toBe("/sessions/PAP-4");
    expect(link.searchParams.get("filter")).toBe("flagged");
    expect(link.searchParams.get("attachmentId")).toBe("result");
    expect(link.searchParams.has("view")).toBe(false);
    expect(readSessionStrip(link.search, "PAP-4")).toEqual({ ids, active: "PAP-4" });
  });

  it("builds row links from the ordered URL state and parses only Sessions paths", () => {
    const ids = ["PAP-1", "PAP-2"];
    const search = "?view=board&filter=in_progress";
    const link = sessionStripRowHref(search, ids);
    for (const id of ["PAP-1", "PAP-3"]) {
      expect(link(id)).toBe(sessionStripHref(search, openSessionStripPane({ ids, active: "PAP-2" }, id)));
    }
    expect(matchSessionStripPath("/PAP/sessions/PAP%2D3")).toEqual({ base: "/PAP/sessions", ref: "PAP-3" });
    expect(matchSessionStripPath("/sessions")).toEqual({ base: "/sessions", ref: null });
    expect(matchSessionStripPath("/PAP/projects/sessions/PAP-3")).toBeNull();
  });

  it("keeps a blank pane on the Sessions index and closes toward its neighbor", () => {
    const href = sessionStripHref("", { ids: ["PAP-1", "draft:one", "PAP-2"], active: "draft:one" });
    const { pathname, search } = new URL(href, "https://fixture.example");
    expect(pathname).toBe("/sessions");
    const state = readSessionStrip(search, null);
    expect(state.active).toBe("draft:one");
    expect(closeSessionStripPane(state, "PAP-2").active).toBe("draft:one");
    expect(closeSessionStripPane(state, "draft:one")).toEqual({ ids: ["PAP-1", "PAP-2"], active: "PAP-1" });
    expect(readSessionStrip(new URL(sessionStripHref(search, { ...state, active: null }), "https://fixture.example").search, null))
      .toEqual({ ids: state.ids, active: null });
  });
});
