import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  collectSimMemoryFilterFacets,
  collectSimMemorySuggestedDomains,
  effectiveSimMemoryStatus,
  filterSimMemoryRecords,
  findSimMemoryRecord,
  groupSimMemoryRecords,
  resolveSimMemoryLineage,
  simMemoryRecordKeysEqual,
  simMemoryRecordSelectionKey,
  sortSimMemoryRecords,
  summarizeSimMemoryLedger,
} from "@egresscode/client-runtime/sim-memory-presentation";
import { type EnvironmentId, type SimMemoryRecord, SimMemoryError } from "@egresscode/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useRef, useState } from "react";

import { randomUUID } from "../../../lib/utils";
import { useEnvironmentProviders } from "../../../state/environments";
import { simMemoryEnvironment, type SimMemoryListTarget } from "../../../state/simMemory";
import { Alert, AlertAction, AlertDescription } from "../../ui/alert";
import { Button } from "../../ui/button";
import { useSettingsScope } from "../SettingsScopeContext";
import { SimMemoryConfirmActionDialog } from "./SimMemoryConfirmActionDialog";
import { SimMemoryDetailSheet } from "./SimMemoryDetailSheet";
import { SimMemoryEditorDialog } from "./SimMemoryEditorDialog";
import { SimMemoryFilterBar } from "./SimMemoryFilterBar";
import { SimMemoryKpiStrip } from "./SimMemoryKpiStrip";
import { SimMemoryObservationDialog } from "./SimMemoryObservationDialog";
import { SimMemoryProblemGroupSection } from "./SimMemoryProblemGroupSection";
import { SimMemoryRecordCard } from "./SimMemoryRecordCard";
import {
  buildMemoryLedgerRecordSearch,
  clearMemoryLedgerAction,
  clearMemoryLedgerSelection,
  memoryLedgerSearchToFilter,
  projectLabelMapKey,
  resolveMemoryLedgerSelection,
  updateMemoryLedgerSearch,
  type SimMemoryActionPermissions,
  type SimMemoryConfirmAction,
  type SimMemoryConfirmActionSubmission,
  type SimMemoryDialogError,
  type SimMemoryEditorMode,
  type SimMemoryEditorSubmission,
  type SimMemoryEnvironmentRecord,
  type SimMemoryLedgerFilter,
  type SimMemoryLedgerPanelProps,
  type SimMemoryObservationSubmission,
  type SimMemoryProjectOption,
  type SimMemoryRecordKey,
  type SimMemoryViewMode,
} from "./simMemoryLedger.logic";

const memory = simMemoryEnvironment;
const isSimMemoryError = Schema.is(SimMemoryError);
const noPermissions: SimMemoryActionPermissions = {
  canCreate: false,
  canRevise: false,
  canSetStatus: false,
  canSetScope: false,
  canRecordObservation: false,
};

const ledgerQueries = Atom.family((key: string) => {
  const targets = JSON.parse(key) as readonly SimMemoryListTarget[];
  return Atom.make(
    (get) =>
      new Map(
        targets.map((target) => {
          const { environmentId } = target;
          const canRead = get(memory.list.permissionAtom(environmentId));
          return [
            environmentId,
            {
              result: canRead ? get(memory.list(target)) : null,
              permissions: {
                canCreate: get(memory.create.permissionAtom(environmentId)),
                canRevise: get(memory.revise.permissionAtom(environmentId)),
                canSetStatus: get(memory.setStatus.permissionAtom(environmentId)),
                canSetScope: get(memory.setScope.permissionAtom(environmentId)),
                canRecordObservation: get(memory.recordObservation.permissionAtom(environmentId)),
              } satisfies SimMemoryActionPermissions,
            },
          ] as const;
        }),
      ),
  ).pipe(Atom.withLabel("web-settings:sim-memory"));
});

type RecordDialog =
  | { kind: "revise"; mode: Extract<SimMemoryEditorMode, { kind: "revise" }> }
  | { kind: "observe"; entry: SimMemoryEnvironmentRecord }
  | { kind: "confirm"; action: SimMemoryConfirmAction; undo?: boolean };

type Submission =
  | SimMemoryEditorSubmission
  | SimMemoryObservationSubmission
  | SimMemoryConfirmActionSubmission;

type Reversal = {
  kind: SimMemoryConfirmActionSubmission["kind"];
  key: SimMemoryRecordKey;
  before: SimMemoryRecord;
  after: SimMemoryRecord;
};

function entryKey(entry: SimMemoryEnvironmentRecord): SimMemoryRecordKey {
  return { environmentId: entry.environmentId, id: entry.record.id };
}

function dialogEntry(dialog: RecordDialog | null) {
  if (dialog?.kind === "revise") return dialog.mode.entry;
  if (dialog?.kind === "observe") return dialog.entry;
  return dialog?.action.entry ?? null;
}

function canReverse(change: Reversal, latest: SimMemoryRecord) {
  if (
    latest.revision < change.after.revision ||
    effectiveSimMemoryStatus(latest) === "superseded"
  ) {
    return false;
  }
  return change.kind === "setStatus"
    ? effectiveSimMemoryStatus(latest) === effectiveSimMemoryStatus(change.after)
    : latest.scope === change.after.scope && latest.projectId === change.after.projectId;
}

export function SimMemoryLedgerPanel({ search, onSearchChange }: SimMemoryLedgerPanelProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const providersByEnvironment = useEnvironmentProviders();
  const { scope, groups, environments, connectedEnvironments, environment } = useSettingsScope();
  const [localState, setLocalState] = useState<{
    readonly filter: SimMemoryLedgerFilter;
    readonly searchProblemGroup: string | undefined;
  }>(() => ({ filter: {}, searchProblemGroup: search.problemGroup }));
  if (search.problemGroup !== localState.searchProblemGroup) {
    setLocalState((previous) => ({
      searchProblemGroup: search.problemGroup,
      filter:
        search.problemGroup !== undefined && previous.filter.problemGroup !== undefined
          ? { ...previous.filter, problemGroup: undefined }
          : previous.filter,
    }));
  }
  const localFilter = localState.filter;
  const [viewMode, setViewMode] = useState<SimMemoryViewMode>("grouped");
  const [recordDialog, setRecordDialog] = useState<RecordDialog | null>(null);
  const [newMemoryOpen, setNewMemoryOpen] = useState(false);
  const [error, setError] = useState<SimMemoryDialogError | null>(null);
  const [reversal, setReversal] = useState<Reversal | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const pending = useRef(false);
  const lastRequest = useRef<{ signature: string; id: string } | null>(null);

  const allowedIds = new Set(scope.environmentIds);
  const scopedProject = scope.kind === "project" || scope.kind === "checkout";
  const members = scopedProject ? scope.members : groups.flatMap((group) => group.memberProjects);
  const projects = [
    ...new Map(
      members
        .filter((member) => allowedIds.has(member.environmentId))
        .map((member) => [
          projectLabelMapKey(member.environmentId, member.id),
          {
            environmentId: member.environmentId,
            projectId: member.id,
            label: member.title,
            workspaceRoot: member.workspaceRoot,
          } satisfies SimMemoryProjectOption,
        ]),
    ).values(),
  ];
  const projectsByEnvironment = new Map(
    environments.map(({ environmentId }) => [
      environmentId,
      projects.filter((project) => project.environmentId === environmentId),
    ]),
  );
  const queriesAtom = ledgerQueries(
    JSON.stringify(
      connectedEnvironments.map(({ environmentId }): SimMemoryListTarget => ({
        environmentId,
        input: {
          projectIds: (projectsByEnvironment.get(environmentId) ?? [])
            .map(({ projectId }) => projectId)
            .sort(),
        },
      })),
    ),
  );
  const queries = useAtomValue(queriesAtom);
  const labels = new Map(environments.map(({ environmentId, label }) => [environmentId, label]));
  const projectLabels = new Map(
    projects.map(({ environmentId, projectId, label }) => [
      projectLabelMapKey(environmentId, projectId),
      label,
    ]),
  );
  const entries = sortSimMemoryRecords(
    [...queries].flatMap(([environmentId, { result }]) =>
      result?._tag === "Success"
        ? result.value.records.map((record) => ({ environmentId, record }))
        : [],
    ),
  );
  const facets = collectSimMemoryFilterFacets(entries);
  const suggestedDomains = collectSimMemorySuggestedDomains(entries);
  const incompleteIds = environments
    .filter(({ environmentId }) => {
      const result = queries.get(environmentId)?.result;
      return (
        result?._tag !== "Success" ||
        (result.waiting &&
          !(
            environmentId === (search.recordEnvironmentId ?? search.environmentId) &&
            result.value.records.some((record) => record.id === search.recordId)
          ))
      );
    })
    .map(({ environmentId }) => environmentId);
  const filter = memoryLedgerSearchToFilter(search, localFilter);
  const filtered = filterSimMemoryRecords(entries, filter);
  const hasFilters = Object.values(filter).some((value) => value !== undefined && value !== false);
  const selection = resolveMemoryLedgerSelection(entries, search, {
    allowedEnvironmentIds: scope.environmentIds,
    incompleteEnvironmentIds: incompleteIds,
  });
  const entry = selection.kind === "selected" ? selection.entry : null;
  const selectedKey = selection.kind === "selected" ? selection.key : null;
  const permissions = entry
    ? (queries.get(entry.environmentId)?.permissions ?? noPermissions)
    : noPermissions;
  const isLoading = [...queries.values()].some(
    ({ result }) => result?._tag === "Initial" || result?.waiting,
  );
  const createEnvironments = connectedEnvironments.filter(
    ({ environmentId }) =>
      (filter.environmentId === undefined || filter.environmentId === environmentId) &&
      queries.get(environmentId)?.permissions.canCreate === true,
  );
  const createEnvironment =
    createEnvironments.find(
      (candidate) => candidate.environmentId === environment?.environmentId,
    ) ?? createEnvironments[0];
  const soleProject = (id: EnvironmentId) => {
    const candidates = projectsByEnvironment.get(id);
    return candidates?.length === 1 ? candidates[0]?.projectId : undefined;
  };
  const activeDialogEntry = dialogEntry(recordDialog);
  const latestDialogEntry = activeDialogEntry
    ? findSimMemoryRecord(entries, entryKey(activeDialogEntry))
    : undefined;
  const dialogPermissions = latestDialogEntry
    ? (queries.get(latestDialogEntry.environmentId)?.permissions ?? noPermissions)
    : noPermissions;
  const createOpen = newMemoryOpen || search.action === "create";
  const editorMode: SimMemoryEditorMode | null = createOpen
    ? {
        kind: "create",
        defaultEnvironmentId: filter.environmentId ?? createEnvironment?.environmentId,
        defaultProjectId: createEnvironment && soleProject(createEnvironment.environmentId),
        defaultScope: newMemoryOpen ? "project" : search.scope,
        defaultDomain: search.domain,
        defaultProblemGroup: search.problemGroup,
      }
    : latestDialogEntry && recordDialog?.kind === "revise"
      ? { ...recordDialog.mode, entry: latestDialogEntry }
      : null;

  function selectRecord(key: SimMemoryRecordKey) {
    onSearchChange((previous) => buildMemoryLedgerRecordSearch(key, previous, previous));
  }

  function changeFilter(next: SimMemoryLedgerFilter) {
    setLocalState({
      searchProblemGroup: search.problemGroup,
      filter: {
        query: next.query,
        role: next.role,
        transferStatus: next.transferStatus,
        latestRevisionOnly: next.latestRevisionOnly,
        problemGroup: next.problemGroup === null ? null : undefined,
      },
    });
    const group = next.problemGroup ?? undefined;
    if (
      next.environmentId === filter.environmentId &&
      next.scope === search.scope &&
      next.status === search.status &&
      next.domain === search.domain &&
      next.model === search.model &&
      group === search.problemGroup
    )
      return;
    onSearchChange((previous) =>
      updateMemoryLedgerSearch(previous, {
        environmentId: next.environmentId,
        scope: next.scope,
        status: next.status,
        domain: next.domain,
        model: next.model,
        problemGroup: group,
      }),
    );
  }

  function openDialog(next: RecordDialog) {
    lastRequest.current = null;
    setError(null);
    setRecordDialog(next);
  }

  function closeDialog() {
    lastRequest.current = null;
    setError(null);
    setRecordDialog(null);
    setNewMemoryOpen(false);
    if (search.action === "create") onSearchChange(clearMemoryLedgerAction, { replace: true });
  }

  function refreshLatest({ environmentId }: SimMemoryRecordKey) {
    memory.refreshEnvironment(registry, environmentId);
    setError(null);
  }

  function currentRecord(key: SimMemoryRecordKey, requireSettled = false) {
    const result = registry.get(queriesAtom).get(key.environmentId)?.result;
    if (result?._tag !== "Success" || (requireSettled && result.waiting)) return undefined;
    return findSimMemoryRecord(
      result.value.records.map((record) => ({ environmentId: key.environmentId, record })),
      key,
    )?.record;
  }

  function isProjectDestination(
    environmentId: EnvironmentId,
    projectId: SimMemoryRecord["projectId"],
  ) {
    return (
      projectId !== undefined &&
      projectsByEnvironment
        .get(environmentId)
        ?.some((project) => project.projectId === projectId) === true
    );
  }

  async function submit(submission: Submission, isUndo = false) {
    if (pending.current) return;
    const { environmentId, dto } = submission;
    const fail = (details: SimMemoryDialogError) => {
      if (isUndo && recordDialog?.kind !== "confirm") setUndoError(details.message);
      else setError(details);
    };
    const denied = () => fail({ message: gt("You no longer have access to make this change.") });
    const stale = () =>
      fail({
        message: gt("This memory changed. Refresh the latest revision before saving."),
        reason: "revision_conflict",
      });

    if (
      !registry.get(queriesAtom).has(environmentId) ||
      !registry.get(memory[submission.kind].permissionAtom(environmentId))
    ) {
      denied();
      return;
    }
    if (
      (submission.kind === "create" || submission.kind === "setScope") &&
      submission.dto.scope === "project" &&
      !isProjectDestination(environmentId, submission.dto.projectId)
    ) {
      denied();
      return;
    }
    if (
      submission.kind === "create" &&
      filter.environmentId !== undefined &&
      filter.environmentId !== environmentId
    ) {
      denied();
      return;
    }
    const before = "id" in dto ? currentRecord({ environmentId, id: dto.id }, isUndo) : undefined;
    if ("id" in dto && !before) {
      denied();
      return;
    }
    if (
      ("expectedRevision" in dto && dto.expectedRevision !== before?.revision) ||
      (isUndo && (!before || !reversal || !canReverse(reversal, before)))
    ) {
      stale();
      return;
    }

    const signature = JSON.stringify(submission);
    const requestId =
      lastRequest.current?.signature === signature ? lastRequest.current.id : randomUUID();
    lastRequest.current = { signature, id: requestId };
    pending.current = true;
    setIsSubmitting(true);
    setError(null);
    setUndoError(null);
    try {
      const result = await (() => {
        switch (submission.kind) {
          case "create":
            return memory.create.run(registry, {
              environmentId,
              input: { ...submission.dto, requestId },
            });
          case "revise":
            return memory.revise.run(registry, {
              environmentId,
              input: { ...submission.dto, requestId },
            });
          case "setStatus":
            return memory.setStatus.run(registry, {
              environmentId,
              input: { ...submission.dto, requestId },
            });
          case "setScope":
            return memory.setScope.run(registry, {
              environmentId,
              input: { ...submission.dto, requestId },
            });
          case "recordObservation":
            return memory.recordObservation.run(registry, {
              environmentId,
              input: { ...submission.dto, requestId },
            });
        }
      })();
      if (result._tag === "Failure") {
        const failure = Cause.squash(result.cause);
        const reason = isSimMemoryError(failure) ? failure.reason : undefined;
        if (reason === "revision_conflict") {
          stale();
          if (isUndo) memory.refreshEnvironment(registry, environmentId);
        } else if (reason === "unauthorized") {
          denied();
        } else {
          fail({ message: gt("The change could not be saved. Try again."), reason });
        }
        return;
      }
      const after = result.value;
      if (isUndo) setReversal(null);
      else if (
        before &&
        (submission.kind === "setStatus" || submission.kind === "setScope") &&
        after.revision > before.revision
      ) {
        setReversal({ kind: submission.kind, key: { environmentId, id: after.id }, before, after });
      }
      closeDialog();
      if (
        submission.kind === "create" ||
        (submission.kind === "revise" && after.id !== before?.id)
      ) {
        selectRecord({ environmentId, id: after.id });
      }
    } finally {
      pending.current = false;
      setIsSubmitting(false);
    }
  }

  const undoRecord = reversal ? findSimMemoryRecord(entries, reversal.key)?.record : undefined;
  const undoQuery = reversal ? queries.get(reversal.key.environmentId) : undefined;
  const undoAllowed =
    reversal &&
    undoRecord &&
    canReverse(reversal, undoRecord) &&
    undoQuery?.result?._tag === "Success" &&
    !undoQuery.result.waiting &&
    (reversal.kind === "setStatus"
      ? undoQuery.permissions.canSetStatus
      : undoQuery.permissions.canSetScope &&
        (reversal.before.scope === "global" ||
          isProjectDestination(reversal.key.environmentId, reversal.before.projectId)));

  async function undo() {
    if (!reversal || !undoAllowed || pending.current) return;
    const { key, before, kind } = reversal;
    const { environmentId, id } = key;
    const latest = currentRecord(key, true);
    if (!latest || !canReverse(reversal, latest)) return;
    const expectedRevision = latest.revision;
    if (kind === "setStatus") {
      await submit(
        {
          kind,
          environmentId,
          dto: {
            id,
            expectedRevision,
            status: effectiveSimMemoryStatus(before) === "retired" ? "retired" : "active",
          },
        },
        true,
      );
    } else if (before.scope === "global") {
      // A private record may contain new evidence since it last appeared in global memory.
      openDialog({
        kind: "confirm",
        action: { kind: "promote", entry: { environmentId, record: latest } },
        undo: true,
      });
    } else if (before.projectId !== undefined) {
      await submit(
        {
          kind,
          environmentId,
          dto: { id, expectedRevision, scope: "project", projectId: before.projectId },
        },
        true,
      );
    }
  }
  const observationEntry =
    latestDialogEntry && recordDialog?.kind === "observe" ? latestDialogEntry : null;
  const confirmAction =
    latestDialogEntry && recordDialog?.kind === "confirm"
      ? { ...recordDialog.action, entry: latestDialogEntry }
      : null;
  function resolveModelOptions(environmentId: EnvironmentId) {
    return providersByEnvironment.get(environmentId)?.flatMap((provider) =>
      provider.models.map((model) => ({
        model: model.slug,
        label: model.name,
        providerInstanceId: provider.instanceId,
        providerLabel: provider.displayName ?? provider.driver,
      })),
    );
  }
  const staleNotice =
    selection.kind === "unresolved"
      ? gt("This record cannot be verified until its environment can be read.")
      : selection.kind === "stale"
        ? gt("This record is no longer available in the selected scope.")
        : undefined;
  const writeAccess = gt("You need permission to make this change in the destination environment.");
  const showEnvironmentBadge = environments.length > 1;

  if (scope.kind === "unavailable") {
    return (
      <Alert variant="warning">
        <AlertDescription>{scope.message}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="grid min-w-0 gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h2 className="text-base font-semibold">{gt("SIM memory")}</h2>
          <p className="text-sm text-muted-foreground">
            {gt("Browse lessons and see how they transfer across models.")}
          </p>
        </div>
        <Button
          size="sm"
          disabled={!createEnvironment || isSubmitting}
          onClick={() => {
            setError(null);
            setNewMemoryOpen(true);
          }}
        >
          {gt("New memory")}
        </Button>
      </header>
      {environments.map(({ environmentId, label }) => {
        const query = queries.get(environmentId);
        if (query?.result && query.result._tag !== "Failure") return null;
        const message = !query
          ? gt("{environment} is offline.", { environment: label })
          : query.result === null
            ? gt("You do not have read access to memory on {environment}.", { environment: label })
            : gt("Could not load memory from {environment}.", { environment: label });
        return (
          <Alert key={environmentId} variant="warning">
            <AlertDescription>{message}</AlertDescription>
            {query?.result?._tag === "Failure" && (
              <AlertAction>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => memory.refreshEnvironment(registry, environmentId)}
                >
                  {gt("Retry {environment}", { environment: label })}
                </Button>
              </AlertAction>
            )}
          </Alert>
        );
      })}
      {reversal && (
        <Alert variant={undoError ? "error" : "success"} role="status">
          <AlertDescription>{undoError ?? gt("Memory updated.")}</AlertDescription>
          <AlertAction>
            <Button
              size="sm"
              variant="outline"
              disabled={!undoAllowed || isSubmitting}
              onClick={() => void undo()}
            >
              {gt("Undo")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setReversal(null);
                setUndoError(null);
              }}
            >
              {gt("Dismiss")}
            </Button>
          </AlertAction>
        </Alert>
      )}
      {selection.kind === "ambiguous" && (
        <Alert variant="warning">
          <AlertDescription>
            {gt("More than one environment has this record ID. Choose an environment.")}
          </AlertDescription>
          <AlertAction>
            {selection.candidates.map((candidate) => (
              <Button
                key={candidate.environmentId}
                size="sm"
                variant="outline"
                onClick={() => selectRecord(entryKey(candidate))}
              >
                {labels.get(candidate.environmentId) ?? candidate.environmentId}
              </Button>
            ))}
          </AlertAction>
        </Alert>
      )}
      <SimMemoryKpiStrip
        summary={summarizeSimMemoryLedger(filtered)}
        hasActiveFilters={hasFilters}
        totalUnfilteredCount={entries.length}
        isLoading={isLoading && entries.length === 0}
      />
      <SimMemoryFilterBar
        filter={filter}
        facets={facets}
        viewMode={viewMode}
        environments={environments}
        totalCount={entries.length}
        filteredCount={filtered.length}
        onFilterChange={changeFilter}
        onClearFilters={() => changeFilter({})}
        onViewModeChange={setViewMode}
      />
      {filtered.length === 0 ? (
        <p
          role="status"
          className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground"
        >
          {isLoading
            ? gt("Loading memory…")
            : hasFilters
              ? gt("No memory matches these filters.")
              : incompleteIds.length > 0
                ? gt("No records from the environments that could be read.")
                : gt("No memory records yet.")}
        </p>
      ) : viewMode === "grouped" ? (
        groupSimMemoryRecords(filtered).map((group) => (
          <SimMemoryProblemGroupSection
            key={group.key}
            group={group}
            selectedKey={selectedKey}
            environmentLabels={labels}
            projectLabels={projectLabels}
            showEnvironmentBadge={showEnvironmentBadge}
            onSelectRecord={selectRecord}
          />
        ))
      ) : (
        <ul className="grid min-w-0 gap-2">
          {filtered.map((listed) => {
            const key = entryKey(listed);
            return (
              <li key={simMemoryRecordSelectionKey(key)} className="min-w-0">
                <SimMemoryRecordCard
                  entry={listed}
                  selected={simMemoryRecordKeysEqual(key, selectedKey)}
                  environmentLabel={labels.get(listed.environmentId)}
                  projectLabel={
                    listed.record.projectId &&
                    projectLabels.get(
                      projectLabelMapKey(listed.environmentId, listed.record.projectId),
                    )
                  }
                  showEnvironmentBadge={showEnvironmentBadge}
                  showProblemGroupBadge
                  onSelect={selectRecord}
                />
              </li>
            );
          })}
        </ul>
      )}
      <SimMemoryDetailSheet
        entry={entry}
        open={!createOpen && selection.kind !== "none" && selection.kind !== "ambiguous"}
        lineage={entry ? resolveSimMemoryLineage(entries, entry) : null}
        environmentLabel={entry ? labels.get(entry.environmentId) : undefined}
        projectLabel={
          entry?.record.projectId &&
          projectLabels.get(projectLabelMapKey(entry.environmentId, entry.record.projectId))
        }
        permissions={permissions}
        staleNotice={staleNotice}
        isBusy={isSubmitting}
        onClose={() => onSearchChange((previous) => clearMemoryLedgerSelection(previous))}
        onSelectRecord={selectRecord}
        onRevise={(target, defaultMode) =>
          openDialog({ kind: "revise", mode: { kind: "revise", entry: target, defaultMode } })
        }
        onRecordObservation={(target) => openDialog({ kind: "observe", entry: target })}
        onRequestScopeChange={(target, nextScope) =>
          openDialog({
            kind: "confirm",
            action:
              nextScope === "global"
                ? { kind: "promote", entry: target }
                : {
                    kind: "demote",
                    entry: target,
                    defaultProjectId: soleProject(target.environmentId),
                  },
          })
        }
        onRequestStatusChange={(target, nextStatus) =>
          openDialog({
            kind: "confirm",
            action: { kind: nextStatus === "retired" ? "retire" : "reactivate", entry: target },
          })
        }
      />
      <SimMemoryEditorDialog
        open={editorMode !== null}
        mode={editorMode}
        environments={createEnvironments}
        projects={projects}
        suggestedDomains={suggestedDomains}
        suggestedProblemGroups={facets.problemGroups}
        resolveModelOptions={resolveModelOptions}
        canSubmit={createOpen ? createEnvironment !== undefined : dialogPermissions.canRevise}
        error={error}
        readOnlyReason={writeAccess}
        isSubmitting={isSubmitting}
        onSubmit={(submission) => submit(submission)}
        onRefreshLatest={refreshLatest}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      />
      <SimMemoryObservationDialog
        open={!createOpen && observationEntry !== null}
        entry={observationEntry}
        environmentLabel={observationEntry ? labels.get(observationEntry.environmentId) : undefined}
        modelOptions={
          observationEntry ? resolveModelOptions(observationEntry.environmentId) : undefined
        }
        canSubmit={dialogPermissions.canRecordObservation}
        error={error}
        readOnlyReason={writeAccess}
        isSubmitting={isSubmitting}
        onSubmit={(submission) => submit(submission)}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      />
      <SimMemoryConfirmActionDialog
        open={!createOpen && confirmAction !== null}
        action={confirmAction}
        environmentLabel={confirmAction ? labels.get(confirmAction.entry.environmentId) : undefined}
        projects={projects}
        canSubmit={
          confirmAction?.kind === "demote" || confirmAction?.kind === "promote"
            ? dialogPermissions.canSetScope
            : dialogPermissions.canSetStatus
        }
        error={error}
        readOnlyReason={writeAccess}
        isSubmitting={isSubmitting}
        onSubmit={(submission) =>
          submit(submission, recordDialog?.kind === "confirm" && recordDialog.undo === true)
        }
        onRefreshLatest={refreshLatest}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      />
    </div>
  );
}
