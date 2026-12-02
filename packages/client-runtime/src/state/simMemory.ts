import {
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type SimMemoryListInput,
} from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
} from "./runtime.ts";

export interface SimMemoryListTarget {
  readonly environmentId: EnvironmentId;
  readonly input: SimMemoryListInput;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Canonicalizes project IDs into a deduplicated, code-unit sorted list so equivalent
 * authorized project sets share one query cache entry while preserving `undefined` vs `[]`.
 */
export function normalizeSimMemoryListInput(input: SimMemoryListInput = {}): SimMemoryListInput {
  if (input.projectIds === undefined) {
    return {};
  }
  const uniqueSorted = [...new Set<ProjectId>(input.projectIds)].sort(compareCodeUnits);
  return { projectIds: uniqueSorted };
}

export function simMemoryListTargetKey(target: SimMemoryListTarget): string {
  const normalized = normalizeSimMemoryListInput(target.input);
  return JSON.stringify([target.environmentId, normalized.projectIds ?? null]);
}

/**
 * SIM memory queries and mutations per environment. Lists are keyed by environment and
 * canonicalized authorized project IDs, and every write refreshes mounted lists on that environment.
 */
export function createSimMemoryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
  } as const;

  const listVersionByEnvironment = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-data:sim-memory:list-version:${environmentId}`),
    ),
  );

  const refreshEnvironment = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => {
    const versionAtom = listVersionByEnvironment(environmentId);
    registry.set(versionAtom, registry.get(versionAtom) + 1);
  };

  const refreshAfterWrite = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => refreshEnvironment(registry, environmentId));

  // `simMemory.list` requires `AuthOrchestrationReadScope`, so delegate execution through the
  // shared permission-enforcing command boundary instead of bypassing `RpcPermissionGuard`.
  const listCommand = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:sim-memory:list-rpc",
    tag: WS_METHODS.simMemoryList,
  });

  const rawList = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:sim-memory:list",
    staleTimeMs: 30_000,
    refreshTrigger: ({ environmentId }: SimMemoryListTarget) =>
      listVersionByEnvironment(environmentId),
    execute: Effect.fn("simMemory.list")(function* (input: SimMemoryListInput) {
      const registry = yield* AtomRegistry.AtomRegistry;
      const {
        target: { environmentId },
      } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const result = yield* Effect.promise(() =>
        listCommand.run(registry, { environmentId, input }),
      );
      return result._tag === "Success" ? result.value : yield* Effect.failCause(result.cause);
    }),
  });

  const list = Object.assign(
    (target: SimMemoryListTarget, mountScope?: string) =>
      rawList(
        {
          environmentId: target.environmentId,
          input: normalizeSimMemoryListInput(target.input),
        },
        mountScope,
      ),
    {
      requiredScopes: listCommand.requiredScopes,
      permissionAtom: listCommand.permissionAtom,
    },
  );

  return {
    list,
    refreshEnvironment,
    refreshList: (
      registry: AtomRegistry.AtomRegistry,
      target: SimMemoryListTarget,
      mountScope?: string,
    ) => {
      registry.refresh(list(target, mountScope));
    },
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sim-memory:create",
      tag: WS_METHODS.simMemoryCreate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshAfterWrite,
    }),
    revise: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sim-memory:revise",
      tag: WS_METHODS.simMemoryRevise,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshAfterWrite,
    }),
    setScope: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sim-memory:set-scope",
      tag: WS_METHODS.simMemorySetScope,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshAfterWrite,
    }),
    setStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sim-memory:set-status",
      tag: WS_METHODS.simMemorySetStatus,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshAfterWrite,
    }),
    recordObservation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sim-memory:record-observation",
      tag: WS_METHODS.simMemoryRecordObservation,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: refreshAfterWrite,
    }),
  };
}
