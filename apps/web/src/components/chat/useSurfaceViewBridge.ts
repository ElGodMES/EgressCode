import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  acquireSurfaceViewController,
  idleSurfaceViewSnapshot,
  type SurfaceOwnershipSnapshot,
} from "@egresscode/client-runtime/state/surfaceView";
import {
  type IssueTrackerKind,
  type ProjectId,
  type ScopedThreadRef,
  type SurfaceClearInput,
  type SurfaceDiffSelection,
  type SurfaceReportInput,
  type SurfaceSharingState,
  type SurfaceView,
  type SurfaceViewTarget,
} from "@egresscode/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useContext, useState, useSyncExternalStore } from "react";

import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../../diffPanelStore";
import type { DiffPanelSelection } from "../../diffPanelStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { RightPanelSurface } from "../../rightPanelStore";
import { environmentSession } from "../../state/session";
import { surfaceViewEnvironment } from "../../state/surfaceView";
import { useAtomCommand } from "../../state/use-atom-command";

export type SurfaceDetail = Extract<
  SurfaceViewTarget,
  {
    kind: "file" | "files" | "pull-request" | "device";
  }
>;

function relativePath(path: string | null) {
  const normalized = path?.replaceAll("\\", "/");
  return normalized &&
    normalized !== "." &&
    normalized.length <= 4096 &&
    !normalized.startsWith("/") &&
    !/^[a-z]:/i.test(normalized) &&
    !/\p{Cc}/u.test(normalized) &&
    !normalized.split("/").includes("..")
    ? normalized
    : undefined;
}

function toDiffSelection(selection: DiffPanelSelection): SurfaceDiffSelection {
  switch (selection.kind) {
    case "branch":
      return { kind: "branch", ...(selection.baseRef ? { baseRef: selection.baseRef } : {}) };
    case "commit":
      return {
        kind: "commit",
        sha: selection.sha,
        ...(selection.baseRef ? { baseRef: selection.baseRef } : {}),
      };
    case "unstaged":
      return { kind: "unstaged" };
    case "turn": {
      const path = relativePath(selection.filePath);
      return { kind: "turn", turnId: selection.turnId, ...(path ? { path } : {}) };
    }
    case "tool-call":
      return { kind: "tool-call", itemId: selection.itemId };
    case "task-pin":
      return {
        kind: "task-pin",
        checklistItemId: selection.checklistItemId,
        ...(selection.receiptId ? { receiptId: selection.receiptId } : {}),
      };
  }
}

interface SurfaceViewOptions {
  isOpen: boolean;
  surface: RightPanelSurface | null;
  threadRef: ScopedThreadRef | null;
  projectId: ProjectId | null | undefined;
  previewRuntimeTabId?: ((tabId: string) => string) | undefined;
  diffSelection?: DiffPanelSelection | undefined;
  detail?: SurfaceDetail | undefined;
  outputShared?: boolean;
}

export function toSurfaceView(options: SurfaceViewOptions): SurfaceView {
  const { surface, detail } = options;
  if (!options.isOpen) return { state: "closed" };
  if (!surface) return { state: "open", active: null };
  const active = (): SurfaceViewTarget => {
    switch (surface.kind) {
      case "preview": {
        const runtimeId = surface.resourceId && options.previewRuntimeTabId?.(surface.resourceId);
        // The server's own ID still identifies the session when the desktop composite exceeds the wire limit.
        const tabId = runtimeId && runtimeId.length <= 128 ? runtimeId : surface.resourceId;
        return { kind: "preview", ...(tabId && tabId.length <= 128 ? { tabId } : {}) };
      }
      case "terminal":
        return {
          kind: "terminal",
          terminalId: surface.activeTerminalId,
          outputShared: options.outputShared === true,
        };
      case "files":
        return detail?.kind === "files" ? detail : { kind: "files" };
      case "file":
        if (surface.attachment) return { kind: "file" };
        return detail?.kind === "file" || detail?.kind === "files" ? detail : { kind: "file" };
      case "diff":
        return {
          kind: "diff",
          ...(options.diffSelection ? { selection: toDiffSelection(options.diffSelection) } : {}),
        };
      case "pull-request":
      case "issue": {
        const { projectId, threadRef } = options;
        if (
          !threadRef ||
          !projectId ||
          surface.projectId !== projectId ||
          (surface.environmentId && surface.environmentId !== threadRef.environmentId)
        ) {
          return { kind: surface.kind };
        }
        const scope = { projectId, ...(surface.host ? { host: surface.host } : {}) };
        return surface.kind === "pull-request"
          ? {
              kind: "pull-request",
              reference: { ...scope, repository: surface.repository, number: surface.number },
              tab: detail?.kind === "pull-request" ? (detail.tab ?? "summary") : "summary",
            }
          : {
              kind: "issue",
              reference: {
                ...scope,
                tracker: surface.tracker as IssueTrackerKind,
                scope: surface.scope,
                key: surface.key,
              },
            };
      }
      case "device":
        return detail?.kind === "device" ? detail : { kind: "device" };
      case "pull-requests":
        return { kind: "pull-requests" };
      case "side-chat":
        return { kind: "side-chat" };
    }
  };
  return { state: "open", active: active() };
}

const NO_OWNERSHIP = Atom.make(AsyncResult.success<SurfaceOwnershipSnapshot>(null));
const NO_TRANSPORT = Atom.make(AsyncResult.success(Option.none()));
const noSubscription = () => () => {};
const offSnapshot = () => idleSurfaceViewSnapshot;

export interface SurfaceSharingControls {
  owner: "self" | "other" | "none";
  pending: boolean;
  share: () => void;
  stop: () => void;
  terminalOutput: { shared: boolean; pending: boolean; toggle: () => void } | null;
  outputRevoking?: boolean;
}

export function useSurfaceViewBridge(
  options: SurfaceViewOptions & { supported: boolean; workspaceRoot?: string | undefined },
) {
  const { threadRef, supported, isOpen, surface } = options;
  const environmentId = supported ? (threadRef?.environmentId ?? null) : null;
  const threadId = supported ? (threadRef?.threadId ?? null) : null;
  const allowed = useAtomValue(surfaceViewEnvironment.report.permissionAtom(environmentId));
  const enabled = allowed && environmentId !== null && threadId !== null;
  const registry = useContext(RegistryContext);
  const ownershipAtom = enabled
    ? surfaceViewEnvironment.ownership({ environmentId, input: { threadId } })
    : NO_OWNERSHIP;
  const transportAtom = enabled
    ? environmentSession.transportSessionAtom(environmentId)
    : NO_TRANSPORT;
  const ownershipResult = useAtomValue(ownershipAtom);
  const transport = useAtomValue(transportAtom);
  const session = AsyncResult.isSuccess(transport) ? Option.getOrNull(transport.value) : null;
  const ownership =
    session !== null &&
    AsyncResult.isSuccess(ownershipResult) &&
    ownershipResult.value !== null &&
    ownershipResult.value[0] === session
      ? ownershipResult.value[1]
      : null;
  const report = useStableCallback(useAtomCommand(surfaceViewEnvironment.report));
  const clear = useStableCallback(useAtomCommand(surfaceViewEnvironment.clear));
  const controllerKey = enabled ? JSON.stringify([environmentId, threadId]) : null;
  const [lease, setLease] = useState<{
    key: string;
    registry: typeof registry;
    value: ReturnType<typeof acquireSurfaceViewController>;
  } | null>(null);
  const controller =
    lease?.registry === registry && lease.key === controllerKey ? lease.value : null;
  const makeLifetime = () => ({
    key: controllerKey,
    registry,
    bind: (node: HTMLElement | null) => {
      if (!node || !controllerKey || !environmentId || !threadId) return;
      const commands = {
        report: async (input: SurfaceReportInput) => {
          const result = await report({ environmentId, input });
          return result._tag === "Success" ? result.value : undefined;
        },
        clear: async (input: SurfaceClearInput) => {
          const result = await clear({ environmentId, input });
          return result._tag === "Success" ? result.value : undefined;
        },
        watchRelease: (observe: (ownership: SurfaceSharingState | null) => void) => {
          const currentSession = Option.getOrNull(
            AsyncResult.getOrElse(registry.get(transportAtom), Option.none),
          );
          const unwatchTransport = registry.subscribe(transportAtom, (next) => {
            if (Option.getOrNull(AsyncResult.getOrElse(next, Option.none)) !== currentSession) {
              observe(null);
            }
          });
          const unwatchOwnership = registry.subscribe(
            ownershipAtom,
            (next) => {
              if (
                currentSession !== null &&
                AsyncResult.isSuccess(next) &&
                next.value !== null &&
                next.value[0] === currentSession
              ) {
                observe(next.value[1]);
              }
            },
            { immediate: true },
          );
          if (currentSession === null) observe(null);
          return () => {
            unwatchOwnership();
            unwatchTransport();
          };
        },
      };
      const current = acquireSurfaceViewController(registry, environmentId, threadId, commands);
      const detach = current.bindLifetime(node, commands);
      setLease({ key: controllerKey, registry, value: current });
      return detach;
    },
  });
  // A new ref identity releases the old thread after a route change.
  const [lifetime, setLifetime] = useState(makeLifetime);
  if (lifetime.key !== controllerKey || lifetime.registry !== registry) {
    setLifetime(makeLifetime());
    setLease(null);
  }
  const leaseRef = lifetime.bind;
  const {
    generation,
    pending,
    stopping,
    acknowledgedView,
    releasedGeneration,
    outputRevoking: revokingUncertainOutput,
    outputTerminalId,
  } = useSyncExternalStore(
    controller?.subscribe ?? noSubscription,
    controller?.getSnapshot ?? offSnapshot,
  );

  const selectionKey =
    isOpen && surface?.kind === "file" && options.detail?.kind === "file"
      ? JSON.stringify([
          controllerKey,
          options.workspaceRoot,
          surface.id,
          surface.relativePath,
          options.detail.path,
          surface.revealRequestId,
        ])
      : null;
  type Lines = { start: number; end: number };
  const [selection, setSelection] = useState<{ key: string | null; lines: Lines | null }>(() => ({
    key: selectionKey,
    lines: null,
  }));
  if (selection.key !== selectionKey) setSelection({ key: selectionKey, lines: null });
  const onLines = (lines: Lines | null) => {
    if (selectionKey === null) return;
    setSelection((current) =>
      current.key === selectionKey ? { key: selectionKey, lines } : current,
    );
  };
  const detail =
    options.detail?.kind === "file" &&
    options.detail.path &&
    selection.key === selectionKey &&
    selection.lines
      ? { ...options.detail, lines: selection.lines }
      : options.detail;

  const diffSelection = useDiffPanelStore((state) =>
    isOpen && surface?.kind === "diff"
      ? selectThreadDiffPanelSelection(state.byThreadKey, threadRef)
      : undefined,
  );
  const self =
    generation !== null && ownership?.owner === "self" && ownership.generation === generation;
  const terminalId =
    self && isOpen && surface?.kind === "terminal" ? surface.activeTerminalId : null;
  const viewOptions = { ...options, diffSelection, detail };
  const outputInput: SurfaceReportInput | undefined =
    terminalId !== null && generation && threadId
      ? {
          threadId,
          action: "update",
          generation,
          sequence: 1,
          view: toSurfaceView({ ...viewOptions, outputShared: true }),
        }
      : undefined;
  const outputAllowed = useAtomValue(
    surfaceViewEnvironment.report.permissionAtom(outputInput ? environmentId : null, outputInput),
  );
  const outputRequested = outputAllowed && terminalId !== null && outputTerminalId === terminalId;
  const view = toSurfaceView({ ...viewOptions, outputShared: outputRequested });
  const viewKey = JSON.stringify(view);
  const reportRef = (node: HTMLElement | null) => {
    if (!node || !controller) return;
    controller.observe(ownership);
    if (self) controller.syncView(view, viewKey);
  };

  const acknowledged = acknowledgedView?.state === "open" ? acknowledgedView.active : null;
  const outputShared =
    acknowledged?.kind === "terminal" &&
    acknowledged.terminalId === terminalId &&
    acknowledged.outputShared;
  const outputRevoking =
    revokingUncertainOutput ||
    (acknowledged?.kind === "terminal" && acknowledged.outputShared && !outputShared);
  const awaitingRelease =
    ownership?.owner === "self" && ownership.generation === releasedGeneration;
  const controls: SurfaceSharingControls | null =
    controller && ownership
      ? {
          owner: awaitingRelease ? "none" : ownership.owner,
          pending: stopping || awaitingRelease || (!self && (pending || generation !== null)),
          share: () => {
            void controller.claim(
              ownership.generation,
              toSurfaceView({ ...viewOptions, outputShared: false }),
            );
          },
          stop: () => {
            void controller.stop(ownership.owner === "self" ? ownership.generation : undefined);
          },
          outputRevoking,
          terminalOutput:
            !outputRevoking && terminalId !== null && (outputAllowed || outputShared)
              ? {
                  shared: outputShared,
                  pending,
                  toggle: () => {
                    if (pending || (!outputAllowed && !outputShared)) return;
                    controller.update(
                      toSurfaceView({ ...viewOptions, outputShared: !outputShared }),
                    );
                  },
                }
              : null,
        }
      : null;
  return { controls, leaseRef, reportRef, onLines };
}

export { relativePath as surfaceRelativePath };
