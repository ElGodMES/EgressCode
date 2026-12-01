import { settlePromise } from "@egresscode/client-runtime/state/runtime";
import {
  normalizeSimMemoryPath,
  SIM_LESSON_ROLES,
  SIM_LESSON_SEVERITIES,
  SIM_MEMORY_MAX_DETAIL_LENGTH,
  SIM_MEMORY_MAX_DOMAIN_LENGTH,
  SIM_MEMORY_MAX_GROUP_LENGTH,
  SIM_MEMORY_MAX_IDENTIFIER_LENGTH,
  SIM_MEMORY_MAX_PATHS,
  SIM_MEMORY_MAX_TEXT_LENGTH,
  SimMemoryFields,
  type EnvironmentId,
  type SimMemoryRecord,
} from "@egresscode/contracts";
import { Option, Schema } from "effect";
import { useGT } from "gt-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { Alert, AlertAction, AlertDescription } from "../../ui/alert";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import type {
  SimMemoryDialogError,
  SimMemoryEditorDialogProps,
  SimMemoryModelOption,
} from "./simMemoryLedger.logic";

export function SimMemoryWriteDialog({
  title,
  description,
  submitLabel,
  children,
  canSubmit,
  canEdit = canSubmit,
  readOnlyReason,
  isSubmitting,
  error,
  validation,
  refresh,
  onOpenChange,
  onSubmit,
}: {
  readonly title: string;
  readonly description: ReactNode;
  readonly submitLabel: string;
  readonly children?: ReactNode;
  readonly canSubmit: boolean;
  readonly canEdit?: boolean;
  readonly readOnlyReason?: string | undefined;
  readonly isSubmitting?: boolean | undefined;
  readonly error?: SimMemoryDialogError | null | undefined;
  readonly validation?: string | null | undefined;
  readonly refresh?: (() => void) | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: () => Promise<void> | void;
}) {
  const gt = useGT();
  const formId = useId();
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  const [didReject, setDidReject] = useState(false);
  const busy = isPending || isSubmitting === true;
  const stale = error?.isStaleRevision === true || error?.reason === "revision_conflict";

  function close() {
    if (!pending.current && !isSubmitting) onOpenChange(false);
  }

  async function submit() {
    if (!canSubmit || stale || pending.current || isSubmitting) return;
    pending.current = true;
    setIsPending(true);
    setDidReject(false);
    const result = await settlePromise(async () => onSubmit());
    pending.current = false;
    setIsPending(false);
    setDidReject(result._tag === "Failure");
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!canSubmit && (
            <Alert variant="info">
              <AlertDescription>
                {readOnlyReason ?? gt("This memory is read-only.")}
              </AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant={stale ? "warning" : "error"}>
              <AlertDescription>{error.message}</AlertDescription>
              {stale && refresh && (
                <AlertAction>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={refresh}
                  >
                    {gt("Refresh latest")}
                  </Button>
                </AlertAction>
              )}
            </Alert>
          )}
          {validation && (
            <Alert variant="error">
              <AlertDescription>{validation}</AlertDescription>
            </Alert>
          )}
          {didReject && !error && (
            <Alert variant="error">
              <AlertDescription>{gt("The change could not be saved. Try again.")}</AlertDescription>
            </Alert>
          )}
          <form
            id={formId}
            aria-busy={busy}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset className="grid min-w-0 gap-4" disabled={busy || !canEdit}>
              {children}
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogAction type="button" variant="outline" disabled={busy} onClick={close}>
            {gt("Cancel")}
          </DialogAction>
          <Button type="submit" form={formId} disabled={!canSubmit || busy || stale}>
            {busy ? gt("Saving…") : submitLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function SimMemoryChoice<Value extends string>({
  label,
  value,
  options,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly value: Value | null;
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly placeholder?: string | undefined;
  readonly onChange: (value: Value | null) => void;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select items={options} value={value} onValueChange={onChange}>
        <SelectTrigger id={id}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectPopup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

type ModelIdentity = Pick<SimMemoryModelOption, "model" | "providerInstanceId">;

function modelKey(model: ModelIdentity) {
  return JSON.stringify([model.model, model.providerInstanceId]);
}

export function SimMemoryModelField({
  identity,
  options,
  onChange,
}: {
  readonly identity: ModelIdentity;
  readonly options: ReadonlyArray<SimMemoryModelOption> | undefined;
  readonly onChange: (model: ModelIdentity) => void;
}) {
  const gt = useGT();
  const id = useId();
  const choices = new Map(options?.map((model) => [modelKey(model), model] as const));
  const selectedKey = modelKey(identity);

  return (
    <div className="grid gap-2">
      {choices.size > 0 && (
        <SimMemoryChoice
          label={gt("Configured model")}
          placeholder={gt("Choose a configured model")}
          value={choices.has(selectedKey) ? selectedKey : null}
          options={[...choices].map(([value, model]) => ({
            value,
            label: [model.label ?? model.model, model.providerLabel ?? model.providerInstanceId]
              .filter(Boolean)
              .join(" · "),
          }))}
          onChange={(value) => {
            const model = value === null ? undefined : choices.get(value);
            if (model)
              onChange({ model: model.model, providerInstanceId: model.providerInstanceId });
          }}
        />
      )}
      <div className="grid gap-1.5">
        <Label htmlFor={id}>{gt("Model")}</Label>
        <Input
          id={id}
          value={identity.model}
          maxLength={SIM_MEMORY_MAX_IDENTIFIER_LENGTH}
          onChange={(event) => onChange({ model: event.currentTarget.value })}
        />
        {identity.providerInstanceId && (
          <p className="text-xs text-muted-foreground">
            {gt("Provider instance")}{" "}
            {choices.get(selectedKey)?.providerLabel ?? identity.providerInstanceId}
          </p>
        )}
      </div>
    </div>
  );
}

const decodeFields = Schema.decodeUnknownOption(SimMemoryFields);

const detailKeys = ["rootCause", "rationale", "predicted", "observed"] as const;

type EditorMode = NonNullable<SimMemoryEditorDialogProps["mode"]>;
type EditorDialogProps = SimMemoryEditorDialogProps & {
  readonly resolveModelOptions?: (
    environmentId: EnvironmentId,
  ) => ReadonlyArray<SimMemoryModelOption> | undefined;
};

export function SimMemoryEditorDialog(props: EditorDialogProps) {
  const { open, mode } = props;
  if (!open || !mode) return null;
  const key =
    mode.kind === "create"
      ? "create"
      : JSON.stringify([mode.entry.environmentId, mode.entry.record.id]);
  return <EditorForm key={key} {...props} mode={mode} />;
}

function EditorForm({
  mode,
  environments,
  projects,
  modelOptions,
  resolveModelOptions,
  suggestedDomains,
  suggestedProblemGroups,
  onSubmit,
  onRefreshLatest,
  ...dialog
}: EditorDialogProps & { readonly mode: EditorMode }) {
  const gt = useGT();
  const id = useId();
  const record = mode.kind === "revise" ? mode.entry.record : undefined;
  const [{ base, refreshRequested }, setRevisionBase] = useState<{
    base: SimMemoryRecord | undefined;
    refreshRequested: boolean;
  }>(() => ({ base: record, refreshRequested: false }));
  const hasNewerRevision = record && base && record.revision > base.revision;
  if (refreshRequested && hasNewerRevision) {
    setRevisionBase({ base: record, refreshRequested: false });
  }
  const initialFields = {
    text: base?.text ?? "",
    domain: base?.domain ?? "",
    problemGroup: base?.problemGroup ?? "",
    rootCause: base?.rootCause ?? "",
    rationale: base?.rationale ?? "",
    predicted: base?.predicted ?? "",
    observed: base?.observed ?? "",
    roles: base?.roles ?? [],
    paths: base?.paths?.join("\n") ?? "",
    severity: base?.severity ?? null,
  };
  const [edits, setEdits] = useState<Partial<typeof initialFields>>(() =>
    mode.kind === "create"
      ? { domain: mode.defaultDomain ?? "", problemGroup: mode.defaultProblemGroup ?? "" }
      : {},
  );
  const draft = { ...initialFields, ...edits };
  const [modelEdit, setModelEdit] = useState<ModelIdentity>();
  const initialModel = {
    model: base?.model ?? "",
    providerInstanceId: base?.providerInstanceId,
  };
  const model = modelEdit ?? initialModel;
  const [reviseMode, setReviseMode] = useState(() =>
    mode.kind === "revise" ? (mode.defaultMode ?? "update_in_place") : "update_in_place",
  );
  const [scope, setScope] = useState(() =>
    mode.kind === "create" ? (mode.defaultScope ?? "project") : "project",
  );
  const [initialEnvironmentId] = useState(() =>
    mode.kind === "create"
      ? (mode.defaultEnvironmentId ?? environments[0]?.environmentId ?? null)
      : mode.entry.environmentId,
  );
  const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);
  function soleProjectId(destination: typeof environmentId) {
    const matches = projects.filter((project) => project.environmentId === destination);
    return matches.length === 1 ? (matches[0]?.projectId ?? null) : null;
  }

  const [projectId, setProjectId] = useState(() =>
    mode.kind === "create" ? (mode.defaultProjectId ?? soleProjectId(initialEnvironmentId)) : null,
  );
  const [validation, setValidation] = useState<string | null>(null);
  const availableProjects = projects.filter((project) => project.environmentId === environmentId);
  const selectedProject = availableProjects.find((project) => project.projectId === projectId);
  const selectedEnvironment = environments.find(
    (environment) => environment.environmentId === environmentId,
  );
  const modelEnvironmentId =
    mode.kind === "create" ? selectedEnvironment?.environmentId : mode.entry.environmentId;
  const configuredModels =
    modelEnvironmentId === undefined
      ? undefined
      : resolveModelOptions
        ? resolveModelOptions(modelEnvironmentId)
        : modelEnvironmentId === initialEnvironmentId
          ? modelOptions
          : undefined;

  function edit<Key extends keyof typeof draft>(key: Key, value: (typeof draft)[Key]) {
    setEdits((previous) => {
      const next = { ...previous };
      const rolesUnchanged =
        key === "roles" &&
        Array.isArray(value) &&
        SIM_LESSON_ROLES.every(
          (role) => value.includes(role) === initialFields.roles.includes(role),
        );
      if (value === initialFields[key] || rolesUnchanged) {
        delete next[key];
      } else {
        next[key] = value;
      }
      return next;
    });
    setValidation(null);
  }

  function refreshRevision() {
    if (mode.kind !== "revise") return;
    setRevisionBase(
      hasNewerRevision
        ? { base: record, refreshRequested: false }
        : { base, refreshRequested: true },
    );
    onRefreshLatest?.({ environmentId: mode.entry.environmentId, id: mode.entry.record.id });
  }

  function submit() {
    if (draft.text.trim() === "") {
      setValidation(gt("Enter a lesson."));
      return;
    }
    if (mode.kind === "create" && !selectedEnvironment) {
      setValidation(gt("Choose an environment."));
      return;
    }
    if (mode.kind === "create" && scope === "project" && !selectedProject) {
      setValidation(gt("Choose a project for this private memory."));
      return;
    }
    const paths = draft.paths
      .split(/\r?\n/)
      .map((path) => path.trim())
      .filter(Boolean);
    if (
      paths.length > SIM_MEMORY_MAX_PATHS ||
      paths.some((path) => !normalizeSimMemoryPath(path))
    ) {
      setValidation(gt("Enter up to 20 workspace-relative paths, one per line."));
      return;
    }
    const parsed = decodeFields({
      text: draft.text,
      domain: draft.domain.trim() || undefined,
      problemGroup: draft.problemGroup.trim() || undefined,
      rootCause: draft.rootCause.trim() || undefined,
      rationale: draft.rationale.trim() || undefined,
      predicted: draft.predicted.trim() || undefined,
      observed: draft.observed.trim() || undefined,
      roles: draft.roles.length > 0 ? draft.roles : undefined,
      paths: paths.length > 0 ? paths : undefined,
      severity: draft.severity ?? undefined,
      model: model.model.trim() || undefined,
      providerInstanceId: model.providerInstanceId,
    });
    if (Option.isNone(parsed)) {
      setValidation(gt("Check the lesson and its details before saving."));
      return;
    }
    const fields = Object.fromEntries(
      Object.entries(parsed.value).filter(([, value]) => value !== undefined),
    ) as SimMemoryFields;
    setValidation(null);
    if (mode.kind === "revise") {
      if (!base || hasNewerRevision) return;
      return onSubmit({
        kind: "revise",
        environmentId: mode.entry.environmentId,
        dto: {
          id: mode.entry.record.id,
          expectedRevision: base.revision,
          mode: reviseMode,
          fields,
        },
      });
    }
    if (!selectedEnvironment) return;
    if (scope === "global") {
      return onSubmit({
        kind: "create",
        environmentId: selectedEnvironment.environmentId,
        dto: { scope, fields },
      });
    }
    if (selectedProject) {
      return onSubmit({
        kind: "create",
        environmentId: selectedEnvironment.environmentId,
        dto: { scope, projectId: selectedProject.projectId, fields },
      });
    }
  }

  const detailLabels = {
    rootCause: gt("Root cause"),
    rationale: gt("Rationale"),
    predicted: gt("Predicted outcome"),
    observed: gt("Observed outcome"),
  };
  const roleLabels = {
    orchestrator: gt("Orchestrator"),
    planner: gt("Planner"),
    coder: gt("Coder"),
    reviewer: gt("Reviewer"),
    designer: gt("Designer"),
    inspector: gt("Inspector"),
  };
  const severityLabels = { low: gt("Low"), medium: gt("Medium"), high: gt("High") };
  return (
    <SimMemoryWriteDialog
      {...dialog}
      canEdit={dialog.canSubmit}
      canSubmit={dialog.canSubmit && (mode.kind !== "create" || selectedEnvironment !== undefined)}
      title={mode.kind === "create" ? gt("Create memory") : gt("Revise memory")}
      description={
        mode.kind === "create"
          ? gt("Save a lesson agents can reuse in future work.")
          : gt("Update this lesson in place or supersede it to preserve the previous version.")
      }
      submitLabel={
        mode.kind === "create"
          ? gt("Create memory")
          : reviseMode === "supersede"
            ? gt("Supersede memory")
            : gt("Save revision")
      }
      validation={validation}
      error={
        hasNewerRevision
          ? {
              message: gt("This memory changed. Refresh the latest version before saving."),
              reason: "revision_conflict",
            }
          : dialog.error
      }
      refresh={
        mode.kind === "revise" && (hasNewerRevision || onRefreshLatest)
          ? refreshRevision
          : undefined
      }
      onSubmit={submit}
    >
      {mode.kind === "create" ? (
        <>
          <SimMemoryChoice
            label={gt("Environment")}
            value={selectedEnvironment?.environmentId ?? null}
            placeholder={gt("Choose an environment")}
            options={environments.map(({ environmentId: value, label }) => ({ value, label }))}
            onChange={(value) => {
              setEnvironmentId(value);
              setProjectId(soleProjectId(value));
              setModelEdit({ model: model.model });
              setValidation(null);
            }}
          />
          <SimMemoryChoice
            label={gt("Scope")}
            value={scope}
            options={[
              { value: "project", label: gt("Private project") },
              { value: "global", label: gt("Global") },
            ]}
            onChange={(value) => {
              if (value !== null) setScope(value);
              setValidation(null);
            }}
          />
          {scope === "project" ? (
            <SimMemoryChoice
              label={gt("Project")}
              value={selectedProject?.projectId ?? null}
              placeholder={gt("Choose a project")}
              options={availableProjects.map(({ projectId: value, label }) => ({ value, label }))}
              onChange={(value) => {
                setProjectId(value);
                setValidation(null);
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              {gt(
                "Global memory is available to other projects on this environment. Do not include private information.",
              )}
            </p>
          )}
        </>
      ) : (
        <SimMemoryChoice
          label={gt("Revision mode")}
          value={reviseMode}
          options={[
            { value: "update_in_place", label: gt("Update in place") },
            { value: "supersede", label: gt("Supersede") },
          ]}
          onChange={(value) => {
            if (value !== null) setReviseMode(value);
          }}
        />
      )}
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-lesson`}>{gt("Lesson")}</Label>
        <Textarea
          id={`${id}-lesson`}
          value={draft.text}
          maxLength={SIM_MEMORY_MAX_TEXT_LENGTH}
          onChange={(event) => edit("text", event.currentTarget.value)}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor={`${id}-domain`}>{gt("Domain")}</Label>
          <Input
            id={`${id}-domain`}
            list={`${id}-domains`}
            value={draft.domain}
            maxLength={SIM_MEMORY_MAX_DOMAIN_LENGTH}
            onChange={(event) => edit("domain", event.currentTarget.value)}
          />
          <datalist id={`${id}-domains`}>
            {suggestedDomains.map((domain) => (
              <option key={domain} value={domain} />
            ))}
          </datalist>
        </div>
        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor={`${id}-group`}>{gt("Problem group")}</Label>
          <Input
            id={`${id}-group`}
            list={`${id}-groups`}
            value={draft.problemGroup}
            maxLength={SIM_MEMORY_MAX_GROUP_LENGTH}
            onChange={(event) => edit("problemGroup", event.currentTarget.value)}
          />
          <datalist id={`${id}-groups`}>
            {suggestedProblemGroups?.map((group) => (
              <option key={group} value={group} />
            ))}
          </datalist>
        </div>
      </div>
      <details className="min-w-0 border-t">
        <summary className="cursor-pointer py-3 text-sm font-medium">
          {gt("Additional details")}
        </summary>
        <div className="grid gap-4">
          {detailKeys.map((key) => (
            <div key={key} className="grid gap-1.5">
              <Label htmlFor={`${id}-${key}`}>{detailLabels[key]}</Label>
              <Textarea
                id={`${id}-${key}`}
                value={draft[key]}
                maxLength={SIM_MEMORY_MAX_DETAIL_LENGTH}
                onChange={(event) => edit(key, event.currentTarget.value)}
              />
            </div>
          ))}
          <SimMemoryModelField
            identity={model}
            options={configuredModels}
            onChange={(identity) =>
              setModelEdit(modelKey(identity) === modelKey(initialModel) ? undefined : identity)
            }
          />
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-paths`}>{gt("Workspace-relative paths")}</Label>
            <Textarea
              id={`${id}-paths`}
              value={draft.paths}
              onChange={(event) => edit("paths", event.currentTarget.value)}
            />
            <p className="text-xs text-muted-foreground">{gt("Enter one path per line.")}</p>
          </div>
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">{gt("Roles")}</legend>
            <div className="grid grid-cols-2 gap-2">
              {SIM_LESSON_ROLES.map((role) => (
                <div key={role} className="flex items-center gap-2">
                  <Checkbox
                    id={`${id}-${role}`}
                    nativeButton
                    render={<button type="button" />}
                    checked={draft.roles.includes(role)}
                    onCheckedChange={(checked) =>
                      edit(
                        "roles",
                        checked
                          ? [...draft.roles, role]
                          : draft.roles.filter((item) => item !== role),
                      )
                    }
                  />
                  <Label htmlFor={`${id}-${role}`}>{roleLabels[role]}</Label>
                </div>
              ))}
            </div>
          </fieldset>
          <SimMemoryChoice
            label={gt("Severity")}
            value={draft.severity ?? ""}
            options={[
              { value: "", label: gt("Not set") },
              ...SIM_LESSON_SEVERITIES.map((value) => ({ value, label: severityLabels[value] })),
            ]}
            onChange={(value) => edit("severity", value === "" ? null : value)}
          />
        </div>
      </details>
    </SimMemoryWriteDialog>
  );
}
