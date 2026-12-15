import type {
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OpenAIProviderHostErrorCode = Schema.Literals([
  "thread_not_found",
  "lineage_unavailable",
  "host_unavailable",
]);
export type OpenAIProviderHostErrorCode = typeof OpenAIProviderHostErrorCode.Type;

export class OpenAIProviderHostError extends Schema.TaggedError<
  OpenAIProviderHostError,
  { readonly brand: unique symbol }
>()("OpenAIProviderHostError", {
  code: OpenAIProviderHostErrorCode,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface OpenAIThreadIdentity {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

export interface OpenAIThreadAuthority {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly deleted: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly worktreePath: string | null;
  readonly isSubagent: boolean;
  readonly isLinkedEnvironment: boolean;
  readonly isIsolatedWorkspace: boolean;
  readonly workspaceRoot: string | null;
  readonly delegatedRoles: ReadonlyArray<string>;
  readonly isIndependentReviewer: boolean;
}

export interface OpenAIManagedFetch {
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly close: () => Promise<void>;
}

export interface OpenAIProviderHostService {
  readonly resolveThreadIdentity: (
    threadId: ThreadId,
  ) => Effect.Effect<OpenAIThreadIdentity, OpenAIProviderHostError>;
  readonly resolveThreadAuthority: (
    threadId: ThreadId,
  ) => Effect.Effect<OpenAIThreadAuthority, OpenAIProviderHostError>;
  /**
   * Allocates a managed long-timeout HTTP fetch for MCP calls (15m headers, no body timeout).
   * Callers must invoke `close()` on scope exit.
   */
  readonly createLongTimeoutMcpFetch?: (() => OpenAIManagedFetch) | undefined;
}

export class OpenAIProviderHost extends Context.Service<
  OpenAIProviderHost,
  OpenAIProviderHostService
>()("@egresscode/provider-openai/server/providerHost/OpenAIProviderHost") {}
