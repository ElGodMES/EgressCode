import type { ThreadId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";

import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

export const fetchEnvironmentThreadUsage = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadUsage",
)(function* (input: { readonly threadId: ThreadId }) {
  const params = { threadId: input.threadId };
  return yield* executeConnectedEnvironmentHttpRequest({
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadUsage({ params }),
    timeoutMs: 60_000,
    request: ({ client, headers }) =>
      client.threadUsage({ params, headers: withOrchestrationProtocolHeader(headers) }),
  });
});
