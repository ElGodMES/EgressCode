import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const runtimeRule = createOxlintRuleHarness("eccode/no-silent-orchestrator-recovery", {
  filename: "apps/server/src/mcp/OrchestratorTaskService.ts",
});

const testFileRule = createOxlintRuleHarness("eccode/no-silent-orchestrator-recovery", {
  filename: "apps/server/src/mcp/OrchestratorTaskService.test.ts",
});

describe("eccode/no-silent-orchestrator-recovery", () => {
  runtimeRule.valid(
    "allows recoverOptionalMcpOperation",
    `
      import * as Effect from "effect/Effect";
      import { recoverOptionalMcpOperation } from "./OrchestratorOperationRecovery.ts";

      export const readOptional = (effect: Effect.Effect<string, Error>) =>
        effect.pipe(
          recoverOptionalMcpOperation({
            operation: "read",
            category: "thread_read",
            remediation: "Retry the read.",
          }),
        );
    `,
  );

  runtimeRule.valid(
    "allows explicit interrupt-preserving cause recovery with logging",
    `
      import * as Cause from "effect/Cause";
      import * as Effect from "effect/Effect";

      export const safeRecover = (effect: Effect.Effect<string, Error>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("degraded", { cause }).pipe(Effect.as(undefined)),
          ),
        );
    `,
  );

  runtimeRule.valid(
    "allows typed fallback values when not swallowing to undefined/void",
    `
      import * as Effect from "effect/Effect";

      export const readFlags = (effect: Effect.Effect<boolean, Error>) =>
        effect.pipe(Effect.catchCause(() => Effect.succeed(false)));
    `,
  );

  testFileRule.valid(
    "skips test files",
    `
      import * as Effect from "effect/Effect";

      export const helper = (effect: Effect.Effect<string, Error>) =>
        effect.pipe(Effect.catchCause(() => Effect.undefined));
    `,
  );

  runtimeRule.invalid(
    "reports Effect.catchCause returning Effect.undefined",
    `
      import * as Effect from "effect/Effect";

      export const readOptional = (effect: Effect.Effect<string, Error>) =>
        effect.pipe(Effect.catchCause(() => Effect.undefined));
    `,
    (output) => {
      assert.match(output, /recoverOptionalMcpOperation/);
    },
  );

  runtimeRule.invalid(
    "reports Effect.catchCause returning Effect.succeed(undefined) with block body",
    `
      import * as Effect from "effect/Effect";

      export const readOptional = (effect: Effect.Effect<string, Error>) =>
        effect.pipe(
          Effect.catchCause((_cause) => {
            return Effect.succeed(undefined);
          }),
        );
    `,
    (output) => {
      assert.match(output, /recoverOptionalMcpOperation/);
    },
  );

  runtimeRule.invalid(
    "reports Effect.catch and Effect.catchDefect returning Effect.undefined",
    `
      import * as Effect from "effect/Effect";

      export const readOptional = (effect: Effect.Effect<string, Error>) =>
        effect.pipe(
          Effect.catch(() => Effect.undefined),
          Effect.catchDefect(() => Effect.void),
        );
    `,
    (output) => {
      assert.match(output, /recoverOptionalMcpOperation/);
    },
  );

  runtimeRule.invalid(
    "reports data-first Effect.catchCause and Effect.catchAll returning silent undefined",
    `
      import * as Effect from "effect/Effect";

      export const a = (effect: Effect.Effect<string, Error>) =>
        Effect.catchCause(effect, () => Effect.undefined);

      export const b = (effect: Effect.Effect<string, Error>) =>
        effect.pipe(Effect.catchAll(() => Effect.succeed(undefined)));
    `,
    (output) => {
      assert.match(output, /recoverOptionalMcpOperation/);
    },
  );

  runtimeRule.invalid(
    "reports named catchCause import from effect/Effect returning silent undefined",
    `
      import { catchCause, undefined as effectUndefined } from "effect/Effect";

      export const readOptional = (effect: { pipe: (fn: unknown) => unknown }) =>
        effect.pipe(catchCause(() => effectUndefined));
    `,
    (output) => {
      assert.match(output, /recoverOptionalMcpOperation/);
    },
  );
});
