import type { Agent } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { defaultHomeAgentId, firstName, greetingFor, homeTaskCreatedToast } from "./Home";

const agent = (fields: Partial<Agent>) => ({ status: "idle", role: "engineer", ...fields }) as Agent;

describe("home greeting", () => {
  it("follows the local clock", () => {
    expect(greetingFor(new Date(2026, 11, 1, 9, 57))).toBe("Good morning");
    expect(greetingFor(new Date(2026, 11, 1, 12, 0))).toBe("Good afternoon");
    expect(greetingFor(new Date(2026, 11, 1, 18, 0))).toBe("Good evening");
  });

  it("uses the first name, and none for the local board placeholder", () => {
    expect(firstName("Sebastian Heyneman")).toBe("Sebastian");
    expect(firstName("  ")).toBeNull();
    expect(firstName("Board")).toBeNull();
    expect(firstName(undefined)).toBeNull();
  });
});

describe("home default agent", () => {
  const agents = [
    agent({ id: "eng" }),
    agent({ id: "ceo", role: "ceo" }),
    agent({ id: "gone", status: "terminated" }),
    agent({ id: "primary" }),
  ];

  it("prefers the agent last assigned in this company, if it can still take work", () => {
    expect(defaultHomeAgentId(agents, ["user:u1", "agent:gone", "agent:eng"], "primary")).toBe("eng");
  });

  it("falls back to the primary agent, then the CEO, then the first agent", () => {
    expect(defaultHomeAgentId(agents, [], "primary")).toBe("primary");
    expect(defaultHomeAgentId(agents, [], null)).toBe("ceo");
    expect(defaultHomeAgentId([agent({ id: "only" })], [], null)).toBe("only");
    expect(defaultHomeAgentId([], [], null)).toBe("");
  });
});

describe("home task creation confirmation", () => {
  const task = { id: "task-id", identifier: "DEMO-42", status: "todo" as const, executionRunId: null };

  it("confirms assignment and links to the task when the first run has not started", () => {
    expect(homeTaskCreatedToast({ ...task, assigneeAgentId: "agent-id" }, "DEMO")).toEqual({
      title: "Created DEMO-42 and assigned it",
      tone: "success",
      action: { label: "Open DEMO-42", href: "/DEMO/issues/DEMO-42" },
    });
  });

  it("confirms creation when no agent was assigned", () => {
    expect(homeTaskCreatedToast({ ...task, assigneeAgentId: null }, "DEMO").title).toBe("Created DEMO-42");
  });
});
