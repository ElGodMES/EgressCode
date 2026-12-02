import { resolveSimMemoryLineage } from "@egresscode/client-runtime/sim-memory-presentation";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@egresscode/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../../test/render";
import { SimMemoryConfirmActionDialog } from "./SimMemoryConfirmActionDialog";
import { SimMemoryDetailSheet } from "./SimMemoryDetailSheet";
import { SimMemoryEditorDialog } from "./SimMemoryEditorDialog";
import { SimMemoryObservationDialog } from "./SimMemoryObservationDialog";
import type {
  SimMemoryEditorDialogProps,
  SimMemoryEnvironmentRecord,
} from "./simMemoryLedger.logic";

const environmentId = EnvironmentId.make("machine-a");
const otherEnvironmentId = EnvironmentId.make("machine-b");
const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");
const providerInstanceId = ProviderInstanceId.make("provider-a");
const environments = [{ environmentId, label: "Machine A" }];
const projects = [
  { environmentId, projectId, label: "Private project A" },
  { environmentId: otherEnvironmentId, projectId: otherProjectId, label: "Other machine project" },
];
const entry: SimMemoryEnvironmentRecord = {
  environmentId,
  record: {
    id: "memory-a",
    lessonId: "lesson-a",
    projectId,
    scope: "project",
    text: "Run focused tests",
    date: "2026-11-28",
    updatedAt: "2026-11-28T10:00:00.000Z",
    occurrences: 1,
    revision: 2,
    status: "active",
    modelStats: [],
  },
};

function editor(props: Partial<SimMemoryEditorDialogProps> = {}) {
  return (
    <SimMemoryEditorDialog
      open
      mode={{ kind: "create", defaultEnvironmentId: environmentId, defaultProjectId: projectId }}
      environments={environments}
      projects={projects}
      suggestedDomains={["coding"]}
      canSubmit
      onOpenChange={() => {}}
      onSubmit={() => {}}
      {...props}
    />
  );
}

it("validates the lesson and defaults creation to a private project", async () => {
  const onSubmit = vi.fn();
  await using _screen = await render(editor({ onSubmit }));
  const save = page.getByRole("button", { name: "Create memory" });
  await userEvent.fill(page.getByRole("textbox", { name: "Lesson" }), "    ");
  await save.click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a lesson.");
  expect(onSubmit).not.toHaveBeenCalled();

  await userEvent.fill(page.getByRole("textbox", { name: "Lesson" }), "  Keep   tests focused  ");
  await userEvent.fill(page.getByLabelText("Domain"), "release checks");
  await save.click();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    kind: "create",
    environmentId,
    dto: {
      scope: "project",
      projectId,
      fields: { text: "Keep tests focused", domain: "release checks" },
    },
  });
});

it("does not silently replace a project that is no longer available", async () => {
  const onSubmit = vi.fn();
  const mode = {
    kind: "create",
    defaultEnvironmentId: environmentId,
    defaultProjectId: projectId,
  } as const;
  await using screen = await render(editor({ mode, onSubmit }));
  await userEvent.fill(page.getByRole("textbox", { name: "Lesson" }), "A private draft");
  await screen.rerender(
    editor({
      mode,
      onSubmit,
      projects: [{ environmentId, projectId: otherProjectId, label: "Another project" }],
    }),
  );
  await page.getByRole("button", { name: "Create memory" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Choose a project for this private memory.");
  expect(onSubmit).not.toHaveBeenCalled();
});

it("pins a sole private project to the draft until the user chooses another", async () => {
  const onSubmit = vi.fn();
  const mode = { kind: "create", defaultEnvironmentId: environmentId } as const;
  await using screen = await render(editor({ mode, onSubmit }));
  const project = page.getByRole("combobox", { name: "Project" });
  const lesson = page.getByRole("textbox", { name: "Lesson" });
  const save = page.getByRole("button", { name: "Create memory" });
  await expect.element(project).toHaveTextContent("Private project A");
  await userEvent.fill(lesson, "A private draft");
  await screen.rerender(
    editor({
      mode,
      onSubmit,
      projects: [{ environmentId, projectId: otherProjectId, label: "Private project B" }],
    }),
  );

  await save.click();
  expect(onSubmit).not.toHaveBeenCalled();
  await expect.element(project).toHaveTextContent("Choose a project");
  await expect.element(lesson).toHaveValue("A private draft");

  await project.click();
  await page.getByRole("option", { name: "Private project B" }).click();
  await save.click();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    kind: "create",
    environmentId,
    dto: { scope: "project", projectId: otherProjectId, fields: { text: "A private draft" } },
  });
});

it("does not carry a provider instance across environment changes", async () => {
  const onSubmit = vi.fn();
  await using _screen = await render(
    editor({
      onSubmit,
      environments: [...environments, { environmentId: otherEnvironmentId, label: "Machine B" }],
      modelOptions: [{ model: "remote-model", providerInstanceId }],
    }),
  );
  await userEvent.fill(page.getByRole("textbox", { name: "Lesson" }), "A private draft");
  await page.getByText("Additional details", { exact: true }).click();
  await page.getByRole("combobox", { name: "Configured model" }).click();
  await page.getByRole("option", { name: /remote-model/ }).click();
  await page.getByRole("combobox", { name: "Environment" }).click();
  await page.getByRole("option", { name: "Machine B" }).click();
  await expect
    .element(page.getByRole("combobox", { name: "Configured model" }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Create memory" }).click();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    kind: "create",
    environmentId: otherEnvironmentId,
    dto: {
      scope: "project",
      projectId: otherProjectId,
      fields: { text: "A private draft", model: "remote-model" },
    },
  });
});

it("rejects absolute paths before saving", async () => {
  const onSubmit = vi.fn();
  await using _screen = await render(editor({ onSubmit }));
  await userEvent.fill(page.getByRole("textbox", { name: "Lesson" }), "Keep files in scope");
  await page.getByText("Additional details", { exact: true }).click();
  const paths = page.getByRole("textbox", { name: "Workspace-relative paths" });
  await userEvent.fill(paths, "C:/private/notes.ts");
  await page.getByRole("button", { name: "Create memory" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Enter up to 20 workspace-relative paths, one per line.");
  expect(onSubmit).not.toHaveBeenCalled();

  await userEvent.fill(paths, "src/notes.ts");
  await page.getByRole("button", { name: "Create memory" }).click();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      dto: expect.objectContaining({
        fields: { text: "Keep files in scope", paths: ["src/notes.ts"] },
      }),
    }),
  );
});

it.each(["Cancel", "Escape"])("discards the unsaved form on %s", async (dismiss) => {
  const onSubmit = vi.fn();
  function Example() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen
        </button>
        {editor({ open, onOpenChange: setOpen, onSubmit })}
      </>
    );
  }

  await using _screen = await render(<Example />);
  await userEvent.fill(page.getByRole("textbox", { name: "Lesson" }), "Unsaved changes");
  if (dismiss === "Cancel") await page.getByRole("button", { name: "Cancel" }).click();
  else await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(onSubmit).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Reopen" }).click();
  await expect.element(page.getByRole("textbox", { name: "Lesson" })).toHaveValue("");
});

it("prevents read-only clients from saving even if the form is submitted directly", async () => {
  const onSubmit = vi.fn();
  await using _screen = await render(
    editor({ canSubmit: false, readOnlyReason: "Operate access required", onSubmit }),
  );
  await expect.element(page.getByRole("alert")).toHaveTextContent("Operate access required");
  await expect.element(page.getByRole("textbox", { name: "Lesson" })).toBeDisabled();
  await page.getByText("Additional details", { exact: true }).click();
  await expect.element(page.getByRole("checkbox", { name: "Coder" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Create memory" })).toBeDisabled();
  await act(() => {
    document.querySelector("form")?.requestSubmit();
  });
  expect(onSubmit).not.toHaveBeenCalled();
});

it("locks writes and dismissal while an observation is pending", async () => {
  const pending = Promise.withResolvers<void>();
  const onSubmit = vi.fn(() => pending.promise);
  const onOpenChange = vi.fn();
  await using _screen = await render(
    <SimMemoryObservationDialog
      open
      entry={entry}
      modelOptions={[
        { model: "model-one", providerLabel: "Managed provider", providerInstanceId },
        { model: "model-one", providerLabel: "Other provider" },
      ]}
      canSubmit
      onSubmit={onSubmit}
      onOpenChange={onOpenChange}
    />,
  );
  await page.getByRole("button", { name: "Save observation" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a model.");
  await page.getByRole("combobox", { name: "Configured model" }).click();
  await page.getByRole("option", { name: "model-one · Managed provider" }).click();
  await page.getByRole("combobox", { name: "Result" }).click();
  await page.getByRole("option", { name: "Retry" }).click();
  await page.getByRole("button", { name: "Save observation" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Enter an observation summary.");
  await userEvent.fill(
    page.getByRole("textbox", { name: "Observation summary" }),
    "  Needed   a retry ",
  );
  await act(() => {
    const form = document.querySelector("form");
    form?.requestSubmit();
    form?.requestSubmit();
  });
  await expect.element(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    kind: "recordObservation",
    environmentId,
    dto: {
      id: entry.record.id,
      result: "retry",
      model: "model-one",
      providerInstanceId,
      summary: "Needed a retry",
    },
  });
  await act(() => pending.resolve());
  await expect.element(page.getByRole("button", { name: "Save observation" })).toBeEnabled();
});

it("requires explicit recovery before saving against a background revision", async () => {
  const onSubmit = vi.fn();
  const onRefreshLatest = vi.fn();
  const original = { ...entry, record: { ...entry.record, rationale: "Original rationale" } };
  await using screen = await render(
    editor({ mode: { kind: "revise", entry: original }, onSubmit, onRefreshLatest }),
  );
  const lesson = page.getByRole("textbox", { name: "Lesson" });
  const save = page.getByRole("button", { name: "Save revision" });
  await userEvent.fill(lesson, "Keep my edit");
  await screen.rerender(
    editor({
      mode: {
        kind: "revise",
        entry: {
          ...entry,
          record: { ...entry.record, revision: 3, rationale: "Another writer's rationale" },
        },
      },
      onSubmit,
      onRefreshLatest,
    }),
  );

  await act(() => document.querySelector("form")?.requestSubmit());
  expect(onSubmit).not.toHaveBeenCalled();
  await expect.element(save).toBeDisabled();
  await expect.element(lesson).toHaveValue("Keep my edit");

  await page.getByRole("button", { name: "Refresh latest" }).click();
  expect(onRefreshLatest).toHaveBeenCalledExactlyOnceWith({ environmentId, id: entry.record.id });
  await save.click();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    kind: "revise",
    environmentId,
    dto: {
      id: entry.record.id,
      expectedRevision: 3,
      mode: "update_in_place",
      fields: { text: "Keep my edit", rationale: "Another writer's rationale" },
    },
  });

  await screen.rerender(
    editor({
      mode: { kind: "revise", entry: { ...entry, record: { ...entry.record, revision: 4 } } },
      onSubmit,
      onRefreshLatest,
    }),
  );
  await expect.element(save).toBeDisabled();
  await act(() => document.querySelector("form")?.requestSubmit());
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

it.each([
  { name: "no original roles", initialRoles: undefined, roleLabel: "Coder" },
  {
    name: "restored roles in a different order",
    initialRoles: ["planner", "coder"] as const,
    roleLabel: "Planner",
  },
])(
  "retains a concurrent Reviewer role after reverting a draft role toggle ($name)",
  async ({ initialRoles, roleLabel }) => {
    const onSubmit = vi.fn();
    const original: SimMemoryEnvironmentRecord = {
      ...entry,
      record: { ...entry.record, roles: initialRoles },
    };
    await using screen = await render(
      editor({ mode: { kind: "revise", entry: original }, onSubmit }),
    );
    const lesson = page.getByRole("textbox", { name: "Lesson" });
    await userEvent.fill(lesson, "Keep my edit");
    await page.getByText("Additional details", { exact: true }).click();
    const role = page.getByRole("checkbox", { name: roleLabel });
    await role.click();
    await role.click();

    const updatedRoles = [...(initialRoles ?? []), "reviewer"] as const;
    const updatedEntry: SimMemoryEnvironmentRecord = {
      ...entry,
      record: { ...entry.record, revision: 3, roles: updatedRoles },
    };
    await screen.rerender(editor({ mode: { kind: "revise", entry: updatedEntry }, onSubmit }));
    await page.getByRole("button", { name: "Refresh latest" }).click();
    await page.getByRole("button", { name: "Save revision" }).click();

    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
      kind: "revise",
      environmentId,
      dto: {
        id: entry.record.id,
        expectedRevision: 3,
        mode: "update_in_place",
        fields: { text: "Keep my edit", roles: updatedRoles },
      },
    });
  },
);

it("keeps the refreshed model and provider after reverting a configured model selection", async () => {
  const onSubmit = vi.fn();
  const originalModel = { model: "model-a", providerInstanceId };
  const alternateModel = {
    model: "model-a",
    providerInstanceId: ProviderInstanceId.make("provider-b"),
  };
  const refreshedModel = {
    model: "model-c",
    providerInstanceId: ProviderInstanceId.make("provider-c"),
  };
  const modelOptions = [originalModel, alternateModel, refreshedModel];
  const original: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, ...originalModel },
  };
  await using screen = await render(
    editor({ mode: { kind: "revise", entry: original }, modelOptions, onSubmit }),
  );
  const lesson = page.getByRole("textbox", { name: "Lesson" });
  await userEvent.fill(lesson, "Keep my edit");
  await page.getByText("Additional details", { exact: true }).click();
  const configuredModel = page.getByRole("combobox", { name: "Configured model" });
  await configuredModel.click();
  await page.getByRole("option", { name: "model-a · provider-b" }).click();
  await expect.element(configuredModel).toHaveTextContent("model-a · provider-b");
  await configuredModel.click();
  await page.getByRole("option", { name: "model-a · provider-a" }).click();

  const updatedEntry: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, ...refreshedModel, revision: 3 },
  };
  await screen.rerender(
    editor({ mode: { kind: "revise", entry: updatedEntry }, modelOptions, onSubmit }),
  );
  const save = page.getByRole("button", { name: "Save revision" });
  await expect.element(save).toBeDisabled();
  await page.getByRole("button", { name: "Refresh latest" }).click();
  expect(onSubmit).not.toHaveBeenCalled();
  await save.click();

  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    kind: "revise",
    environmentId,
    dto: {
      id: entry.record.id,
      expectedRevision: 3,
      mode: "update_in_place",
      fields: { text: "Keep my edit", ...refreshedModel },
    },
  });
});

it("retains the draft on conflict and submits the refreshed revision when superseding", async () => {
  const onSubmit = vi.fn<SimMemoryEditorDialogProps["onSubmit"]>();
  const onRefresh = vi.fn();
  function Example() {
    const [revision, setRevision] = useState(2);
    const [stale, setStale] = useState(false);
    return editor({
      mode: { kind: "revise", entry: { ...entry, record: { ...entry.record, revision } } },
      error: stale ? { message: "This memory changed.", reason: "revision_conflict" } : null,
      onSubmit(submission) {
        onSubmit(submission);
        if (revision === 2) setStale(true);
      },
      onRefreshLatest(key) {
        onRefresh(key);
        setRevision(3);
        setStale(false);
      },
    });
  }

  await using _screen = await render(<Example />);
  const lesson = page.getByRole("textbox", { name: "Lesson" });
  await expect.element(lesson).toHaveValue(entry.record.text);
  await userEvent.fill(lesson, "Keep my draft");
  await page.getByRole("button", { name: "Save revision" }).click();
  await expect.element(page.getByRole("button", { name: "Save revision" })).toBeDisabled();
  await expect.element(lesson).toHaveValue("Keep my draft");
  await page.getByRole("button", { name: "Refresh latest" }).click();
  expect(onRefresh).toHaveBeenCalledExactlyOnceWith({ environmentId, id: entry.record.id });
  await expect.element(lesson).toHaveValue("Keep my draft");
  await page.getByRole("combobox", { name: "Revision mode" }).click();
  await page.getByRole("option", { name: "Supersede", exact: true }).click();
  await page.getByRole("button", { name: "Supersede memory" }).click();
  expect(onSubmit.mock.calls.map(([submission]) => submission)).toEqual([
    {
      kind: "revise",
      environmentId,
      dto: {
        id: entry.record.id,
        expectedRevision: 2,
        mode: "update_in_place",
        fields: { text: "Keep my draft" },
      },
    },
    {
      kind: "revise",
      environmentId,
      dto: {
        id: entry.record.id,
        expectedRevision: 3,
        mode: "supersede",
        fields: { text: "Keep my draft" },
      },
    },
  ]);
});

it("discloses promotion and limits the reverse move to projects in this environment", async () => {
  const onSubmit = vi.fn();
  const shared = { open: true, projects, canSubmit: true, onSubmit, onOpenChange: () => {} };
  await using screen = await render(
    <SimMemoryConfirmActionDialog {...shared} action={{ kind: "promote", entry }} />,
  );
  await expect
    .element(page.getByRole("dialog"))
    .toHaveAccessibleDescription(
      /Other projects on this environment will be able to find and use this memory/,
    );
  await page.getByRole("button", { name: "Promote to global memory" }).click();
  const globalEntry: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, revision: 3, scope: "global", projectId: undefined },
  };
  await screen.rerender(
    <SimMemoryConfirmActionDialog {...shared} action={{ kind: "demote", entry: globalEntry }} />,
  );
  const demote = page.getByRole("button", { name: "Move to a private project" });
  await demote.click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Choose a destination project.");
  expect(onSubmit).toHaveBeenCalledTimes(1);
  await page.getByRole("combobox", { name: "Destination project" }).click();
  await expect
    .element(page.getByRole("option", { name: "Other machine project" }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "Private project A" }).click();
  await demote.click();
  expect(onSubmit.mock.calls.map(([submission]) => submission)).toEqual([
    {
      kind: "setScope",
      environmentId,
      dto: { id: entry.record.id, expectedRevision: 2, scope: "global" },
    },
    {
      kind: "setScope",
      environmentId,
      dto: { id: entry.record.id, expectedRevision: 3, scope: "project", projectId },
    },
  ]);
});

it("does not promote a newer revision whose rationale changed while confirmation was open", async () => {
  const onSubmit = vi.fn();
  const shared = { open: true, projects, canSubmit: true, onSubmit, onOpenChange: () => {} };
  await using screen = await render(
    <SimMemoryConfirmActionDialog {...shared} action={{ kind: "promote", entry }} />,
  );
  const updatedEntry: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, revision: 3, rationale: "Private details added by another writer" },
  };
  await screen.rerender(
    <SimMemoryConfirmActionDialog {...shared} action={{ kind: "promote", entry: updatedEntry }} />,
  );

  const promote = page.getByRole("button", { name: "Promote to global memory" });
  const clickPromotion = async () => {
    const button = await promote.element();
    await act(() => (button as HTMLButtonElement).click());
  };
  await clickPromotion();
  expect(onSubmit).not.toHaveBeenCalled();
  await expect.element(promote).toBeDisabled();

  const refresh = page.getByRole("button", { name: "Refresh latest" });
  await refresh.click();
  await expect.element(page.getByText("Private details added by another writer")).toBeVisible();
  await expect.element(promote).toBeEnabled();
  expect(onSubmit).not.toHaveBeenCalled();

  const latestEntry: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, revision: 4, rationale: "Revised rationale for sharing" },
  };
  await screen.rerender(
    <SimMemoryConfirmActionDialog {...shared} action={{ kind: "promote", entry: latestEntry }} />,
  );
  await clickPromotion();
  expect(onSubmit).not.toHaveBeenCalled();
  await expect.element(promote).toBeDisabled();
  await expect.element(page.getByText("Revised rationale for sharing")).not.toBeInTheDocument();

  await refresh.click();
  await expect.element(page.getByText("Revised rationale for sharing")).toBeVisible();
  expect(onSubmit).not.toHaveBeenCalled();
  await promote.click();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    kind: "setScope",
    environmentId,
    dto: { id: entry.record.id, expectedRevision: 4, scope: "global" },
  });
});

it.each([
  {
    field: "summary",
    initialEvidence: { injections: 0, lastObservedSummary: "Original observation" },
    change: { lastObservedSummary: "Private observation added later" },
    reviewedText: "Private observation added later",
    previousText: "Original observation",
  },
  {
    field: "provider instance with a summary",
    initialEvidence: { injections: 0, lastObservedSummary: "Original observation" },
    change: { providerInstanceId: ProviderInstanceId.make("provider-b") },
    reviewedText: "Provider instance ID provider-b",
    previousText: "Provider instance ID provider-a",
  },
  {
    field: "provider instance without a summary",
    initialEvidence: { injections: 1 },
    change: { providerInstanceId: ProviderInstanceId.make("provider-b") },
    reviewedText: "Provider instance ID provider-b",
    previousText: "Provider instance ID provider-a",
  },
])(
  "requires renewed promotion consent when same-revision model evidence changes its $field",
  async ({ initialEvidence, change, reviewedText, previousText }) => {
    const onSubmit = vi.fn();
    const shared = { open: true, projects, canSubmit: true, onSubmit, onOpenChange: () => {} };
    const modelStat = {
      model: "model-one",
      providerInstanceId,
      passes: 0,
      fails: 0,
      retries: 0,
      transferStatus: "untested",
      ...initialEvidence,
    } as const;
    function confirmation(modelStat: SimMemoryEnvironmentRecord["record"]["modelStats"][number]) {
      return (
        <SimMemoryConfirmActionDialog
          {...shared}
          action={{
            kind: "promote",
            entry: {
              ...entry,
              record: { ...entry.record, modelStats: [modelStat] },
            },
          }}
        />
      );
    }
    await using screen = await render(confirmation(modelStat));
    const promote = page.getByRole("button", { name: "Promote to global memory" });

    await screen.rerender(confirmation({ ...modelStat }));
    await expect.element(promote).toBeEnabled();

    await screen.rerender(confirmation({ ...modelStat, ...change }));
    const button = await promote.element();
    await act(() => (button as HTMLButtonElement).click());
    expect(onSubmit).not.toHaveBeenCalled();
    await expect.element(promote).toBeDisabled();
    const previousDetail = page.getByText(previousText, { exact: true });
    const refreshedDetail = page.getByText(reviewedText, { exact: true });
    await expect.element(previousDetail).toBeVisible();
    await expect.element(refreshedDetail).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Refresh latest" }).click();
    await expect.element(page.getByText("model-one", { exact: true })).toBeVisible();
    await expect.element(refreshedDetail).toBeVisible();
    await expect.element(previousDetail).not.toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    await promote.click();
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
      kind: "setScope",
      environmentId,
      dto: { id: entry.record.id, expectedRevision: entry.record.revision, scope: "global" },
    });
  },
);

it("can reactivate a retired memory using its latest revision", async () => {
  const onSubmit = vi.fn();
  const shared = { open: true, projects, canSubmit: true, onSubmit, onOpenChange: () => {} };
  await using screen = await render(
    <SimMemoryConfirmActionDialog {...shared} action={{ kind: "retire", entry }} />,
  );
  await page.getByRole("button", { name: "Retire memory" }).click();
  const retiredEntry: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, revision: 3, status: "retired" },
  };
  await screen.rerender(
    <SimMemoryConfirmActionDialog
      {...shared}
      action={{ kind: "reactivate", entry: retiredEntry }}
    />,
  );
  await page.getByRole("button", { name: "Reactivate memory" }).click();
  expect(onSubmit.mock.calls.map(([submission]) => submission)).toEqual([
    {
      kind: "setStatus",
      environmentId,
      dto: { id: entry.record.id, expectedRevision: 2, status: "retired" },
    },
    {
      kind: "setStatus",
      environmentId,
      dto: { id: entry.record.id, expectedRevision: 3, status: "active" },
    },
  ]);
});

it("hides scope and mutation actions on superseded records in the detail sheet", async () => {
  const fullPermissions = {
    canCreate: true,
    canRevise: true,
    canSetScope: true,
    canSetStatus: true,
    canRecordObservation: true,
  };
  const projectSuperseded: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, scope: "project", projectId, status: "superseded" },
  };
  const globalSuperseded: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, id: "memory-global", scope: "global", status: "superseded" },
  };
  const lineageSuperseded: SimMemoryEnvironmentRecord = {
    ...entry,
    record: { ...entry.record, id: "memory-parent", scope: "project", projectId, status: "active" },
  };
  const successor: SimMemoryEnvironmentRecord = {
    ...entry,
    record: {
      ...entry.record,
      id: "memory-child",
      scope: "project",
      projectId,
      supersedesId: lineageSuperseded.record.id,
      status: "active",
    },
  };
  const renderSheet = (
    target: SimMemoryEnvironmentRecord,
    entries = [target],
    permissions = fullPermissions,
  ) => (
    <SimMemoryDetailSheet
      entry={target}
      open
      lineage={resolveSimMemoryLineage(entries, target)}
      permissions={permissions}
      onClose={vi.fn()}
      onSelectRecord={vi.fn()}
      onRevise={vi.fn()}
      onRecordObservation={vi.fn()}
      onRequestScopeChange={vi.fn()}
      onRequestStatusChange={vi.fn()}
    />
  );

  await using screen = await render(renderSheet(projectSuperseded));
  const sheet = page.getByRole("dialog", { name: "Memory record" });
  await expect.element(sheet.getByRole("button", { name: "Record observation" })).toBeVisible();
  for (const label of [
    "Revise",
    "Supersede",
    "Promote to global",
    "Move to project",
    "Retire",
    "Reactivate",
  ]) {
    await expect.element(sheet.getByRole("button", { name: label })).not.toBeInTheDocument();
  }

  await screen.rerender(renderSheet(globalSuperseded));
  await expect.element(sheet.getByRole("button", { name: "Record observation" })).toBeVisible();
  await expect
    .element(sheet.getByRole("button", { name: "Move to project" }))
    .not.toBeInTheDocument();
  await expect
    .element(sheet.getByRole("button", { name: "Promote to global" }))
    .not.toBeInTheDocument();

  await screen.rerender(renderSheet(lineageSuperseded, [lineageSuperseded, successor]));
  await expect.element(sheet.getByRole("button", { name: "Record observation" })).toBeVisible();
  await expect
    .element(sheet.getByRole("button", { name: "Promote to global" }))
    .not.toBeInTheDocument();

  await screen.rerender(
    renderSheet(projectSuperseded, [projectSuperseded], {
      ...fullPermissions,
      canRecordObservation: false,
    }),
  );
  await expect
    .element(sheet.getByRole("button", { name: "Record observation" }))
    .not.toBeInTheDocument();
  expect(sheet.element().querySelector("div.border-t.pt-3")).toBeNull();

  await screen.rerender(renderSheet(entry));
  await expect.element(sheet.getByRole("button", { name: "Promote to global" })).toBeVisible();
  await screen.rerender(
    renderSheet({ ...entry, record: { ...entry.record, scope: "global", projectId: undefined } }),
  );
  await expect.element(sheet.getByRole("button", { name: "Move to project" })).toBeVisible();
});
