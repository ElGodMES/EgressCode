#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- Lead-only CLI reads a one-use local secret file and manages disposable temp state.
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
  runIsolatedOpenAIReadProof,
  type OpenAIReadProofResult,
} from "../src/orchestration-v2/testkit/OpenAIWorkflow.ts";

export const LIVE_VERIFY_OPT_IN_ENV = "EC_OPENAI_LIVE_VERIFY" as const;
export const LIVE_VERIFY_KEY_FILE_ENV = "EC_OPENAI_API_KEY_FILE" as const;
export const LIVE_VERIFY_ORG_ID_ENV = "EC_OPENAI_ORGANIZATION_ID" as const;
export const LIVE_VERIFY_PROJECT_ID_ENV = "EC_OPENAI_PROJECT_ID" as const;

const FORBIDDEN_AMBIENT_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ADMIN_KEY",
  "OPENAI_WEBHOOK_SECRET",
  "OPENAI_CUSTOM_HEADERS",
] as const;

export type VerifyOpenAICliSummary =
  | ({
      readonly outcome: "passed";
      readonly model: typeof READ_PROOF_MODEL_ID;
    } & Omit<OpenAIReadProofResult, "outcome">)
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
  /** Test-only loopback fixture injection; CLI main never passes this. */
  readonly fixtureTransport?: OpenAISdkTestTransport | undefined;
  readonly fixedMarkerHex?: string | undefined;
  readonly aggregateCapMicroUsd?: number | undefined;
}

function isPathInside(
  parentDir: string,
  candidatePath: string,
  platform: NodeJS.Platform,
): boolean {
  const normalize = (value: string) => {
    const resolved = NodePath.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const parent = normalize(parentDir);
  const candidate = normalize(candidatePath);
  if (candidate === parent) return true;
  const rel = NodePath.relative(parent, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

async function scrubAndRemoveFile(filePath: string): Promise<void> {
  try {
    const stat = await NodeFSP.lstat(filePath);
    if (stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024) {
      await NodeFSP.writeFile(filePath, Buffer.alloc(stat.size, 0));
    }
  } catch {
    // Best-effort scrub before unlink.
  }
  try {
    await NodeFSP.unlink(filePath);
  } catch {
    // File may already be removed.
  }
}

async function consumeOneUseKeyFile(input: {
  readonly rawPath: string | undefined;
  readonly projectRoot: string;
  readonly platform: NodeJS.Platform;
}): Promise<string> {
  const trimmedPath = input.rawPath?.trim() ?? "";
  if (trimmedPath.length === 0) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "missing_key_file_env",
      detail: `Set ${LIVE_VERIFY_KEY_FILE_ENV} to a one-use private file outside the project.`,
    });
  }
  if (!NodePath.isAbsolute(trimmedPath)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "relative_key_file_path",
      detail: `${LIVE_VERIFY_KEY_FILE_ENV} must be an absolute file path outside the project.`,
    });
  }

  const resolvedPath = NodePath.resolve(trimmedPath);
  if (isPathInside(input.projectRoot, resolvedPath, input.platform)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_inside_project",
      detail: "Secret key file must be located outside the repository.",
    });
  }

  let lstatResult: Awaited<ReturnType<typeof NodeFSP.lstat>>;
  try {
    lstatResult = await NodeFSP.lstat(resolvedPath);
  } catch {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_unreadable",
      detail: "One-use secret key file could not be accessed.",
    });
  }

  if (lstatResult.isSymbolicLink() || !lstatResult.isFile()) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_not_regular_file",
      detail: "One-use secret key file must be a regular non-symlink file.",
    });
  }

  const realKeyPath = await NodeFSP.realpath(resolvedPath);
  const realProjectRoot = await NodeFSP.realpath(input.projectRoot).catch(() =>
    NodePath.resolve(input.projectRoot),
  );
  if (isPathInside(realProjectRoot, realKeyPath, input.platform)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_inside_project",
      detail: "Resolved secret key file must be located outside the repository.",
    });
  }

  if (input.platform !== "win32" && (lstatResult.mode & 0o077) !== 0) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_permissions_too_broad",
      detail: "One-use secret key file must be owner-only (chmod 600).",
    });
  }

  if (lstatResult.size === 0 || lstatResult.size > 4096) {
    await scrubAndRemoveFile(resolvedPath);
    throw new OpenAIReadProofGuardError({
      reasonCode: "key_file_invalid_size",
      detail: "One-use secret key file size is outside valid API key bounds.",
    });
  }

  let rawContent: string;
  try {
    rawContent = await NodeFSP.readFile(resolvedPath, "utf8");
  } finally {
    await scrubAndRemoveFile(resolvedPath);
  }

  const apiKey = rawContent.replace(/\r?\n$/, "");
  if (apiKey.length < 16 || apiKey.length > 1024 || /[\s\r\n\0]/.test(apiKey)) {
    throw new OpenAIReadProofGuardError({
      reasonCode: "invalid_api_key_format",
      detail: "One-use secret key file did not contain a valid single-line API key.",
    });
  }
  return apiKey;
}

function validateCliEnvironment(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly argv: ReadonlyArray<string>;
  readonly isOfflineFixture: boolean;
}): { readonly target: OpenAIConnectionTarget } {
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

  const orgId = options.env[LIVE_VERIFY_ORG_ID_ENV]?.trim();
  const projectId = options.env[LIVE_VERIFY_PROJECT_ID_ENV]?.trim();
  return {
    target: {
      ...(orgId ? { organizationId: orgId } : {}),
      ...(projectId ? { projectId } : {}),
    },
  };
}

export async function runVerifyOpenAICli(options: RunVerifyOpenAICliOptions = {}): Promise<{
  readonly exitCode: number;
  readonly summary: VerifyOpenAICliSummary;
}> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const projectRoot = options.projectRoot ?? process.cwd();
  const writeLine = options.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
  const isOfflineFixture = options.fixtureTransport !== undefined;
  const platform = Effect.runSync(HostProcess.Platform);

  let disposableRoot: string | null = null;
  let keyFilePathToClean: string | null = null;

  try {
    const { target } = validateCliEnvironment({ env, argv, isOfflineFixture });

    const rawKeyPath = env[LIVE_VERIFY_KEY_FILE_ENV]?.trim();
    if (
      rawKeyPath &&
      NodePath.isAbsolute(rawKeyPath) &&
      !isPathInside(projectRoot, NodePath.resolve(rawKeyPath), platform)
    ) {
      keyFilePathToClean = NodePath.resolve(rawKeyPath);
    }

    const apiKey = await consumeOneUseKeyFile({
      rawPath: rawKeyPath,
      projectRoot,
      platform,
    });
    keyFilePathToClean = null;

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
          aggregateCapMicroUsd: options.aggregateCapMicroUsd,
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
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
    const classified = classifyReadProofError(cause);
    const summary: VerifyOpenAICliSummary = {
      outcome: "failed",
      reasonCode: classified.reasonCode,
      message: classified.message,
    };
    writeLine(JSON.stringify(summary));
    return { exitCode: 1, summary };
  } finally {
    if (keyFilePathToClean !== null) {
      await scrubAndRemoveFile(keyFilePathToClean);
    }
    if (disposableRoot !== null) {
      await NodeFSP.rm(disposableRoot, { recursive: true, force: true }).catch(() => undefined);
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
  const handleSignal = () => {
    process.exitCode = 130;
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
  void runVerifyOpenAICli().then(({ exitCode }) => {
    process.exit(exitCode);
  });
}
