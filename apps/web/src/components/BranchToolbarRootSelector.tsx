import { ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { FolderIcon } from "lucide-react";
import { memo } from "react";

import { useComposerMenuProps } from "./chat/composerEventScope";
import { Select, SelectItem, SelectPopup, SelectValue } from "./ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

export interface WorkspaceRootOption {
  readonly path: string;
  readonly label: string;
}

/** Which of the project's workspace roots a new thread binds its git/diff context to. */
export const BranchToolbarRootSelector = memo(function BranchToolbarRootSelector({
  roots,
  boundWorkspaceRoot,
  onBoundWorkspaceRootChange,
}: {
  readonly roots: ReadonlyArray<WorkspaceRootOption>;
  readonly boundWorkspaceRoot: string | null;
  readonly onBoundWorkspaceRootChange: (root: string | null) => void;
}) {
  const composerFloatingLayerProps = useComposerMenuProps();
  const primary = roots[0];
  if (roots.length < 2 || primary === undefined) return null;
  const selected = roots.find((root) => root.path === boundWorkspaceRoot) ?? primary;
  return (
    <Select
      modal={false}
      value={selected.path}
      onValueChange={(value: string | null) => {
        if (value === null) return;
        onBoundWorkspaceRootChange(value === primary.path ? null : value);
      }}
      items={roots.map((root) => ({ value: root.path, label: root.label }))}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <ComposerSelectControl
              size="xs"
              className="min-w-0 shrink"
              aria-label="Workspace root"
              data-composer-context-control
            />
          }
        >
          <FolderIcon className="size-3" />
          <ComposerContextLabel>
            <SelectValue />
          </ComposerContextLabel>
        </TooltipTrigger>
        <TooltipPopup>Thread workspace root · {selected.path}</TooltipPopup>
      </Tooltip>
      <SelectPopup alignItemWithTrigger={false} {...composerFloatingLayerProps}>
        {roots.map((root) => (
          <SelectItem key={root.path} value={root.path}>
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <FolderIcon className="size-3 shrink-0" />
              <span className="truncate">{root.label}</span>
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
});
