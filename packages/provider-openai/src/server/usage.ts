import type {
  ProviderUsageReader,
  ProviderUsageScan,
} from "@egresscode/provider-core/server/usage";
import * as Effect from "effect/Effect";

import type { OpenAISettings } from "../settings.ts";
import { OpenAIAccounting } from "./accounting.ts";

export type OpenAIUsageReaderEnv = OpenAIAccounting;

export const openAIUsageReader: ProviderUsageReader<OpenAISettings, OpenAIUsageReaderEnv> = {
  kind: "scan",
  provider: "openai",
  scan: Effect.fn("OpenAIUsage.scan")(function* (input) {
    const accounting = yield* OpenAIAccounting;
    return yield* accounting.scan(input).pipe(
      Effect.orElseSucceed((): ReadonlyArray<ProviderUsageScan> => [
        {
          dir: "accounting:openai",
          volumeId: "accounting:openai",
          files: [],
          status: "partial",
          message: "Persisted OpenAI API accounting usage could not be read.",
        },
      ]),
    );
  }),
};
