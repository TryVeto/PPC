// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { channelPaneFromLink, channelPaneKey, readChannelPanes, writeChannelPanes, type ChannelPane } from "./channel-pane-route";

describe("channel pane routes", () => {
  it("restores prefixed file IDs, independent runs, order, and unrelated URL state", () => {
    const ordered = [
      { kind: "task", ref: "PPC-20", detail: "#comment-42" },
      { kind: "file", ref: "document:5ad4a", detail: "764fe" },
      { kind: "session", ref: "PPC-20", detail: "?run=first&agent=designer" },
      { kind: "session", ref: "PPC-20", detail: "?run=second&agent=designer" },
    ] satisfies ChannelPane[];
    const panes = new Map(ordered.map((pane) => [channelPaneKey(pane), pane]));
    const params = writeChannelPanes(new URLSearchParams("from=inbox&name=Product"), panes, "session:PPC-20:first");

    expect([...readChannelPanes(new URLSearchParams(params.toString())).panes.values()]).toEqual(ordered);
    expect(readChannelPanes(params).active).toEqual("session:PPC-20:first");
    expect(params.get("from")).toBe("inbox");
    expect(params.get("name")).toBe("Product");
  });

  it("drops invalid references, focuses a remaining pane, and keeps one copy", () => {
    const params = new URLSearchParams();
    for (const id of ["task:ONE-1", "task:ONE-1", "task:%2Fcompanies", "task:%", "unknown:ONE-2"]) {
      params.append("pane", id);
    }
    params.set("active", "session:ONE-3");
    expect([...readChannelPanes(params).panes.keys()]).toEqual(["task:ONE-1"]);
    expect(readChannelPanes(params).active).toBe("task:ONE-1");
  });

  it("opens compatible links in their owning pane and leaves other companies to the router", () => {
    expect(channelPaneFromLink("/PPC/issues/PPC-20#document-release&viewer=full", "PPC")).toEqual({
      kind: "file", ref: "task-document:PPC-20:release", detail: "#document-release&viewer=full",
    });
    expect(channelPaneFromLink("/PPC/issues/PPC-20?attachmentId=notes", "PPC")).toEqual({
      kind: "file", ref: "task-attachment:PPC-20:notes",
    });
    expect(channelPaneFromLink("/PPC/channels/t/t1?c=reply1", "PPC")).toEqual({
      kind: "thread", ref: "t1", detail: "reply1",
    });
    expect(channelPaneFromLink("/OTHER/issues/PPC-20", "PPC")).toBeNull();
    expect(channelPaneFromLink("https://example.invalid/PPC/issues/PPC-20", "PPC")).toBeNull();
  });
});
