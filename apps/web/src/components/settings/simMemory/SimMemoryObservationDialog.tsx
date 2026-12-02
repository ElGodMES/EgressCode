import {
  normalizeSimMemoryText,
  SIM_MEMORY_MAX_DETAIL_LENGTH,
  SimMemoryObservationResult,
} from "@egresscode/contracts";
import { useGT } from "gt-react";
import { useId, useState } from "react";

import { Label } from "../../ui/label";
import { Textarea } from "../../ui/textarea";
import {
  SimMemoryChoice,
  SimMemoryModelField,
  SimMemoryWriteDialog,
} from "./SimMemoryEditorDialog";
import type {
  SimMemoryModelOption,
  SimMemoryObservationDialogProps,
} from "./simMemoryLedger.logic";

type ObservationEntry = NonNullable<SimMemoryObservationDialogProps["entry"]>;

export function SimMemoryObservationDialog(props: SimMemoryObservationDialogProps) {
  const { open, entry } = props;
  if (!open || !entry) return null;
  return (
    <ObservationForm
      key={JSON.stringify([entry.environmentId, entry.record.id])}
      {...props}
      entry={entry}
    />
  );
}

function ObservationForm({
  entry,
  environmentLabel,
  defaultModel,
  defaultProviderInstanceId,
  modelOptions,
  onSubmit,
  ...dialog
}: SimMemoryObservationDialogProps & { readonly entry: ObservationEntry }) {
  const gt = useGT();
  const summaryId = useId();
  const [model, setModel] = useState<Pick<SimMemoryModelOption, "model" | "providerInstanceId">>(
    () =>
      defaultModel !== undefined
        ? { model: defaultModel, providerInstanceId: defaultProviderInstanceId }
        : {
            model: entry.record.model ?? "",
            providerInstanceId: defaultProviderInstanceId ?? entry.record.providerInstanceId,
          },
  );
  const [result, setResult] = useState<SimMemoryObservationResult | null>(null);
  const [summary, setSummary] = useState("");
  const [validation, setValidation] = useState<string | null>(null);

  function submit() {
    const modelName = model.model.trim();
    const normalizedSummary = normalizeSimMemoryText(summary);
    if (!modelName || !result || !normalizedSummary.trim()) {
      setValidation(
        !modelName
          ? gt("Enter a model.")
          : !result
            ? gt("Choose a result.")
            : gt("Enter an observation summary."),
      );
      return;
    }
    setValidation(null);
    return onSubmit({
      kind: "recordObservation",
      environmentId: entry.environmentId,
      dto: {
        id: entry.record.id,
        model: modelName,
        ...(model.providerInstanceId ? { providerInstanceId: model.providerInstanceId } : {}),
        result,
        summary: normalizedSummary,
      },
    });
  }

  return (
    <SimMemoryWriteDialog
      {...dialog}
      title={gt("Record an observation")}
      description={gt("Record how this lesson worked for a specific model.")}
      submitLabel={gt("Save observation")}
      validation={validation}
      onSubmit={submit}
    >
      <div className="min-w-0">
        <p className="wrap-anywhere text-sm font-medium">{entry.record.text}</p>
        {environmentLabel && <p className="text-xs text-muted-foreground">{environmentLabel}</p>}
      </div>
      <SimMemoryModelField
        identity={model}
        options={modelOptions}
        onChange={(next) => {
          setModel(next);
          setValidation(null);
        }}
      />
      <SimMemoryChoice
        label={gt("Result")}
        placeholder={gt("Choose a result")}
        value={result}
        options={[
          { value: "pass", label: gt("Pass") },
          { value: "fail", label: gt("Fail") },
          { value: "retry", label: gt("Retry") },
          { value: "note", label: gt("Note") },
        ]}
        onChange={(next) => {
          setResult(next);
          setValidation(null);
        }}
      />
      <div className="grid gap-1.5">
        <Label htmlFor={summaryId}>{gt("Observation summary")}</Label>
        <Textarea
          id={summaryId}
          value={summary}
          maxLength={SIM_MEMORY_MAX_DETAIL_LENGTH}
          onChange={(event) => {
            setSummary(event.currentTarget.value);
            setValidation(null);
          }}
        />
      </div>
    </SimMemoryWriteDialog>
  );
}
