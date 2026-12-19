import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import type { EnvironmentThreadShell } from "@egresscode/client-runtime/state/shell";
import { scopedThreadKey, scopeThreadRef } from "@egresscode/client-runtime/environment";
import { resolveThreadGroupMembers } from "@egresscode/client-runtime/state/thread-groups";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { useMobileThreadGroups } from "./threadGroupStore";

export interface ThreadGroupsSectionProps {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly hiddenThreadKeys?: ReadonlySet<string>;
  readonly selectedThreadKey: string | null;
  readonly environmentLabelById: ReadonlyMap<string, string>;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}

export function ThreadGroupsSection({
  threads,
  hiddenThreadKeys,
  selectedThreadKey,
  environmentLabelById,
  onSelectThread,
}: ThreadGroupsSectionProps) {
  const gt = useGT();
  const {
    orderedGroups,
    ready,
    error,
    writeBlocked,
    createGroup,
    renameGroup,
    setGroupPinned,
    removeGroup,
    addMember,
    removeMember,
  } = useMobileThreadGroups();
  const [expanded, setExpanded] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");

  const visibleThreadsByKey = new Map<string, EnvironmentThreadShell>();
  for (const thread of threads) {
    if (thread.archivedAt !== null) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (hiddenThreadKeys?.has(key)) continue;
    visibleThreadsByKey.set(key, thread);
  }
  const selectedThread =
    selectedThreadKey !== null ? (visibleThreadsByKey.get(selectedThreadKey) ?? null) : null;
  const showEnvironmentLabel = environmentLabelById.size > 1;
  const disabled = !ready || writeBlocked;

  const errorMessage =
    error === "incompatible_version"
      ? gt("Saved groups use a newer format on this device.")
      : error === "read_failed"
        ? gt("Could not read saved groups on this device.")
        : error === "write_failed"
          ? gt("Could not save group changes on this device.")
          : null;

  const handleCreate = () => {
    if (createGroup(newGroupName)) {
      setNewGroupName("");
    }
  };

  const handleRename = (groupId: string) => {
    if (renameGroup(groupId, editingName)) {
      setEditingGroupId(null);
      setEditingName("");
    }
  };

  return (
    <View testID="mobile-thread-groups" className="mb-2 px-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        testID="mobile-thread-groups-toggle"
        onPress={() => setExpanded((current) => !current)}
        className="flex-row items-center justify-between rounded-lg px-2 py-2 active:opacity-70"
      >
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={12}
            tintColorClassName="accent-drawer-foreground-muted"
          />
          <Text className="text-xs font-medium text-drawer-foreground-muted">{gt("Groups")}</Text>
        </View>
        {orderedGroups.length > 0 ? (
          <Text className="text-xs tabular-nums text-drawer-foreground-muted">
            {orderedGroups.length}
          </Text>
        ) : null}
      </Pressable>
      {expanded ? (
        <View className="gap-2 px-1 pb-2">
          {errorMessage ? (
            <Text
              accessibilityRole="alert"
              testID="mobile-thread-groups-error"
              className="rounded-lg bg-danger/10 px-2.5 py-1.5 text-xs text-danger"
            >
              {errorMessage}
            </Text>
          ) : null}
          <View className="flex-row items-center gap-2">
            <AppTextInput
              testID="mobile-thread-groups-create-input"
              value={newGroupName}
              onChangeText={setNewGroupName}
              onSubmitEditing={handleCreate}
              placeholder={gt("New group")}
              accessibilityLabel={gt("New group name")}
              editable={!disabled}
              className="min-h-9 flex-1 rounded-lg px-2.5 py-1.5 text-sm"
            />
            <Button
              size="compact"
              label={gt("Create")}
              disabled={disabled || newGroupName.trim().length === 0}
              onPress={handleCreate}
            />
          </View>
          {orderedGroups.length === 0 ? (
            <Text className="px-1 text-xs text-drawer-foreground-muted">{gt("No groups yet")}</Text>
          ) : (
            orderedGroups.map((group) => {
              const isEditing = editingGroupId === group.id;
              const resolved = resolveThreadGroupMembers(
                group,
                visibleThreadsByKey,
                hiddenThreadKeys,
              );
              const memberKeys = new Set(group.members.map(scopedThreadKey));
              const canAddSelected =
                !disabled &&
                selectedThread !== null &&
                selectedThreadKey !== null &&
                !memberKeys.has(selectedThreadKey);

              return (
                <View
                  key={group.id}
                  testID={`mobile-thread-group-${group.id}`}
                  className="gap-1.5 rounded-xl border border-border px-2.5 py-2"
                >
                  {isEditing ? (
                    <View className="flex-row items-center gap-1.5">
                      <AppTextInput
                        testID={`mobile-thread-group-rename-input-${group.id}`}
                        value={editingName}
                        onChangeText={setEditingName}
                        onSubmitEditing={() => handleRename(group.id)}
                        accessibilityLabel={gt("Rename group")}
                        editable={!disabled}
                        className="min-h-9 flex-1 rounded-lg px-2 py-1 text-sm"
                      />
                      <Button
                        size="compact"
                        label={gt("Save")}
                        disabled={disabled || editingName.trim().length === 0}
                        onPress={() => handleRename(group.id)}
                      />
                      <Button
                        size="compact"
                        tone="text"
                        label={gt("Cancel")}
                        onPress={() => {
                          setEditingGroupId(null);
                          setEditingName("");
                        }}
                      />
                    </View>
                  ) : (
                    <View className="flex-row items-center justify-between gap-2">
                      <View className="min-w-0 flex-1 flex-row items-center gap-1">
                        {group.pinned ? (
                          <SymbolView
                            name="pin"
                            size={12}
                            tintColorClassName="accent-drawer-foreground-muted"
                          />
                        ) : null}
                        <Text className="truncate text-sm font-medium text-foreground">
                          {group.name}
                        </Text>
                      </View>
                      <View className="flex-row items-center gap-1">
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            group.pinned
                              ? gt("Unpin group {name}", { name: group.name })
                              : gt("Pin group {name}", { name: group.name })
                          }
                          disabled={disabled}
                          testID={`mobile-thread-group-pin-${group.id}`}
                          onPress={() => setGroupPinned(group.id, !group.pinned)}
                          className="p-1 active:opacity-70"
                        >
                          <SymbolView
                            name={group.pinned ? "pin.slash" : "pin"}
                            size={14}
                            tintColorClassName="accent-drawer-foreground-muted"
                          />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt("Rename group {name}", { name: group.name })}
                          disabled={disabled}
                          testID={`mobile-thread-group-rename-${group.id}`}
                          onPress={() => {
                            setEditingGroupId(group.id);
                            setEditingName(group.name);
                          }}
                          className="p-1 active:opacity-70"
                        >
                          <SymbolView
                            name="pencil"
                            size={14}
                            tintColorClassName="accent-drawer-foreground-muted"
                          />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt("Remove group {name}", { name: group.name })}
                          disabled={disabled}
                          testID={`mobile-thread-group-remove-${group.id}`}
                          onPress={() => removeGroup(group.id)}
                          className="p-1 active:opacity-70"
                        >
                          <SymbolView
                            name="trash"
                            size={14}
                            tintColorClassName="accent-drawer-foreground-muted"
                          />
                        </Pressable>
                      </View>
                    </View>
                  )}

                  {resolved.available.map((member) => {
                    const envLabel = showEnvironmentLabel
                      ? (environmentLabelById.get(member.ref.environmentId) ??
                        member.ref.environmentId)
                      : null;
                    return (
                      <View
                        key={member.key}
                        className="flex-row items-center justify-between gap-2"
                      >
                        <Pressable
                          accessibilityRole="button"
                          testID={`mobile-thread-group-member-${member.key}`}
                          onPress={() => onSelectThread(member.thread)}
                          className="min-w-0 flex-1 flex-row items-center justify-between gap-2 py-1 active:opacity-70"
                        >
                          <Text className="min-w-0 flex-1 truncate text-sm text-foreground">
                            {member.thread.title}
                          </Text>
                          {envLabel ? (
                            <Text className="shrink-0 text-xs text-drawer-foreground-muted">
                              {envLabel}
                            </Text>
                          ) : null}
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt("Remove {title} from {group}", {
                            title: member.thread.title,
                            group: group.name,
                          })}
                          disabled={disabled}
                          onPress={() => removeMember(group.id, member.ref)}
                          className="p-1 active:opacity-70"
                        >
                          <SymbolView
                            name="xmark"
                            size={12}
                            tintColorClassName="accent-drawer-foreground-muted"
                          />
                        </Pressable>
                      </View>
                    );
                  })}

                  {resolved.unavailable.map((member) => (
                    <View
                      key={member.key}
                      testID={`mobile-thread-group-unavailable-${member.key}`}
                      className="flex-row items-center justify-between gap-2"
                    >
                      <Text className="min-w-0 flex-1 truncate text-xs text-drawer-foreground-muted">
                        {gt("Unavailable")}: {member.key}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt("Remove unavailable thread from {group}", {
                          group: group.name,
                        })}
                        disabled={disabled}
                        onPress={() => removeMember(group.id, member.ref)}
                        className="p-1 active:opacity-70"
                      >
                        <SymbolView
                          name="xmark"
                          size={12}
                          tintColorClassName="accent-drawer-foreground-muted"
                        />
                      </Pressable>
                    </View>
                  ))}

                  {resolved.available.length === 0 && resolved.unavailable.length === 0 ? (
                    <Text className="text-xs text-drawer-foreground-muted">
                      {gt("No threads in group")}
                    </Text>
                  ) : null}

                  {canAddSelected && selectedThread ? (
                    <Button
                      size="compact"
                      tone="secondary"
                      label={gt("Add current thread")}
                      onPress={() =>
                        addMember(
                          group.id,
                          scopeThreadRef(selectedThread.environmentId, selectedThread.id),
                        )
                      }
                    />
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      ) : null}
    </View>
  );
}
