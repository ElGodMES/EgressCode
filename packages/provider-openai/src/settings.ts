// Shared with the client settings form; keep schema code browser-safe.
import { makeProviderSettingsSchema, TrimmedString } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OpenAISettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    organizationId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Organization ID",
        description: "Optional OpenAI organization ID (org-...) sent with direct API requests.",
        providerSettingsForm: {
          placeholder: "org-...",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    projectId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Project ID",
        description: "Optional OpenAI project ID (proj_...) sent with direct API requests.",
        providerSettingsForm: {
          placeholder: "proj_...",
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: ["organizationId", "projectId"],
  },
);
export type OpenAISettings = typeof OpenAISettings.Type;
