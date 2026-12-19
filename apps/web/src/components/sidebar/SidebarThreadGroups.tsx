import { useGT } from "gt-react";
import { useState, type FormEvent } from "react";
import { PencilIcon, PinIcon, PinOffIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import type { EnvironmentId, ScopedThreadRef } from "@egresscode/contracts";
import type { EnvironmentThreadShell } from "@egresscode/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@egresscode/client-runtime/environment";
import {
  resolveThreadGroupMembers,
  THREAD_GROUPS_EXPANDED_KEY,
} from "@egresscode/client-runtime/state/thread-groups";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Input } from "../ui/input";
import { useThreadGroups } from "./threadGroupStore";

export interface SidebarThreadGroupsProps {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly hiddenThreadKeys?: ReadonlySet<string>;
  readonly activeThreadKey: string | null;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly onNavigateToThread: (ref: ScopedThreadRef) => void;
}

export function SidebarThreadGroups({
  threads,
  hiddenThreadKeys,
  activeThreadKey,
  environmentLabelById,
  onNavigateToThread,
}: SidebarThreadGroupsProps) {
  const gt = useGT();
  const [expanded, setExpanded] = useLocalStorage(
    THREAD_GROUPS_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const {
    orderedGroups,
    error,
    writeBlocked,
    createGroup,
    renameGroup,
    setGroupPinned,
    removeGroup,
    addMember,
    removeMember,
  } = useThreadGroups();
  const [newGroupName, setNewGroupName] = useState("");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [selectedAddByGroup, setSelectedAddByGroup] = useState<Record<string, string>>({});

  const visibleThreadsByKey = new Map<string, EnvironmentThreadShell>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (hiddenThreadKeys?.has(key)) continue;
    visibleThreadsByKey.set(key, thread);
  }
  const activeThreadRef = activeThreadKey ? parseScopedThreadKey(activeThreadKey) : null;
  const activeThreadIsVisible =
    activeThreadKey !== null && visibleThreadsByKey.has(activeThreadKey);
  const showEnvironmentLabel = environmentLabelById.size > 1;

  const handleCreateSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createGroup(newGroupName)) {
      setNewGroupName("");
    }
  };

  const handleRenameSubmit = (event: FormEvent<HTMLFormElement>, groupId: string) => {
    event.preventDefault();
    if (renameGroup(groupId, editingName)) {
      setEditingGroupId(null);
      setEditingName("");
    }
  };

  const errorMessage =
    error === "incompatible_version"
      ? gt("Saved groups use a newer format on this device.")
      : error === "read_failed"
        ? gt("Could not read saved groups on this device.")
        : error === "write_failed"
          ? gt("Could not save group changes on this device.")
          : null;

  return (
    <section
      aria-label={gt("Groups")}
      data-testid="sidebar-thread-groups"
      className="mb-1 flex flex-col gap-1"
    >
      <CollapsibleSectionHeader
        expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        data-testid="sidebar-thread-groups-toggle"
        accessory={
          orderedGroups.length > 0 ? (
            <span className="shrink-0 tabular-nums text-sidebar-muted-foreground">
              {orderedGroups.length}
            </span>
          ) : undefined
        }
      >
        {gt("Groups")}
      </CollapsibleSectionHeader>
      {expanded ? (
        <div className="flex flex-col gap-2 px-1 pb-1">
          {errorMessage ? (
            <p
              role="alert"
              data-testid="sidebar-thread-groups-error"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-2xs text-destructive-foreground"
            >
              {errorMessage}
            </p>
          ) : null}
          <form onSubmit={handleCreateSubmit} className="flex items-center gap-1">
            <Input
              size="compact"
              nativeInput
              value={newGroupName}
              onChange={(event) => setNewGroupName(event.target.value)}
              placeholder={gt("New group")}
              aria-label={gt("New group name")}
              disabled={writeBlocked}
              data-testid="sidebar-thread-groups-create-input"
            />
            <Button
              type="submit"
              size="icon-xs"
              variant="ghost"
              disabled={writeBlocked || newGroupName.trim().length === 0}
              aria-label={gt("Create group")}
              data-testid="sidebar-thread-groups-create-button"
            >
              <PlusIcon className="size-3.5" aria-hidden />
            </Button>
          </form>
          {orderedGroups.length === 0 ? (
            <p className="px-1 text-2xs text-sidebar-muted-foreground">{gt("No groups yet")}</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {orderedGroups.map((group) => {
                const isEditing = editingGroupId === group.id;
                const resolved = resolveThreadGroupMembers(
                  group,
                  visibleThreadsByKey,
                  hiddenThreadKeys,
                );
                const memberKeys = new Set(group.members.map(scopedThreadKey));
                const canAddActive =
                  !writeBlocked &&
                  activeThreadRef !== null &&
                  activeThreadIsVisible &&
                  !memberKeys.has(activeThreadKey);
                const addableThreads = [...visibleThreadsByKey.entries()].filter(
                  ([key]) => !memberKeys.has(key),
                );
                const addableThreadKeys = new Set(addableThreads.map(([key]) => key));
                const rawSelectedAddKey = selectedAddByGroup[group.id] ?? "";
                const selectedAddKey = addableThreadKeys.has(rawSelectedAddKey)
                  ? rawSelectedAddKey
                  : "";

                return (
                  <div
                    key={group.id}
                    data-testid={`sidebar-thread-group-${group.id}`}
                    className="rounded-md border border-sidebar-border/60 bg-accent/20 p-1.5"
                  >
                    <div className="flex items-center gap-1">
                      {isEditing ? (
                        <form
                          onSubmit={(event) => handleRenameSubmit(event, group.id)}
                          className="flex min-w-0 flex-1 items-center gap-1"
                        >
                          <Input
                            size="compact"
                            nativeInput
                            value={editingName}
                            onChange={(event) => setEditingName(event.target.value)}
                            aria-label={gt("Rename group")}
                            disabled={writeBlocked}
                            data-testid={`sidebar-thread-group-rename-input-${group.id}`}
                          />
                          <Button
                            type="submit"
                            size="compact"
                            variant="ghost"
                            disabled={writeBlocked || editingName.trim().length === 0}
                          >
                            {gt("Save")}
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt("Cancel")}
                            onClick={() => {
                              setEditingGroupId(null);
                              setEditingName("");
                            }}
                          >
                            <XIcon className="size-3" aria-hidden />
                          </Button>
                        </form>
                      ) : (
                        <>
                          <span className="flex min-w-0 flex-1 items-center gap-1 truncate text-xs font-medium text-sidebar-foreground">
                            {group.pinned ? (
                              <PinIcon
                                className="size-3 shrink-0 text-sidebar-muted-foreground"
                                aria-hidden
                              />
                            ) : null}
                            <span className="truncate">{group.name}</span>
                          </span>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={writeBlocked}
                            aria-label={
                              group.pinned
                                ? gt("Unpin group {name}", { name: group.name })
                                : gt("Pin group {name}", { name: group.name })
                            }
                            aria-pressed={group.pinned}
                            onClick={() => setGroupPinned(group.id, !group.pinned)}
                            data-testid={`sidebar-thread-group-pin-${group.id}`}
                          >
                            {group.pinned ? (
                              <PinOffIcon className="size-3" aria-hidden />
                            ) : (
                              <PinIcon className="size-3" aria-hidden />
                            )}
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={writeBlocked}
                            aria-label={gt("Rename group {name}", { name: group.name })}
                            onClick={() => {
                              setEditingGroupId(group.id);
                              setEditingName(group.name);
                            }}
                            data-testid={`sidebar-thread-group-rename-${group.id}`}
                          >
                            <PencilIcon className="size-3" aria-hidden />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={writeBlocked}
                            aria-label={gt("Remove group {name}", { name: group.name })}
                            onClick={() => removeGroup(group.id)}
                            data-testid={`sidebar-thread-group-remove-${group.id}`}
                          >
                            <Trash2Icon className="size-3" aria-hidden />
                          </Button>
                        </>
                      )}
                    </div>
                    <div className="mt-1 flex flex-col gap-0.5">
                      {resolved.available.map((member) => {
                        const envLabel = showEnvironmentLabel
                          ? (environmentLabelById.get(member.ref.environmentId) ??
                            member.ref.environmentId)
                          : null;
                        const isActive = member.key === activeThreadKey;
                        return (
                          <div key={member.key} className="flex items-center gap-1 rounded-sm">
                            <button
                              type="button"
                              onClick={() => onNavigateToThread(member.ref)}
                              data-testid={`sidebar-thread-group-member-${member.key}`}
                              className={cn(
                                "flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-1 rounded-sm px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-sidebar-row-hover",
                                isActive
                                  ? "bg-sidebar-row-hover font-medium text-sidebar-foreground"
                                  : "text-sidebar-foreground/85",
                              )}
                            >
                              <span className="truncate">{member.thread.title}</span>
                              {envLabel ? (
                                <span className="shrink-0 text-3xs text-sidebar-muted-foreground">
                                  {envLabel}
                                </span>
                              ) : null}
                            </button>
                            <Button
                              type="button"
                              size="icon-tiny"
                              variant="ghost"
                              disabled={writeBlocked}
                              aria-label={gt("Remove {title} from {group}", {
                                title: member.thread.title,
                                group: group.name,
                              })}
                              onClick={() => removeMember(group.id, member.ref)}
                            >
                              <XIcon className="size-3" aria-hidden />
                            </Button>
                          </div>
                        );
                      })}
                      {resolved.unavailable.map((member) => (
                        <div
                          key={member.key}
                          data-testid={`sidebar-thread-group-unavailable-${member.key}`}
                          className="flex items-center gap-1 px-1.5 py-0.5 text-2xs text-sidebar-muted-foreground"
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {gt("Unavailable")}: {member.key}
                          </span>
                          <Button
                            type="button"
                            size="icon-tiny"
                            variant="ghost"
                            disabled={writeBlocked}
                            aria-label={gt("Remove unavailable thread from {group}", {
                              group: group.name,
                            })}
                            onClick={() => removeMember(group.id, member.ref)}
                          >
                            <XIcon className="size-3" aria-hidden />
                          </Button>
                        </div>
                      ))}
                      {resolved.available.length === 0 && resolved.unavailable.length === 0 ? (
                        <p className="px-1.5 py-0.5 text-2xs text-sidebar-muted-foreground">
                          {gt("No threads in group")}
                        </p>
                      ) : null}
                    </div>
                    {canAddActive || (!writeBlocked && addableThreads.length > 0) ? (
                      <div className="mt-1 flex flex-col gap-1">
                        {canAddActive && activeThreadRef ? (
                          <Button
                            type="button"
                            size="compact"
                            variant="ghost"
                            onClick={() => addMember(group.id, activeThreadRef)}
                            data-testid={`sidebar-thread-group-add-current-${group.id}`}
                          >
                            {gt("Add current thread")}
                          </Button>
                        ) : null}
                        {!writeBlocked && addableThreads.length > 0 ? (
                          <div className="flex items-center gap-1">
                            <select
                              aria-label={gt("Add thread to {name}", { name: group.name })}
                              value={selectedAddKey}
                              onChange={(event) => {
                                const value = event.target.value;
                                setSelectedAddByGroup((current) => ({
                                  ...current,
                                  [group.id]: value,
                                }));
                              }}
                              className="h-6 min-w-0 flex-1 rounded-md border border-sidebar-border bg-transparent px-1.5 text-2xs text-sidebar-foreground outline-none"
                              data-testid={`sidebar-thread-group-select-${group.id}`}
                            >
                              <option value="">{gt("Add thread...")}</option>
                              {addableThreads.map(([key, thread]) => {
                                const envLabel = showEnvironmentLabel
                                  ? (environmentLabelById.get(thread.environmentId) ??
                                    thread.environmentId)
                                  : null;
                                return (
                                  <option key={key} value={key}>
                                    {envLabel ? `${thread.title} (${envLabel})` : thread.title}
                                  </option>
                                );
                              })}
                            </select>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={!selectedAddKey}
                              aria-label={gt("Add selected thread to {name}", { name: group.name })}
                              onClick={() => {
                                if (!selectedAddKey || !addableThreadKeys.has(selectedAddKey)) {
                                  return;
                                }
                                const ref = parseScopedThreadKey(selectedAddKey);
                                if (!ref) return;
                                addMember(group.id, ref);
                                setSelectedAddByGroup((current) => ({
                                  ...current,
                                  [group.id]: "",
                                }));
                              }}
                              data-testid={`sidebar-thread-group-add-button-${group.id}`}
                            >
                              <PlusIcon className="size-3" aria-hidden />
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
