// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";
import { Home } from "./Home";

const mocks = vi.hoisted(() => ({
  companyId: "company-a",
  create: vi.fn(),
  toast: vi.fn(),
  setBreadcrumbs: vi.fn(),
}));

vi.mock("../api/issues", () => ({ issuesApi: { create: mocks.create } }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: mocks.companyId,
    companies: [{ id: "company-a", issuePrefix: "VET" }],
  }),
}));
vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mocks.setBreadcrumbs }),
}));
vi.mock("../context/DialogContext", () => ({ useDialogActions: () => ({}) }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: mocks.toast }) }));
vi.mock("../hooks/useAgentlessOnboardingAutoOpen", () => ({ useAgentlessOnboardingAutoOpen: () => {} }));
vi.mock("../components/primary-agent/PrimaryAgentPresentation", () => ({
  usePrimaryAgentPresentation: () => null,
}));
vi.mock("../components/dashboard/NowPanel", () => ({ NeedsYouPanel: () => null }));
vi.mock("@/lib/router", () => ({ useLocation: () => ({ key: "home" }) }));
vi.mock("../components/InlineEntitySelector", () => ({
  InlineEntitySelector: ({ value, options, onChange, triggerTestId }: {
    value: string;
    options: { id: string; label: string }[];
    onChange: (id: string) => void;
    triggerTestId: string;
  }) => (
    <select data-testid={triggerTestId} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">None</option>
      {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select>
  ),
}));

let client: QueryClient;
let root: Root;
let host: HTMLDivElement;

function renderHome() {
  root.render(<QueryClientProvider client={client}><Home /></QueryClientProvider>);
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.companyId = "company-a";
  mocks.toast.mockReset();
  mocks.create.mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
  localStorage.clear();
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "account-a" } });
  for (const companyId of ["company-a", "company-b"]) {
    client.setQueryData(queryKeys.agents.list(companyId), [
      { id: "engineer-a", name: "Engineer A", role: "engineer", status: "idle" },
      { id: "engineer-b", name: "Engineer B", role: "engineer", status: "idle" },
    ]);
    client.setQueryData(queryKeys.projects.list(companyId, { includeArchived: true }), [
      { id: "project-a", name: "Project A" },
      { id: "project-b", name: "Project B" },
    ]);
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => renderHome());
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  vi.unstubAllGlobals();
});

function titleInput() {
  return host.querySelector<HTMLInputElement>('input[aria-label="Task name"]')!;
}

async function typeTitle(value: string) {
  await act(async () => {
    const input = titleInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pick(kind: "agent" | "project", value: string) {
  await act(async () => {
    const select = host.querySelector<HTMLSelectElement>(`[data-testid="home-composer-${kind}"]`)!;
    select.value = value;
    expect(select.value).toBe(value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function submit() {
  const toastCount = mocks.toast.mock.calls.length;
  await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  await act(async () => {
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(toastCount + 1));
  });
}

function submittedKeys(): string[] {
  return mocks.create.mock.calls.map(([, body]) => body.idempotencyKey);
}

it("recovers the accepted task after a lost response without creating a duplicate", async () => {
  const accepted = new Map<string, { id: string }>();
  mocks.create.mockImplementation(async (_companyId, { idempotencyKey }) => {
    let issue = accepted.get(idempotencyKey);
    if (!issue) {
      issue = { id: `issue-${accepted.size + 1}` };
      accepted.set(idempotencyKey, issue);
    }
    if (mocks.create.mock.calls.length === 1) throw new TypeError("Response lost after acceptance");
    return issue;
  });
  await typeTitle("Follow up");
  await pick("project", "project-a");
  await submit();
  expect(titleInput().value).toBe("Follow up");
  await typeTitle(" Follow up ");
  await submit();
  expect(new Set(submittedKeys()).size).toBe(1);
  expect(mocks.create.mock.calls[1]).toEqual(mocks.create.mock.calls[0]);
  expect(accepted.size).toBe(1);
  expect(mocks.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Created issue-1" }));
  expect(titleInput().value).toBe("");

  await typeTitle("Follow up");
  await submit();
  expect(accepted.size).toBe(2);
  expect(submittedKeys()[2]).not.toBe(submittedKeys()[0]);
});

it("confirms the assignment and keeps the task link when creation returns before any run starts", async () => {
  mocks.create.mockResolvedValue({ id: "issue-1", identifier: "VET-1", assigneeAgentId: "engineer-a" });
  await typeTitle("Follow up");
  await submit();

  expect(mocks.toast).toHaveBeenLastCalledWith({
    title: "Created VET-1",
    body: "Assigned to Engineer A",
    tone: "success",
    action: { label: "Open VET-1", href: "/VET/issues/VET-1" },
  });
});

it.each(["title", "agent", "project", "clear", "escape"] as const)(
  "starts a new intent after an explicit %s change even if the original values are restored",
  async (kind) => {
    await typeTitle("Follow up");
    await pick("project", "project-a");
    await submit();
    if (kind === "title") {
      await typeTitle("Different draft");
    } else if (kind === "agent") {
      await pick("agent", "engineer-b");
      await pick("agent", "engineer-a");
    } else if (kind === "project") {
      await pick("project", "project-b");
      await pick("project", "project-a");
    } else if (kind === "clear") {
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Clear"]')!.click());
    } else {
      await act(async () => titleInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    }
    await typeTitle("Follow up");
    await submit();
    expect(new Set(submittedKeys()).size).toBe(2);
  },
);

it.each(["company", "account"] as const)("does not carry a failed draft or key to another %s", async (boundary) => {
  await typeTitle("Follow up");
  await submit();
  await act(async () => {
    if (boundary === "company") mocks.companyId = "company-b";
    else client.setQueryData(queryKeys.auth.session, { user: { id: "account-b" } });
    renderHome();
  });
  expect(titleInput().value).toBe("");
  await typeTitle("Follow up");
  await submit();
  expect(new Set(submittedKeys()).size).toBe(2);
});
