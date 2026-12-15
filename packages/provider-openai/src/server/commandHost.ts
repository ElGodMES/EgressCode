import type { ProviderInstanceId, RunAttemptId, RunId, ThreadId } from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OPENAI_COMMAND_DEFAULT_TIMEOUT_MS = 30_000;
export const OPENAI_COMMAND_MAX_TIMEOUT_MS = 120_000;
export const OPENAI_COMMAND_MIN_OUTPUT_BYTES = 1024;
export const OPENAI_COMMAND_DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
export const OPENAI_COMMAND_MAX_OUTPUT_BYTES = 512 * 1024;

export const OpenAICommandErrorCode = Schema.Literals([
  "unauthorized",
  "forbidden_context",
  "consent_required",
  "invalid_command",
  "invalid_cwd",
  "stale_attempt",
  "credential_mismatch",
  "spawn_failed",
  "timeout",
  "aborted",
  "host_unavailable",
]);
export type OpenAICommandErrorCode = typeof OpenAICommandErrorCode.Type;

export class OpenAICommandError extends Schema.TaggedError<
  OpenAICommandError,
  { readonly brand: unique symbol }
>()("OpenAICommandError", {
  code: OpenAICommandErrorCode,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface OpenAICommandRunInput {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly mcpAuthorizationHeader: string;
  readonly mcpProviderSessionId: string;
  readonly explicitOneShotConsent: boolean;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
}

export interface OpenAICommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly resolvedCwd: string;
}

export interface OpenAICommandHostService {
  readonly run: (
    input: OpenAICommandRunInput,
    onOutput?: (chunk: string) => void,
  ) => Effect.Effect<OpenAICommandResult, OpenAICommandError>;
}

export class OpenAICommandHost extends Context.Service<
  OpenAICommandHost,
  OpenAICommandHostService
>()("@egresscode/provider-openai/server/commandHost/OpenAICommandHost") {}

const POSIX_SAFE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "NO_COLOR",
  "CI",
]);

const WIN32_SAFE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "SYSTEMDRIVE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "TEMP",
  "TMP",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "NO_COLOR",
  "CI",
]);

/**
 * Construct an explicit clean child environment from an OS-minimal allowlist so host API keys,
 * Codex/OpenAI tokens, cloud credentials, and MCP bearer secrets are never inherited.
 */
export function buildCleanCommandEnvironment(
  platform: NodeJS.Platform,
  hostEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const allowlist = platform === "win32" ? WIN32_SAFE_ENV_KEYS : POSIX_SAFE_ENV_KEYS;
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue;
    const lookupKey = platform === "win32" ? key.toUpperCase() : key;
    if (!allowlist.has(lookupKey)) continue;
    clean[platform === "win32" && lookupKey === "PATH" ? "PATH" : key] = value;
  }
  return clean;
}
