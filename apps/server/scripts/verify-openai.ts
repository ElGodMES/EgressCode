#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- Lead-only CLI reads a one-use local secret file and manages disposable temp state.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@egresscode/shared/HostProcess";
import type {
  OpenAIConnectionTarget,
  OpenAISdkTestTransport,
} from "@egresscode/provider-openai/server";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  classifyReadProofError,
  OpenAIReadProofGuardError,
  READ_PROOF_MODEL_ID,
  resolveReadProofAggregateCapMicroUsd,
  runIsolatedOpenAIAuthCheck,
  runIsolatedOpenAIReadProof,
  type OpenAIAuthCheckResult,
  type OpenAIReadProofResult,
} from "../src/orchestration-v2/testkit/OpenAIWorkflow.ts";

export const LIVE_VERIFY_OPT_IN_ENV = "EC_OPENAI_LIVE_VERIFY" as const;
export const LIVE_VERIFY_KEY_FILE_ENV = "EC_OPENAI_API_KEY_FILE" as const;
export const LIVE_VERIFY_ORG_ID_ENV = "EC_OPENAI_ORGANIZATION_ID" as const;
export const LIVE_VERIFY_PROJECT_ID_ENV = "EC_OPENAI_PROJECT_ID" as const;
export const LIVE_VERIFY_MAX_USD_ENV = "EC_OPENAI_VERIFY_MAX_USD" as const;
export const LIVE_VERIFY_AUTH_ONLY_ENV = "EC_OPENAI_VERIFY_AUTH_ONLY" as const;

const FORBIDDEN_AMBIENT_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ADMIN_KEY",
  "OPENAI_WEBHOOK_SECRET",
  "OPENAI_CUSTOM_HEADERS",
] as const;

// Strict single-line OpenAI API key format (excludes admin keys, prose, JSON, .env, whitespace).
const STRICT_OPENAI_API_KEY_PATTERN = /^sk-(?!admin-)[A-Za-z0-9_-]{20,512}$/;

const DEFAULT_REPOSITORY_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

export function resolveDefaultRepositoryRoot(): string {
  return DEFAULT_REPOSITORY_ROOT;
}

export type VerifyOpenAICliSummary =
  | ({
      readonly outcome: "passed";
      readonly model: typeof READ_PROOF_MODEL_ID;
    } & Omit<OpenAIReadProofResult, "outcome">)
  | OpenAIAuthCheckResult
  | {
      readonly outcome: "failed";
      readonly reasonCode: string;
      readonly message: string;
    };

export interface RunVerifyOpenAICliOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly argv?: ReadonlyArray<string> | undefined;
  readonly projectRoot?: string | undefined;
  readonly tempBaseDir?: string | undefined;
  readonly writeLine?: ((line: string) => void) | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  /** Test-only loopback or offline stub transport; CLI main never passes this. */
  readonly fixtureTransport?: OpenAISdkTestTransport | undefined;
  readonly fixedMarkerHex?: string | undefined;
  readonly aggregateCapMicroUsd?: number | undefined;
  /** Test-only platform override to exercise POSIX mode enforcement offline; CLI main never passes this. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Test-only unlink override to exercise abort-on-unlink-failure offline; CLI main never passes this. */
  readonly unlinkKeyFile?: ((filePath: string) => Promise<void>) | undefined;
}

function normalizePathForContainment(value: string, platform: NodeJS.Platform): string {
  let resolved = NodePath.resolve(value);
  if (platform === "win32") {
    if (resolved.startsWith("\\\\?\\") && !resolved.startsWith("\\\\?\\UNC\\")) {
      resolved = resolved.slice(4);
    }
    resolved = resolved.toLowerCase();
  }
  return resolved;
}

function isPathInside(
  parentDir: string,
  candidatePath: string,
  platform: NodeJS.Platform,
): boolean {
  const parent = normalizePathForContainment(parentDir, platform);
  const candidate = normalizePathForContainment(candidatePath, platform);
  if (candidate === parent) return true;
  const rel = NodePath.relative(parent, candidate);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(rel)
  );
}

function resolveInterruptedExitCode(signal: AbortSignal | undefined): number {
  return signal?.reason === "SIGTERM" ? 143 : 130;
}

function sameFileIdentity(
  left: { readonly dev: bigint; readonly ino: bigint; readonly size: bigint },
  right: { readonly dev: bigint; readonly ino: bigint; readonly size: bigint },
): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

async function consumeOneUseKeyFile(input: {
  readonly rawPath: string | undefined;
  readonly projectRoot: string;
  readonly platform: NodeJS.Platform;
  readonly abortSignal?: AbortSignal | undefined;
  readonly unlinkKeyFile?: ((filePath: string) => Promise<void>) | undefined;
}): Promise<string> {
  const trimmedPath = input.rawPath?.trim() ?? "";
  if (trimmedPath.length === 0) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "missing_key_file_env",
      detail: `Set ${LIVE_VERIFY_KEY_FILE_ENV} to a one-use private file outside the project.`,
    });
  }
  if (trimmedPath.includes("\0")) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "invalid_key_file_path",
      detail: `${LIVE_VERIFY_KEY_FILE_ENV} contains invalid path characters.`,
    });
  }
  if (!NodePath.isAbsolute(trimmedPath)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "relative_key_file_path",
      detail: `${LIVE_VERIFY_KEY_FILE_ENV} must be an absolute file path outside the project.`,
    });
  }

  let realProjectRoot: string;
  try {
    realProjectRoot = await NodeFSP.realpath(input.projectRoot);
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "project_root_unresolvable",
      detail: "Repository root could not be resolved.",
    });
  }

  const resolvedPath = NodePath.resolve(trimmedPath);
  if (
    isPathInside(input.projectRoot, resolvedPath, input.platform) ||
    isPathInside(realProjectRoot, resolvedPath, input.platform)
  ) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_inside_project",
      detail: "Secret key file must be located outside the repository.",
    });
  }

  let preStat: NodeFS.BigIntStats;
  try {
    preStat = await NodeFSP.lstat(resolvedPath, { bigint: true });
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_unreadable",
      detail: "One-use secret key file could not be accessed.",
    });
  }

  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_not_regular_file",
      detail: "One-use secret key file must be a regular non-symlink file.",
    });
  }

  if (preStat.nlink !== 1n) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_hardlink_rejected",
      detail: "One-use secret key file must not have multiple hard links.",
    });
  }

  let realKeyPath: string;
  try {
    realKeyPath = await NodeFSP.realpath(resolvedPath);
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_unreadable",
      detail: "One-use secret key file could not be resolved.",
    });
  }

  if (isPathInside(realProjectRoot, realKeyPath, input.platform)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_inside_project",
      detail: "Resolved secret key file must be located outside the repository.",
    });
  }

  let realStat: NodeFS.BigIntStats;
  try {
    realStat = await NodeFSP.lstat(realKeyPath, { bigint: true });
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_unreadable",
      detail: "Resolved one-use secret key file could not be accessed.",
    });
  }

  if (realStat.isSymbolicLink() || !realStat.isFile()) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_not_regular_file",
      detail: "Resolved secret key file must be a regular non-symlink file.",
    });
  }
  if (realStat.nlink !== 1n) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_hardlink_rejected",
      detail: "Resolved secret key file must not have multiple hard links.",
    });
  }
  if (!sameFileIdentity(preStat, realStat)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_identity_changed",
      detail: "One-use secret key file identity changed during resolution.",
    });
  }

  if (input.platform !== "win32" && (Number(realStat.mode) & 0o077) !== 0) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_permissions_too_broad",
      detail: "One-use secret key file must be owner-only (chmod 600).",
    });
  }

  if (realStat.size === 0n || realStat.size > 4096n) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_invalid_size",
      detail: "One-use secret key file size is outside valid API key bounds.",
    });
  }

  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(realKeyPath, openFlags);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    if (code === "ELOOP") {
      throw new OpenAIReadProofGuardError({
        reasonCode: "key_file_not_regular_file",
        detail: "One-use secret key file must not be a symlink.",
      });
    }
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_unreadable",
      detail: "One-use secret key file could not be opened.",
    });
  }

  let fdStat: NodeFS.BigIntStats;
  let rawContent: string;
  try {
    fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile()) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "key_file_not_regular_file",
        detail: "Opened secret key file is not a regular file.",
      });
    }
    if (fdStat.nlink !== 1n) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "key_file_hardlink_rejected",
        detail: "Opened secret key file must not have multiple hard links.",
      });
    }
    if (!sameFileIdentity(realStat, fdStat)) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "key_file_identity_changed",
        detail: "One-use secret key file identity changed on open.",
      });
    }
    if (input.platform !== "win32" && (Number(fdStat.mode) & 0o077) !== 0) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "key_file_permissions_too_broad",
        detail: "One-use secret key file permissions must be owner-only.",
      });
    }
    if (fdStat.size === 0n || fdStat.size > 4096n) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "key_file_invalid_size",
        detail: "One-use secret key file size is outside valid bounds.",
      });
    }

    const maxReadBytes = 4096;
    const buffer = Buffer.alloc(maxReadBytes + 1);
    let totalBytesRead = 0;
    while (totalBytesRead <= maxReadBytes) {
      const { bytesRead } = await handle.read(
        buffer,
        totalBytesRead,
        buffer.length - totalBytesRead,
        totalBytesRead,
      );
      if (bytesRead === 0) break;
      totalBytesRead += bytesRead;
    }
    if (
      totalBytesRead === 0 ||
      totalBytesRead > maxReadBytes ||
      BigInt(totalBytesRead) !== fdStat.size
    ) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "key_file_identity_changed",
        detail: "One-use secret key file size changed while reading.",
      });
    }
    try {
      rawContent = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, totalBytesRead),
      );
    } catch {
      throw new OpenAIReadProofGuardError({
        reasonCode: "invalid_api_key_format",
        detail: "One-use secret key file was not valid UTF-8.",
      });
    }
  } finally {
    await handle.close().catch(() => undefined);
  }

  const apiKey = rawContent.replace(/\r?\n$/, "");
  if (!STRICT_OPENAI_API_KEY_PATTERN.test(apiKey)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "invalid_api_key_format",
      detail: "One-use secret key file did not contain a valid OpenAI API key.",
    });
  }

  if (input.abortSignal?.aborted) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "interrupted",
      detail: "Read proof was interrupted by signal.",
    });
  }

  // Revalidate path and file identity immediately before unlinking the verified one-use file.
  let postRealPath: string;
  let postStat: NodeFS.BigIntStats;
  try {
    postRealPath = await NodeFSP.realpath(realKeyPath);
    postStat = await NodeFSP.lstat(realKeyPath, { bigint: true });
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_unlink_failed",
      detail: "Failed to revalidate verified one-use secret key file before unlink.",
    });
  }
  if (
    normalizePathForContainment(postRealPath, input.platform) !==
      normalizePathForContainment(realKeyPath, input.platform) ||
    isPathInside(realProjectRoot, postRealPath, input.platform) ||
    postStat.isSymbolicLink() ||
    !postStat.isFile() ||
    postStat.nlink !== 1n ||
    !sameFileIdentity(fdStat, postStat) ||
    postStat.mtimeNs !== fdStat.mtimeNs
  ) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_identity_changed",
      detail: "One-use secret key file changed before unlink.",
    });
  }

  const unlinkFn = input.unlinkKeyFile ?? NodeFSP.unlink;
  try {
    await unlinkFn(realKeyPath);
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_unlink_failed",
      detail: "Failed to unlink verified one-use secret key file before network dispatch.",
    });
  }

  return apiKey;
}

function validateCliEnvironment(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly argv: ReadonlyArray<string>;
  readonly isOfflineFixture: boolean;
  readonly aggregateCapMicroUsd?: number | undefined;
}): {
  readonly target: OpenAIConnectionTarget;
  readonly authOnly: boolean;
  readonly allowUsd1AggregateCap: boolean;
  readonly allowUsd10AggregateCap: boolean;
  readonly aggregateCapMicroUsd: number;
} {
  if (options.argv.length > 0) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "unexpected_cli_arguments",
      detail:
        "Do not pass arguments or secrets on the command line; use environment variables only.",
    });
  }

  for (const forbidden of FORBIDDEN_AMBIENT_ENV_KEYS) {
    const value = options.env[forbidden];
    if (typeof value === "string" && value.trim().length > 0) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "ambient_openai_env_rejected",
        detail: `Ambient ${forbidden} is forbidden; use only ${LIVE_VERIFY_KEY_FILE_ENV}.`,
      });
    }
  }

  if (!options.isOfflineFixture && options.env[LIVE_VERIFY_OPT_IN_ENV] !== "1") {
    throw new OpenAIReadProofGuardError({
      reasonCode: "live_opt_in_required",
      detail: `Set ${LIVE_VERIFY_OPT_IN_ENV}=1 explicitly to run the lead-only live OpenAI check.`,
    });
  }

  const rawAuthOnly = options.env[LIVE_VERIFY_AUTH_ONLY_ENV];
  if (rawAuthOnly !== undefined && rawAuthOnly !== "1") {
    throw new OpenAIReadProofGuardError({
      reasonCode: "invalid_auth_only_env",
      detail: `${LIVE_VERIFY_AUTH_ONLY_ENV} must be unset or set to exactly 1.`,
    });
  }
  const authOnly = rawAuthOnly === "1";

  const rawMaxUsd = options.env[LIVE_VERIFY_MAX_USD_ENV];
  if (rawMaxUsd !== undefined && rawMaxUsd !== "1" && rawMaxUsd !== "10") {
    throw new OpenAIReadProofGuardError({
      reasonCode: "invalid_max_usd_env",
      detail: `${LIVE_VERIFY_MAX_USD_ENV} must be unset or set to exactly 1 or 10.`,
    });
  }
  const allowUsd1AggregateCap = rawMaxUsd === "1";
  const allowUsd10AggregateCap = rawMaxUsd === "10";
  const aggregateCapMicroUsd = resolveReadProofAggregateCapMicroUsd({
    aggregateCapMicroUsd: options.aggregateCapMicroUsd,
    allowUsd1AggregateCap,
    allowUsd10AggregateCap,
  });

  const orgId = options.env[LIVE_VERIFY_ORG_ID_ENV]?.trim();
  const projectId = options.env[LIVE_VERIFY_PROJECT_ID_ENV]?.trim();
  return {
    target: {
      ...(orgId ? { organizationId: orgId } : {}),
      ...(projectId ? { projectId } : {}),
    },
    authOnly,
    allowUsd1AggregateCap,
    allowUsd10AggregateCap,
    aggregateCapMicroUsd,
  };
}

export async function runVerifyOpenAICli(options: RunVerifyOpenAICliOptions = {}): Promise<{
  readonly exitCode: number;
  readonly summary: VerifyOpenAICliSummary;
}> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const projectRoot = options.projectRoot ?? DEFAULT_REPOSITORY_ROOT;
  const writeLine = options.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
  const isOfflineFixture = options.fixtureTransport !== undefined;
  const platform = options.platform ?? Effect.runSync(HostProcess.Platform);
  const abortSignal = options.abortSignal;

  let disposableRoot: string | null = null;

  try {
    if (abortSignal?.aborted) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "interrupted",
        detail: "Read proof was interrupted by signal.",
      });
    }

    const {
      target,
      authOnly,
      allowUsd1AggregateCap,
      allowUsd10AggregateCap,
      aggregateCapMicroUsd,
    } = validateCliEnvironment({
      env,
      argv,
      isOfflineFixture,
      aggregateCapMicroUsd: options.aggregateCapMicroUsd,
    });

    const apiKey = await consumeOneUseKeyFile({
      rawPath: env[LIVE_VERIFY_KEY_FILE_ENV],
      projectRoot,
      platform,
      abortSignal,
      unlinkKeyFile: options.unlinkKeyFile,
    });

    if (abortSignal?.aborted) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "interrupted",
        detail: "Read proof was interrupted by signal.",
      });
    }

    if (authOnly) {
      const authExit = await Effect.runPromiseExit(
        runIsolatedOpenAIAuthCheck({
          apiKey,
          target,
          allowLiveHttps: !isOfflineFixture,
          fixtureTransport: options.fixtureTransport,
          abortSignal,
        }),
        abortSignal !== undefined ? { signal: abortSignal } : undefined,
      );

      if (abortSignal?.aborted || Exit.hasInterrupts(authExit)) {
        throw new OpenAIReadProofGuardError({
          reasonCode: "interrupted",
          detail: "Read proof was interrupted by signal.",
        });
      }
      if (Exit.isFailure(authExit)) {
        const errorOption = Cause.findErrorOption(authExit.cause);
        throw errorOption._tag === "Some" ? errorOption.value : Cause.squash(authExit.cause);
      }
      const authResult = authExit.value;
      const summary: VerifyOpenAICliSummary = {
        outcome: "passed",
        mode: authResult.mode,
        discoveredModelCount: authResult.discoveredModelCount,
        generationCount: authResult.generationCount,
      };
      writeLine(JSON.stringify(summary));
      return { exitCode: 0, summary };
    }

    const baseTemp = options.tempBaseDir ?? NodeOS.tmpdir();
    disposableRoot = await NodeFSP.mkdtemp(NodePath.join(baseTemp, "ec-openai-verify-"));
    const stateDir = NodePath.join(disposableRoot, "state");
    const workspaceRoot = NodePath.join(disposableRoot, "workspace");

    const proofExit = await Effect.runPromiseExit(
      Effect.scoped(
        runIsolatedOpenAIReadProof({
          stateDir,
          workspaceRoot,
          apiKey,
          target,
          allowLiveHttps: !isOfflineFixture,
          fixtureTransport: options.fixtureTransport,
          fixedMarkerHex: options.fixedMarkerHex,
          aggregateCapMicroUsd,
          allowUsd1AggregateCap,
          allowUsd10AggregateCap,
          abortSignal,
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
      abortSignal !== undefined ? { signal: abortSignal } : undefined,
    );

    if (abortSignal?.aborted || Exit.hasInterrupts(proofExit)) {
      throw new OpenAIReadProofGuardError({
        reasonCode: "interrupted",
        detail: "Read proof was interrupted by signal.",
      });
    }
    if (Exit.isFailure(proofExit)) {
      const errorOption = Cause.findErrorOption(proofExit.cause);
      throw errorOption._tag === "Some" ? errorOption.value : Cause.squash(proofExit.cause);
    }
    const proof = proofExit.value;

    const summary: VerifyOpenAICliSummary = {
      outcome: "passed",
      model: READ_PROOF_MODEL_ID,
      discoveredModelCount: proof.discoveredModelCount,
      generationCount: proof.generationCount,
      mcpReadCount: proof.mcpReadCount,
      step1CountedInputTokens: proof.step1CountedInputTokens,
      step2CountedInputTokens: proof.step2CountedInputTokens,
      totalInputTokens: proof.totalInputTokens,
      totalOutputTokens: proof.totalOutputTokens,
      conservativeDebitedMicroUsd: proof.conservativeDebitedMicroUsd,
      settledCostMicroUsd: proof.settledCostMicroUsd,
      ledgerCommittedMicroUsd: proof.ledgerCommittedMicroUsd,
      aggregateCapMicroUsd: proof.aggregateCapMicroUsd,
    };
    writeLine(JSON.stringify(summary));
    return { exitCode: 0, summary };
  } catch (cause) {
    const isInterrupted =
      abortSignal?.aborted === true || classifyReadProofError(cause).reasonCode === "interrupted";
    const classified = isInterrupted
      ? classifyReadProofError(
          new OpenAIReadProofGuardError({
            reasonCode: "interrupted",
            detail: "Read proof was interrupted by signal.",
          }),
        )
      : classifyReadProofError(cause);
    const summary: VerifyOpenAICliSummary = {
      outcome: "failed",
      reasonCode: classified.reasonCode,
      message: classified.message,
    };
    writeLine(JSON.stringify(summary));
    return {
      exitCode: isInterrupted ? resolveInterruptedExitCode(abortSignal) : 1,
      summary,
    };
  } finally {
    if (disposableRoot !== null) {
      await NodeFSP.rm(disposableRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 25,
      }).catch(() => undefined);
    }
  }
}

function isMainEntrypoint(): boolean {
  const argPath = process.argv[1];
  if (!argPath) return false;
  try {
    return NodePath.resolve(argPath) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  const controller = new AbortController();
  const onSigint = () => {
    if (!controller.signal.aborted) {
      controller.abort("SIGINT");
    }
  };
  const onSigterm = () => {
    if (!controller.signal.aborted) {
      controller.abort("SIGTERM");
    }
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  void runVerifyOpenAICli({ abortSignal: controller.signal }).then(({ exitCode }) => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.exit(exitCode);
  });
}
