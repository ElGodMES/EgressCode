import type { ExtractedVisualSnapshot } from "@egresscode/client-runtime/mission-control";
import type { AssetResource, EnvironmentId, ThreadId } from "@egresscode/contracts";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ImageOffIcon,
  LockIcon,
  Maximize2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { MiddleTruncate } from "../../ui/middle-truncate";

export interface ScratchpadSnapshotCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snapshot: ExtractedVisualSnapshot;
  readonly onExpand: (resolved: {
    readonly src: string;
    readonly title: string;
    readonly resource: AssetResource;
  }) => void;
}

function buildAssetResource(
  threadId: ThreadId,
  snapshot: ExtractedVisualSnapshot,
): AssetResource | null {
  if (snapshot.kind === "attachment") {
    return {
      _tag: "attachment",
      attachmentId: snapshot.attachmentId,
      disposition: "inline",
    };
  }
  if (snapshot.kind === "workspace-file") {
    return {
      _tag: "workspace-file",
      threadId,
      path: snapshot.path,
    };
  }
  return null;
}

export function ScratchpadSnapshotCard({
  environmentId,
  threadId,
  snapshot,
  onExpand,
}: ScratchpadSnapshotCardProps) {
  const gt = useGT();
  const [imageFailedUrl, setImageFailedUrl] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const resource = buildAssetResource(threadId, snapshot);
  const assetState = useAssetUrlState(resource !== null ? environmentId : null, resource);
  const refreshAssetUrl = useAssetUrlRefresh(resource !== null ? environmentId : null, resource);

  const sourceKindBadge = (): string | null => {
    if (snapshot.kind === "workspace-file") return gt("Workspace");
    if (snapshot.kind === "unsupported-local-path") return gt("Local path");
    switch (snapshot.sourceKind) {
      case "workbench":
        return gt("Workbench");
      case "html_preview":
        return gt("HTML preview");
      case "preview_snapshot":
        return gt("Preview");
      case "attachment":
        return null;
    }
  };

  if (snapshot.kind === "unsupported-local-path") {
    return (
      <div
        data-slot="scratchpad-snapshot-fallback"
        className="min-w-0 max-w-full space-y-1 rounded-md border border-warning/40 bg-warning/8 p-2 text-2xs"
      >
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <MiddleTruncate value={snapshot.title} showTitle={false} className="min-w-0 flex-1" />
        </div>
        <p className="break-words text-muted-foreground">
          {gt(
            "Local disk paths cannot be previewed directly. Publish this image as an attachment or workspace file.",
          )}
        </p>
        <div className="min-w-0 max-w-full font-mono text-muted-foreground">
          <MiddleTruncate value={snapshot.rawPath} showTitle={false} className="min-w-0" />
        </div>
      </div>
    );
  }

  if (assetState._tag === "Loading") {
    return (
      <div
        data-slot="scratchpad-snapshot-loading"
        className="flex min-w-0 max-w-full items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 p-2 text-2xs text-muted-foreground"
      >
        <MiddleTruncate value={snapshot.title} showTitle={false} className="min-w-0 flex-1" />
        <span className="shrink-0">{gt("Loading snapshot...")}</span>
      </div>
    );
  }

  const isMissingFileAccess =
    assetState._tag === "Failure" && assetState.reason === "missing-file-access";
  const resolvedUrl = assetState._tag === "Success" ? assetState.url : null;
  const hasImageError = resolvedUrl !== null && imageFailedUrl === resolvedUrl;

  if (assetState._tag === "Failure" || resolvedUrl === null || hasImageError || resource === null) {
    const handleRetry = async () => {
      if (retrying) return;
      setRetrying(true);
      setImageFailedUrl(null);
      await refreshAssetUrl().catch(() => null);
      setRetrying(false);
    };

    return (
      <div
        data-slot="scratchpad-snapshot-fallback"
        className="min-w-0 max-w-full space-y-1.5 rounded-md border border-border/70 bg-muted/25 p-2 text-2xs"
      >
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          {isMissingFileAccess ? (
            <LockIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          ) : (
            <ImageOffIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <MiddleTruncate value={snapshot.title} showTitle={false} className="min-w-0 flex-1" />
        </div>
        <p className="break-words text-muted-foreground">
          {isMissingFileAccess
            ? gt(
                "This connection cannot read host files. Pair again with a new link to view this snapshot.",
              )
            : gt("Snapshot preview unavailable.")}
        </p>
        {!isMissingFileAccess ? (
          <Button
            variant="outline"
            size="micro"
            disabled={retrying}
            onClick={() => void handleRetry()}
          >
            <RefreshCwIcon aria-hidden="true" />
            <span>{gt("Retry")}</span>
          </Button>
        ) : null}
      </div>
    );
  }

  const badgeText = sourceKindBadge();

  return (
    <button
      type="button"
      data-slot="scratchpad-snapshot-card"
      aria-label={gt("Expand snapshot {title}", { title: snapshot.title })}
      onClick={() => onExpand({ src: resolvedUrl, title: snapshot.title, resource })}
      className="group block w-full min-w-0 max-w-full cursor-pointer overflow-hidden rounded-md border border-border/70 bg-background text-left transition-colors hover:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="relative overflow-hidden bg-muted/30">
        <img
          src={resolvedUrl}
          alt={snapshot.title}
          loading="lazy"
          onError={() => setImageFailedUrl(resolvedUrl)}
          className="block max-h-36 w-full object-contain"
        />
        <span className="pointer-events-none absolute right-1.5 top-1.5 inline-flex size-5 items-center justify-center rounded bg-background/80 text-foreground opacity-80 group-hover:opacity-100">
          <Maximize2Icon className="size-3" aria-hidden="true" />
        </span>
      </div>
      <div className="flex min-w-0 items-center justify-between gap-1.5 border-t border-border/60 px-2 py-1 text-2xs">
        <span className="min-w-0 flex-1 font-medium text-foreground">
          <MiddleTruncate value={snapshot.title} showTitle={false} />
        </span>
        {badgeText ? (
          <Badge size="sm" variant="secondary">
            {badgeText}
          </Badge>
        ) : null}
      </div>
    </button>
  );
}
