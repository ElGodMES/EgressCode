import type { SimMemoryRecord } from "@egresscode/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { SimMemoryChoice, SimMemoryWriteDialog } from "./SimMemoryEditorDialog";
import type { SimMemoryConfirmActionDialogProps } from "./simMemoryLedger.logic";

type ConfirmAction = NonNullable<SimMemoryConfirmActionDialogProps["action"]>;

export function SimMemoryConfirmActionDialog(props: SimMemoryConfirmActionDialogProps) {
  const { open, action } = props;
  if (!open || !action) return null;
  const key = JSON.stringify([action.kind, action.entry.environmentId, action.entry.record.id]);
  return <ConfirmActionForm key={key} {...props} action={action} />;
}

function ConfirmActionForm({
  action,
  environmentLabel,
  projects,
  onSubmit,
  onRefreshLatest,
  ...dialog
}: SimMemoryConfirmActionDialogProps & { readonly action: ConfirmAction }) {
  const gt = useGT();
  const { environmentId, record } = action.entry;
  const [reviewedRecord, setReviewedRecord] = useState(record);
  const reviewedDisclosure =
    action.kind === "promote" ? getPromotionDisclosure(reviewedRecord) : null;
  const promotionNeedsReview =
    reviewedDisclosure !== null &&
    getPromotionDisclosure(record).reviewKey !== reviewedDisclosure.reviewKey;
  const [projectId, setProjectId] = useState(() =>
    action.kind === "demote" ? (action.defaultProjectId ?? null) : null,
  );
  const [validation, setValidation] = useState<string | null>(null);
  const availableProjects = projects.filter((project) => project.environmentId === environmentId);
  const destination = availableProjects.find((project) => project.projectId === projectId);
  const titles = {
    promote: gt("Promote to global memory"),
    demote: gt("Move to a private project"),
    retire: gt("Retire memory"),
    reactivate: gt("Reactivate memory"),
  };
  const descriptions = {
    promote: gt(
      "Other projects on this environment will be able to find and use this memory, including its causal details, paths, and observations. Review it for private information before promoting.",
    ),
    demote: gt(
      "Move this global memory into the selected project's private overlay. Other projects on this environment will no longer have access to it through global memory.",
    ),
    retire: gt(
      "Retiring this memory stops agents from using it. You can reactivate it from the ledger.",
    ),
    reactivate: gt("Make this memory available to agents again in its current scope."),
  };

  function refreshLatest() {
    if (promotionNeedsReview) setReviewedRecord(record);
    onRefreshLatest?.({ environmentId, id: record.id });
  }

  function submit() {
    const { id, revision: expectedRevision } = record;
    if (action.kind === "promote") {
      if (promotionNeedsReview) return;
      return onSubmit({
        kind: "setScope",
        environmentId,
        dto: { id, expectedRevision: reviewedRecord.revision, scope: "global" },
      });
    }
    if (action.kind === "demote") {
      if (!destination) {
        setValidation(gt("Choose a destination project."));
        return;
      }
      setValidation(null);
      return onSubmit({
        kind: "setScope",
        environmentId,
        dto: { id, expectedRevision, scope: "project", projectId: destination.projectId },
      });
    }
    return onSubmit({
      kind: "setStatus",
      environmentId,
      dto: { id, expectedRevision, status: action.kind === "retire" ? "retired" : "active" },
    });
  }

  return (
    <SimMemoryWriteDialog
      {...dialog}
      title={titles[action.kind]}
      description={descriptions[action.kind]}
      submitLabel={titles[action.kind]}
      onSubmit={submit}
      validation={validation}
      error={
        promotionNeedsReview
          ? {
              message: gt(
                "This memory changed. Refresh and review the latest version before promoting.",
              ),
              reason: "revision_conflict",
            }
          : dialog.error
      }
      refresh={promotionNeedsReview || onRefreshLatest ? refreshLatest : undefined}
    >
      <div className="min-w-0">
        <p className="wrap-anywhere whitespace-pre-wrap text-sm font-medium">
          {action.kind === "promote" ? reviewedRecord.text : record.text}
        </p>
        {environmentLabel && <p className="text-xs text-muted-foreground">{environmentLabel}</p>}
      </div>
      {reviewedDisclosure && <PromotionDetails {...reviewedDisclosure} />}
      {action.kind === "demote" && (
        <SimMemoryChoice
          label={gt("Destination project")}
          value={destination?.projectId ?? null}
          placeholder={gt("Choose a project")}
          options={availableProjects.map(({ projectId: value, label }) => ({ value, label }))}
          onChange={(value) => {
            setProjectId(value);
            setValidation(null);
          }}
        />
      )}
    </SimMemoryWriteDialog>
  );
}

function getPromotionDisclosure(record: SimMemoryRecord) {
  const details = {
    rootCause: record.rootCause,
    rationale: record.rationale,
    predicted: record.predicted,
    observed: record.observed,
    domain: record.domain,
    problemGroup: record.problemGroup,
    model: record.model,
    providerInstanceId: record.providerInstanceId,
    paths: record.paths?.join("\n"),
  };
  const { modelStats } = record;
  const reviewKey = JSON.stringify([
    record.revision,
    record.text,
    Object.values(details).map((value) => value || null),
    modelStats
      .map(({ model, providerInstanceId, lastObservedSummary }) =>
        JSON.stringify([model, providerInstanceId, lastObservedSummary]),
      )
      .toSorted(),
  ]);
  return { details, modelStats, reviewKey };
}

function PromotionDetails({
  details: {
    rootCause,
    rationale,
    predicted,
    observed,
    domain,
    problemGroup,
    model,
    providerInstanceId,
    paths,
  },
  modelStats,
}: Pick<ReturnType<typeof getPromotionDisclosure>, "details" | "modelStats">) {
  const gt = useGT();
  const details = [
    { label: gt("Root cause"), value: rootCause },
    { label: gt("Rationale"), value: rationale },
    { label: gt("Predicted outcome"), value: predicted },
    { label: gt("Observed outcome"), value: observed },
    { label: gt("Domain"), value: domain },
    { label: gt("Problem group"), value: problemGroup },
    { label: gt("Model"), value: model },
    { label: gt("Provider instance ID"), value: providerInstanceId },
    { label: gt("Paths"), value: paths },
  ].filter(({ value }) => value);
  if (details.length === 0 && modelStats.length === 0) return null;

  return (
    <dl className="grid min-w-0 gap-2 text-sm">
      {details.map(({ label, value }) => (
        <div key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="wrap-anywhere whitespace-pre-wrap">{value}</dd>
        </div>
      ))}
      {modelStats.length > 0 && (
        <div>
          <dt className="text-muted-foreground">{gt("Latest observations by model")}</dt>
          <dd>
            <ul className="grid gap-1">
              {modelStats.map(({ model, providerInstanceId, lastObservedSummary }) => (
                <li key={JSON.stringify([model, providerInstanceId])}>
                  <span className="wrap-anywhere font-medium">{model}</span>
                  {providerInstanceId && (
                    <p className="wrap-anywhere text-muted-foreground">
                      {gt("Provider instance ID")} {providerInstanceId}
                    </p>
                  )}
                  {lastObservedSummary && (
                    <p className="wrap-anywhere whitespace-pre-wrap">{lastObservedSummary}</p>
                  )}
                </li>
              ))}
            </ul>
          </dd>
        </div>
      )}
    </dl>
  );
}
