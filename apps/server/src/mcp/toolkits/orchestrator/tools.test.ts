import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { OrchestratorToolkit } from "./tools.ts";

// Oversized page sizes clamp on decode, so the schema has no `maximum`; Codex also drops
// bounds from its TypeScript view. The description is the only place a model sees a limit.
it("states ec_thread_read and delegate_task limits in the parameter descriptions", () => {
  const threadReadSchema = Tool.getJsonSchema(OrchestratorToolkit.tools.ec_thread_read) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };
  const limits = { limit: "100", runLimit: "50", maxCharsPerItem: "20000" };
  for (const [name, maximum] of Object.entries(limits)) {
    expect(threadReadSchema.properties[name]?.description, name).toContain(maximum);
  }

  const delegateTaskSchema = Tool.getJsonSchema(OrchestratorToolkit.tools.delegate_task) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };
  expect(delegateTaskSchema.properties.timeoutMs?.description).toBe(
    "Mode 'wait' only. At most 300 s. Timeout keeps child running.",
  );
});

it("refuses a ec_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.ec_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});
