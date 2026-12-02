// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RunnerGoalListItem } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunnerGoalsList } from "./RunnerGoalsList";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { issuePrefix: "PPC" } }),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(goals: RunnerGoalListItem[]) {
  act(() => root.render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter><RunnerGoalsList goals={goals} /></MemoryRouter>
    </QueryClientProvider>,
  ));
}

it("shows the task-chat command when there are no runner goals", () => {
  render([]);
  expect(host.textContent).toContain("Type /goal <what you want done> in any task chat.");
  expect(host.querySelector("section")).toBeNull();
});

it("shows populated groups in order and opens Done on demand", () => {
  const running: RunnerGoalListItem = {
    objective: "Build the report", status: "active", group: "running",
    issue: { id: "task-1", identifier: "PPC-1", title: "Report", status: "in_progress" },
    agent: { id: "agent-1", name: "Researcher" },
    lastReason: null, tokensUsed: 500, tokenBudget: 900, iterations: 2, elapsedSeconds: 90,
    createdAt: null, updatedAt: null, completedAt: null, workingNow: true,
  };
  render([
    running,
    { ...running, issue: { ...running.issue, id: "task-2" }, objective: "Finished work", group: "done", status: "complete" },
    { ...running, issue: { ...running.issue, id: "task-3" }, objective: "Blocked work", group: "needs_you", status: "blocked" },
  ]);

  expect(Array.from(host.querySelectorAll("section"), (section) => section.getAttribute("aria-label")))
    .toEqual(["Needs you", "Running", "Done"]);
  expect(host.querySelector('section[aria-label="Running"] a')?.getAttribute("href")).toBe("/PPC/issues/PPC-1");
  expect(host.textContent).toContain("1m 30s · 2 iterations");
  expect(host.textContent).toContain("500 / 900 tokens");
  expect(host.textContent).not.toContain("Finished work");
  const toggle = host.querySelector('section[aria-label="Done"] button') as HTMLButtonElement;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  act(() => toggle.click());
  expect(host.textContent).toContain("Finished work");
});
