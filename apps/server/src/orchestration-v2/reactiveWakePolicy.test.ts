import { EnvironmentId, NodeId, RunId, ThreadId } from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { reactiveWakeInteractionMode } from "./reactiveWakePolicy.ts";

type WakeThread = Parameters<typeof reactiveWakeInteractionMode>[0];
type WakeMessage = NonNullable<Parameters<typeof reactiveWakeInteractionMode>[1]>;

const rootThread: WakeThread = {
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("root"),
  },
};

const subagentThread: WakeThread = {
  lineage: {
    parentThreadId: ThreadId.make("root"),
    relationshipToParent: "subagent",
    rootThreadId: ThreadId.make("root"),
  },
};

const linkedDelegateThread: WakeThread = {
  ...rootThread,
  delegatedFrom: {
    environmentId: EnvironmentId.make("env-remote"),
    threadId: ThreadId.make("remote-parent"),
    title: "Remote parent",
  },
};

const delegatedCompletion: WakeMessage["delegatedCompletion"] = {
  parentRunId: RunId.make("run-parent"),
  generation: 1,
  taskIds: [NodeId.make("task-1")],
};

const completionWake: WakeMessage = { createdBy: "agent", delegatedCompletion };

const notificationWake = (source: NonNullable<WakeMessage["notification"]>["source"]) =>
  ({
    createdBy: "system",
    notification: { source, outcome: "completed", summary: "Task finished" },
  }) satisfies WakeMessage;

describe("reactiveWakeInteractionMode", () => {
  it("runs a plan root's delegated completion wake in default mode", () => {
    expect(reactiveWakeInteractionMode(rootThread, completionWake, "plan")).toBe("default");
  });

  it("runs a plan root's delegated_task notification wake in default mode", () => {
    const message = notificationWake({ kind: "delegated_task", taskIds: [NodeId.make("task-1")] });
    expect(reactiveWakeInteractionMode(rootThread, message, "plan")).toBe("default");
  });

  it("runs a plan root's background_task notification wake in default mode", () => {
    const message = notificationWake({ kind: "background_task" });
    expect(reactiveWakeInteractionMode(rootThread, message, "plan")).toBe("default");
  });

  it("keeps an input default mode as default", () => {
    expect(reactiveWakeInteractionMode(rootThread, completionWake, "default")).toBe("default");
  });

  it("keeps plan for a local subagent thread", () => {
    expect(reactiveWakeInteractionMode(subagentThread, completionWake, "plan")).toBe("plan");
  });

  it("keeps plan for a thread delegated from a linked environment", () => {
    expect(reactiveWakeInteractionMode(linkedDelegateThread, completionWake, "plan")).toBe("plan");
  });

  it("keeps plan when there is no message", () => {
    expect(reactiveWakeInteractionMode(rootThread, undefined, "plan")).toBe("plan");
  });

  it("keeps plan for a user-created message even when it carries a completion", () => {
    const message: WakeMessage = { createdBy: "user", delegatedCompletion };
    expect(reactiveWakeInteractionMode(rootThread, message, "plan")).toBe("plan");
  });

  it("keeps plan for an agent message without a completion or notification", () => {
    expect(reactiveWakeInteractionMode(rootThread, { createdBy: "agent" }, "plan")).toBe("plan");
  });

  it("keeps plan for notifications of other kinds", () => {
    for (const source of [
      { kind: "monitor" },
      { kind: "system" },
      { kind: "command" },
      { kind: "subagent" },
    ] as const) {
      expect(reactiveWakeInteractionMode(rootThread, notificationWake(source), "plan")).toBe(
        "plan",
      );
    }
  });
});
