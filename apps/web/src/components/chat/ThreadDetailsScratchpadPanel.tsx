import { msg, T, useGT, useMessages } from "gt-react";
import type {
  EnvironmentId,
  OrchestrationV2ThreadScratchpadItem,
  ThreadId,
} from "@egresscode/contracts";
import { CheckCircle2Icon, CircleDotIcon, CircleIcon, NotebookTextIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { handlePanelSelectionContextMenu } from "../../lib/selectionAddToChat";
import { cn } from "../../lib/utils";
import { SelectionAddToChatOffer } from "../selection/SelectionAddToChatOffer";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const CHECKLIST_STATUS_LABEL = {
  completed: msg("Completed"),
  in_progress: msg("In progress"),
  pending: msg("Pending"),
};

function ChecklistMetadata({ item }: { readonly item: OrchestrationV2ThreadScratchpadItem }) {
  const fields = [
    ["root", item.root],
    ["files", item.files?.join(", ")],
    ["dependsOn", item.dependsOn?.join(", ")],
    ["verifyCmd", item.verifyCmd],
    ["acceptanceCriteria", item.acceptanceCriteria],
    ["baseSha", item.baseSha],
  ] as const;
  if (!fields.some(([, value]) => value)) return null;

  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {fields.map(([field, value]) =>
        value ? (
          <code
            key={field}
            className="max-w-full rounded bg-muted px-1 py-0.5 text-2xs font-normal break-all whitespace-pre-wrap text-muted-foreground"
          >
            {field}={value}
          </code>
        ) : null,
      )}
    </span>
  );
}

function ThreadDetailsScratchpadPanelContent({
  environmentId,
  threadId,
  composerDraftTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const m = useMessages();
  const panelRef = useRef<HTMLDivElement>(null);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const query = useEnvironmentQuery(
    orchestrationEnvironment.threadScratchpad({ environmentId, input: { threadId } }),
  );
  const olderNotesQuery = useEnvironmentQuery(
    cursor === null
      ? null
      : orchestrationEnvironment.threadScratchpad({ environmentId, input: { threadId, cursor } }),
  );
  const refreshQuery = query.refresh;
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- refetch scratchpad when remounted after workspace/delegate signature change
  useEffect(() => {
    void refreshQuery();
  }, [refreshQuery]);

  if (query.isPending) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-scratchpad-heading"
        title={gt("Checklist & Scratchpad")}
        showHeading={false}
      >
        <p className="px-2.5 py-1 text-xs text-muted-foreground">
          <T>Loading checklist…</T>
        </p>
      </ThreadDetailsSection>
    );
  }

  if (query.error) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-scratchpad-heading"
        title={gt("Checklist & Scratchpad")}
        showHeading={false}
      >
        <p className="px-2.5 py-1 text-xs text-destructive">{query.error}</p>
      </ThreadDetailsSection>
    );
  }

  const scratchpad = query.data;
  if (scratchpad === null) return null;

  const checklist = scratchpad.checklist;
  const notesPage = cursor === null ? scratchpad : olderNotesQuery.data;
  const notes = notesPage?.notes.trim() ?? "";
  const nextCursor = notesPage?.nextCursor ?? null;
  const totalBytes = notesPage?.totalBytes;
  const hasMoreNotes = notesPage?.truncated === true || nextCursor !== null;
  const completedCount = checklist.filter((item) => item.status === "completed").length;
  const isEmpty = !scratchpad.exists && checklist.length === 0 && notes.length === 0;

  const checklistSource = checklist.map((item) => item.text).join("\n");

  return (
    <ThreadDetailsSection
      headingId="thread-details-scratchpad-heading"
      title={gt("Checklist & Scratchpad")}
      showHeading={false}
    >
      <div
        ref={panelRef}
        className="space-y-2 py-1"
        onContextMenu={(event) => {
          const inNotes =
            event.target instanceof Element &&
            event.target.closest("[data-thread-scratchpad-notes]");
          const kind = inNotes ? ("scratchpad" as const) : ("checklist" as const);
          handlePanelSelectionContextMenu({
            ...event,
            composerDraftTarget,
            surface: { kind, threadId },
            sourceText: kind === "scratchpad" ? notes : checklistSource,
          });
        }}
      >
        <SelectionAddToChatOffer
          rootRef={panelRef}
          composerDraftTarget={composerDraftTarget}
          surface={{ kind: "checklist", threadId }}
          getSourceText={() => checklistSource}
        />
        {isEmpty ? (
          <p className="px-2.5 text-xs text-muted-foreground">
            <T>No checklist or notes for this thread.</T>
          </p>
        ) : null}

        {checklist.length > 0 ? (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs font-medium text-foreground/90">
              <T>Checklist</T>
              <span className="tabular-nums text-muted-foreground">
                {completedCount}/{checklist.length}
              </span>
            </div>
            <ul className="space-y-1" aria-label={gt("Thread checklist")}>
              {checklist.map((item) => (
                <li key={item.id} className="flex items-start gap-1.5 text-xs leading-snug">
                  {item.status === "completed" ? (
                    <CheckCircle2Icon
                      className="mt-0.5 size-3.5 shrink-0 text-success"
                      aria-hidden
                    />
                  ) : item.status === "in_progress" ? (
                    <CircleDotIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
                  ) : (
                    <CircleIcon
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70"
                      aria-hidden
                    />
                  )}
                  <span
                    className={cn(
                      "min-w-0 flex-1 break-all",
                      item.status === "completed" && "text-foreground/80",
                      item.status === "in_progress" && "font-medium text-foreground",
                    )}
                  >
                    <span className="sr-only">{m(CHECKLIST_STATUS_LABEL[item.status])}: </span>
                    {item.owner ? (
                      <span className="mr-1 inline-block rounded bg-muted px-1 py-0.5 text-3xs font-medium text-muted-foreground">
                        {item.owner}
                      </span>
                    ) : null}
                    {item.text}
                    <ChecklistMetadata item={item} />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {notes.length > 0 || hasMoreNotes || cursor !== null ? (
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => setNotesExpanded(!notesExpanded)}
              className="flex w-full items-center justify-between text-left text-xs font-medium text-foreground/90 hover:text-foreground"
              aria-expanded={notesExpanded}
            >
              <span className="flex items-center gap-1">
                <NotebookTextIcon className="size-3.5 text-muted-foreground" aria-hidden />
                <T>Scratchpad</T>
              </span>
              <span className="text-2xs text-muted-foreground">
                {notesExpanded ? gt("Hide") : gt("Show")}
              </span>
            </button>
            {notesExpanded ? (
              <>
                {cursor !== null && olderNotesQuery.isPending ? (
                  <p className="text-xs text-muted-foreground" role="status">
                    <T>Loading notes…</T>
                  </p>
                ) : cursor !== null && olderNotesQuery.error ? (
                  <p className="text-xs text-destructive" role="alert">
                    {olderNotesQuery.error}
                  </p>
                ) : (
                  <pre
                    key={cursor}
                    data-thread-scratchpad-notes
                    className="max-h-44 overflow-y-auto rounded border border-border/60 bg-muted/30 p-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-all text-muted-foreground"
                  >
                    {notes}
                  </pre>
                )}
                {hasMoreNotes ? (
                  <p className="text-xs text-muted-foreground">
                    {totalBytes === undefined
                      ? gt("Older notes are available.")
                      : gt("Older notes are available. {bytes} bytes total.", {
                          bytes: String(totalBytes),
                        })}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-1">
                  {nextCursor !== null ? (
                    <Button variant="ghost-muted" size="xs" onClick={() => setCursor(nextCursor)}>
                      <T>Load older notes</T>
                    </Button>
                  ) : null}
                  {cursor !== null ? (
                    <Button variant="ghost-muted" size="xs" onClick={() => setCursor(null)}>
                      <T>Show latest notes</T>
                    </Button>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

export function ThreadDetailsScratchpadPanel({
  environmentId,
  threadId,
  workspaceMutationId,
  composerDraftTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceMutationId: string | null;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const shells = useQuietThreadShells();
  const childSignature = shells
    .filter((shell) => {
      if (shell.lineage.sideChat === true) return false;
      const delegatedHere =
        shell.delegatedFrom?.threadId === threadId &&
        shell.delegatedFrom.environmentId === environmentId;
      const childHere =
        shell.environmentId === environmentId &&
        shell.lineage.parentThreadId === threadId &&
        shell.lineage.relationshipToParent === "subagent";
      return delegatedHere || childHere;
    })
    .map((shell) => `${shell.id}:${shell.updatedAt}`)
    .join("|");

  const refreshRevision = `${environmentId}:${threadId}:${workspaceMutationId ?? ""}:${childSignature}`;

  return (
    <ThreadDetailsScratchpadPanelContent
      key={refreshRevision}
      environmentId={environmentId}
      threadId={threadId}
      composerDraftTarget={composerDraftTarget}
    />
  );
}
