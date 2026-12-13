import { thrownErrorMessage } from "@egresscode/client-runtime/errors";
import {
  CheckIcon,
  CircleAlertIcon,
  Code2Icon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  PencilIcon,
  RotateCwIcon,
  SaveIcon,
  Table2Icon,
} from "lucide-react";
import { useGT } from "gt-react";
import { m } from "~/i18n/messages";
import {
  namedClipboardTarget,
  useCopyToClipboard,
  writeTextToClipboard,
} from "~/hooks/useCopyToClipboard";
import { Spinner } from "~/components/ui/spinner";
import {
  type AssetResource,
  AuthPreviewOperateScope,
  type EditorId,
  type EnvironmentId,
  type ProjectId,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@egresscode/contracts";
import { filePreviewDelimiter } from "@egresscode/shared/delimitedPreview";
import { AuthFilesystemWriteScope } from "@egresscode/contracts";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceFontPreviewPath,
  isWorkspaceVideoPreviewPath,
  officePreviewKind,
  binaryPreviewKind,
} from "@egresscode/shared/filePreview";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  DEFAULT_TOKENIZE_MAX_LENGTH,
  VirtualizedFile,
  getFiletypeFromFileName,
  type File as FileInstance,
  type FileContents,
  type PostRenderPhase,
  type SelectedLineRange,
} from "@pierre/diffs";
import {
  Editor,
  type EditorChangeEvent,
  type EditorFactory,
  type EditorOptions,
  type EditorSelection,
} from "@pierre/diffs/edit";
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import { EditProvider, File, Virtualizer, useWorkerPool } from "@pierre/diffs/react";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { useFilesystemReadAccess } from "~/state/filesystem";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@egresscode/client-runtime/state/runtime";
import { mediaFileReference } from "@egresscode/client-runtime/media-reference";
import {
  FolderPlusIcon,
  FolderTree,
  Globe2,
  MessageSquarePlusIcon,
  WrapTextIcon,
} from "lucide-react";
import * as Schema from "effect/Schema";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import type { RightPanelSurface } from "../../rightPanelStore";
import { surfaceRelativePath, type SurfaceDetail } from "../chat/useSurfaceViewBridge";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { Button } from "~/components/ui/button";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { useRemoteOpenState } from "~/remoteOpen";
import { useClientSettings, useEnvironmentSettings } from "~/hooks/useSettings";
import { resolveProjectSettings } from "@egresscode/shared/projectSettings";
import { useTheme } from "~/hooks/useTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import type { ChatFileAttachment } from "~/types";
import { isHostPath, normalizeProjectPathForComparison } from "@egresscode/shared/path";
import { mapAtomCommandResult } from "@egresscode/client-runtime/state/runtime";
import { readLocalApi } from "~/localApi";
import { resolvePathLinkTarget } from "@egresscode/shared/fileLinks";
import { ScrollArea } from "~/components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  buildFileReviewComment,
  inferReviewCommentFenceLanguage,
  type ReviewCommentContext,
} from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { AudioPreview } from "./AudioPreview";
import { BrowserDocumentFrame, isPdfPreviewFile } from "./BrowserDocumentFrame";
import { DelimitedTablePreview } from "./DelimitedTablePreview";
import { PreviewImage } from "./PreviewImage";
import FileBrowserPanel from "./FileBrowserPanel";
import { FileExplorerPane, FileExplorerRootSection } from "./FileExplorerPane";
import { explorerSelectedPathForRoot, resolveFileExplorerRoots } from "./fileExplorerRoots";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import { breadcrumbPathOf, retainedBreadcrumbTrail, trailChildOf } from "./filePath";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import {
  type FileCommentAnnotationEntry,
  type FileCommentAnnotationGroup,
  type FileCommentLineAnnotation,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  remapFileCommentAnnotations,
  promptFileCommentEntries,
} from "./fileCommentAnnotations";
import { installFileEditorDismissal } from "./fileEditorDismissal";
import {
  FILE_LINK_REVEAL_ATTRIBUTE,
  FILE_LINK_REVEAL_UNSAFE_CSS,
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "./fileSurfaceChrome";
import SourceFilePreview from "./ReadOnlySourcePreview";
import { resolveCenteredFileLineScrollTop } from "./fileLineReveal";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { projectFileCacheKey } from "./fileContentRevision";
import {
  filePreviewReadErrorMessage,
  isMarkdownPreviewFile,
  resolveFilePreviewPath,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";
import { setMarkdownTaskChecked } from "@egresscode/shared/markdownTaskList";
import {
  changeFileSaveSession,
  flushFileSaveSession,
  type FilePendingListener,
  type FileSaveTarget,
  useFileSaveSession,
  useFileSaveStatus,
} from "./fileSaveSessions";
import { revisionedQuery } from "~/state/revisionedQuery";
import {
  getOptimisticProjectFileQueryData,
  getProjectFileContents,
  getProjectFileQueryAtom,
  setProjectFileQueryData,
  useProjectFileQuery,
} from "./projectFilesQueryState";

const NO_FILE_REVISION_ATOM = Atom.make(null);

interface FilePreviewPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  projectId?: ProjectId | undefined;
  relativePath: string | null;
  attachment?: ChatFileAttachment;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInShortcutEnabled: boolean;
  revealLine: number | null;
  revealRequestId: number;
  onOpenFile: (relativePath: string) => void;
  onNavigateFolder: (relativePath: string, folderTrail: string, keepSource: boolean) => void;
  /** Retained descendant breadcrumb path after navigating up; see navigateFolder. */
  folderTrail: string | undefined;
  onSurfaceLines?: ((lines: { start: number; end: number } | null) => void) | undefined;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  selectedFilePending: boolean;
  workspaceMutationId: string | null;
}

const MermaidFilePreview = lazy(() =>
  import("./MermaidFilePreview").then((module) => ({ default: module.MermaidFilePreview })),
);

const FILE_EXPLORER_STORAGE_KEY = "eccode.fileExplorerOpen";
const RENDER_MARKDOWN_STORAGE_KEY = "eccode.renderMarkdown";
const RENDER_BROWSER_FILE_STORAGE_KEY = "eccode.renderBrowserFile";
const RENDER_TABLE_STORAGE_KEY = "eccode.renderTable";
type FilePostRender = <LAnnotation>(
  fileContainer: HTMLElement,
  instance: FileInstance<LAnnotation, undefined>,
  phase: PostRenderPhase,
) => void;

function WorkspaceImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly alt: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = workspaceAssetResource({
    kind:
      mediaFileReference(props.absolutePath, props.workspaceRoot).relativePath !== undefined
        ? "workspace-file"
        : "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  const assetUrl = useAssetUrlState(props.environmentId, resource);
  const revisionSuffix =
    props.workspaceMutationId === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}workspace-revision=${encodeURIComponent(props.workspaceMutationId)}`;
  const imageUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.alt,
    src: imageUrl,
    reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
    asset: { environmentId: props.environmentId, resource },
  };

  if (assetUrl._tag === "Failure") {
    return (
      <MediaActions source={actionsSource}>
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
          Unable to load workspace image.
        </div>
      </MediaActions>
    );
  }

  return assetUrl._tag === "Success" && imageUrl !== null ? (
    <MediaActions source={actionsSource}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PreviewImage key={imageUrl} src={imageUrl} name={props.alt} />
      </div>
    </MediaActions>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <Spinner size="lg" />
    </div>
  );
}

export function WorkspaceBrowserPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly workspaceMutationId: string | null;
}) {
  const pdf = isPdfPreviewFile(props.absolutePath);
  const resource = workspaceAssetResource({
    kind: pdf ? "media-file" : "workspace-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // Each workspace mutation re-mints the URL: a file outside the workspace is signed by its
  // inode, which an atomic replace changes.
  const assetUrl = useAssetUrlState(props.environmentId, resource, props.workspaceMutationId);
  // The HTML frame keeps its first URL per key, so the key moves only once the re-minted URL arrives.
  const [settledMutationId, setSettledMutationId] = useState(props.workspaceMutationId);
  if (
    assetUrl._tag === "Success" &&
    !assetUrl.waiting &&
    settledMutationId !== props.workspaceMutationId
  ) {
    setSettledMutationId(props.workspaceMutationId);
  }
  const fileRevision = pdf && assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = fileRevision ?? (pdf ? props.workspaceMutationId : settledMutationId);
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;

  if (assetUrl._tag === "Failure") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
        Unable to load file preview.
      </div>
    );
  }
  if (
    assetUrl._tag !== "Success" ||
    (pdf && assetUrl.fileRevision === undefined && assetUrl.waiting)
  ) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
        <Spinner size="lg" />
      </div>
    );
  }
  return (
    <BrowserDocumentFrame
      src={`${assetUrl.url}${revisionSuffix}`}
      documentKey={`${props.environmentId}:${resource._tag}:${props.threadRef.threadId}:${props.absolutePath}:${revision}`}
      documentId={`${props.environmentId}:${resource._tag}:${props.threadRef.threadId}:${props.absolutePath}`}
      title={props.title}
      pdf={pdf}
      pdfActions={
        <WorkspacePdfSaveAction
          environmentId={props.environmentId}
          resource={resource}
          name={props.title}
        />
      }
    />
  );
}

function WorkspacePdfSaveAction(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly name: string;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, props.resource);
  return (
    <FileSurfaceAction
      label={saving ? gt("Preparing file…") : gt("Save file")}
      disabled={saving}
      onPress={() => {
        setSaving(true);
        void (async () => {
          const url = await refreshAssetUrl();
          if (!url) throw new Error(gt("Reconnect to the environment and try again."));
          const response = await fetch(url);
          if (!response.ok) throw new Error(gt("The file could not be loaded. Try again."));
          // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
          const downloadUrl = URL.createObjectURL(await response.blob());
          setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
          const anchor = document.createElement("a");
          anchor.href = downloadUrl;
          anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
          anchor.click();
        })()
          .catch((cause: unknown) =>
            toastManager.add({
              type: "error",
              title: gt("Could not save file"),
              description: thrownErrorMessage(cause, m) ?? gt("Please try again."),
            }),
          )
          .finally(() => setSaving(false));
      }}
    >
      <DownloadIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}

function WorkspaceVideoPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // Each workspace mutation re-mints the URL, so an edited file loads its new bytes.
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // Servers that report the file's revision let an unchanged file stay loaded; older ones
  // only offer the workspace mutation, which changes after every command. The revision also
  // goes in the URL, since two mints in the same millisecond sign identical URLs.
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = fileRevision ?? props.workspaceMutationId;
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const latestUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
      <MediaVideoPlayer
        src={latestUrl}
        sourceFailed={assetUrl._tag === "Failure"}
        label={props.name}
        revision={revision}
        preload="metadata"
        className="flex h-full min-h-0 w-full max-w-5xl items-center justify-center"
        videoClassName="aspect-auto max-h-full w-auto max-w-full"
        onRetry={refreshAssetUrl}
        actionsSource={{
          kind: "video",
          name: props.name,
          src: latestUrl,
          reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
          asset: { environmentId: props.environmentId, resource },
        }}
      />
    </div>
  );
}

function WorkspaceAudioPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = fileRevision ?? props.workspaceMutationId;
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const url = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  if (assetUrl._tag === "Failure" || (url !== null && failedUrl === url)) {
    return (
      <FileSurfaceFailure
        message="Unable to load audio."
        onRetry={() => {
          setFailedUrl(null);
          void refreshAssetUrl().catch(() => undefined);
        }}
      />
    );
  }
  if (url === null) return <FileSurfaceLoading />;
  return (
    <AudioPreview
      src={url}
      name={props.name}
      revision={revision}
      onError={() => setFailedUrl(url)}
    />
  );
}

function WorkspaceDocumentPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly document: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}) {
  const resource =
    props.draft && props.document
      ? {
          _tag: "draft-workspace-file" as const,
          cwd: props.workspaceRoot,
          path: props.absolutePath,
        }
      : {
          _tag: "media-file" as const,
          threadId: props.threadRef.threadId,
          path: props.absolutePath,
          ...(props.document ? {} : { disposition: "attachment" as const }),
        };
  // Drafts keep reloading on every workspace mutation, as before.
  const revisioned = resource._tag === "media-file";
  const assetUrl = useAssetUrlState(
    props.environmentId,
    revisioned ? resource : null,
    props.workspaceMutationId ?? undefined,
  );
  const resolved =
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : undefined;
  // A reconnect reports Loading and keeps the last revision, so the open file stays loaded;
  // a failure (say the file was deleted) remounts so the preview shows its error.
  const [shown, setShown] = useState(resolved);
  if (resolved !== undefined && resolved !== shown) setShown(resolved);
  const revision = !revisioned
    ? props.workspaceMutationId
    : assetUrl._tag === "Failure"
      ? `failure:${props.workspaceMutationId}`
      : (resolved ?? shown);
  // Waiting on the first revision keeps the preview from mounting twice when it opens.
  if (revisioned && revision === undefined && assetUrl._tag === "Loading") {
    return <FileSurfaceLoading />;
  }
  return (
    <AttachmentFilePreview
      key={`${revision}:${props.refreshRevision}`}
      name={props.name}
      mimeType="application/octet-stream"
      sizeBytes={0}
      asset={{ environmentId: props.environmentId, resource }}
      origin="File"
    />
  );
}

function clampFileLine(contents: string, requestedLine: number): number {
  let lineCount = 1;
  for (let index = 0; index < contents.length; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return Math.min(Math.max(1, requestedLine), lineCount);
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

const REVEAL_MAX_ATTEMPTS = 30;
/** Hold the reveal target against late focus/restoration scroll resets. */
const REVEAL_GUARD_FRAMES = 20;
const REVEAL_GUARD_TOLERANCE_PX = 2;

interface FileRevealState {
  frameId: number | null;
  cancelGuard: (() => void) | null;
  handledRequestId: number | null;
  latestRequestId: number | null;
  /** The path's code view offset when it last unmounted, restored when it is shown again. */
  scrollTop: number;
  scrollContainer: HTMLElement | null;
  restoreFrameId: number | null;
}

function useFileLineReveal(
  relativePath: string | null,
  revealLine: number | null,
  revealRequestId: number,
): FilePostRender {
  const [revealStatesByPath] = useState(() => new Map<string, FileRevealState>());

  return (fileContainer, instance, phase) => {
    if (relativePath === null) return;

    const existingState = revealStatesByPath.get(relativePath);
    const state: FileRevealState = existingState ?? {
      frameId: null,
      cancelGuard: null,
      handledRequestId: null,
      latestRequestId: null,
      scrollTop: 0,
      scrollContainer: null,
      restoreFrameId: null,
    };
    if (!existingState) revealStatesByPath.set(relativePath, state);

    const cancelPendingReveal = () => {
      if (state.frameId !== null) {
        cancelAnimationFrame(state.frameId);
        state.frameId = null;
      }
      state.cancelGuard?.();
      if (state.restoreFrameId !== null) {
        cancelAnimationFrame(state.restoreFrameId);
        state.restoreFrameId = null;
      }
    };

    const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");

    if (phase === "unmount") {
      // A view torn down before its restore ran never showed the saved offset, so keep it.
      const restorePending = state.restoreFrameId !== null;
      cancelPendingReveal();
      if (scrollContainer && !restorePending) state.scrollTop = scrollContainer.scrollTop;
      state.scrollContainer = null;
      return;
    }

    const contents = instance.file?.contents;
    const targetLine =
      revealLine === null || contents === undefined ? null : clampFileLine(contents, revealLine);
    updateFileLinkReveal(fileContainer, targetLine);

    if (!(instance instanceof VirtualizedFile)) return;

    if (state.latestRequestId !== revealRequestId) {
      cancelPendingReveal();
      state.latestRequestId = revealRequestId;
      state.handledRequestId = null;
    }

    if (scrollContainer && state.scrollContainer !== scrollContainer) {
      state.scrollContainer = scrollContainer;
      const savedScrollTop = state.scrollTop;
      // A pending line reveal owns the scroll position.
      if (
        savedScrollTop > 0 &&
        (revealLine === null || state.handledRequestId === revealRequestId)
      ) {
        const restoreScroll = (attempt: number) => {
          state.restoreFrameId = requestAnimationFrame(() => {
            state.restoreFrameId = null;
            if (!scrollContainer.isConnected || scrollContainer.scrollTop !== 0) return;
            // Wait for the virtualizer to size the file so the offset is not clamped.
            const fits =
              scrollContainer.scrollHeight - scrollContainer.clientHeight >= savedScrollTop;
            if (fits || attempt >= REVEAL_MAX_ATTEMPTS) {
              scrollContainer.scrollTop = savedScrollTop;
              return;
            }
            restoreScroll(attempt + 1);
          });
        };
        restoreScroll(0);
      }
    }

    if (revealLine === null) {
      fileContainer.style.minHeight = "";
      return;
    }

    if (!scrollContainer) return;
    fileContainer.style.minHeight = `${Math.ceil(
      Math.max(instance.height, scrollContainer.clientHeight),
    )}px`;

    if (state.handledRequestId === revealRequestId || state.frameId !== null) {
      return;
    }

    const resolveScrollTarget = (line: number): number | null => {
      const linePosition = instance.getLinePosition(line);
      if (!linePosition) return null;

      const scrollContainerRect = scrollContainer.getBoundingClientRect();
      const fileTop =
        scrollContainer.scrollTop +
        fileContainer.getBoundingClientRect().top -
        scrollContainerRect.top;
      const root = fileContainer.shadowRoot ?? fileContainer;
      const renderedLineElement = root.querySelector<HTMLElement>(`[data-line="${line}"]`);
      const renderedLineRect = renderedLineElement?.getBoundingClientRect();

      return resolveCenteredFileLineScrollTop({
        scrollTop: scrollContainer.scrollTop,
        scrollHeight: scrollContainer.scrollHeight,
        viewportTop: scrollContainerRect.top,
        viewportHeight: scrollContainer.clientHeight,
        fileTop,
        estimatedLine: linePosition,
        ...(renderedLineRect && renderedLineRect.height > 0
          ? {
              renderedLine: {
                top: renderedLineRect.top,
                height: renderedLineRect.height,
              },
            }
          : {}),
      });
    };

    const guardScrollTarget = (line: number) => {
      let framesLeft = REVEAL_GUARD_FRAMES;
      let guardFrameId: number | null = null;
      const cancelGuard = () => {
        if (guardFrameId !== null) {
          cancelAnimationFrame(guardFrameId);
          guardFrameId = null;
        }
        scrollContainer.removeEventListener("wheel", cancelGuard);
        scrollContainer.removeEventListener("touchstart", cancelGuard);
        scrollContainer.removeEventListener("pointerdown", cancelGuard, true);
        window.removeEventListener("keydown", cancelGuard, true);
        if (state.cancelGuard === cancelGuard) state.cancelGuard = null;
      };
      scrollContainer.addEventListener("wheel", cancelGuard, { passive: true });
      scrollContainer.addEventListener("touchstart", cancelGuard, { passive: true });
      // Capture gutter pointer events before Pierre stops propagation so comments can cancel the reveal
      // guard.
      scrollContainer.addEventListener("pointerdown", cancelGuard, {
        passive: true,
        capture: true,
      });
      window.addEventListener("keydown", cancelGuard, true);
      const holdTarget = () => {
        guardFrameId = null;
        framesLeft -= 1;
        if (framesLeft <= 0 || !scrollContainer.isConnected) {
          cancelGuard();
          return;
        }
        const targetTop = resolveScrollTarget(line);
        if (
          targetTop !== null &&
          Math.abs(scrollContainer.scrollTop - targetTop) > REVEAL_GUARD_TOLERANCE_PX
        ) {
          scrollContainer.scrollTop = targetTop;
        }
        guardFrameId = requestAnimationFrame(holdTarget);
      };
      guardFrameId = requestAnimationFrame(holdTarget);
      state.cancelGuard = cancelGuard;
    };

    const scheduleReveal = (attempt: number) => {
      state.frameId = requestAnimationFrame(() => {
        state.frameId = null;
        if (state.latestRequestId !== revealRequestId || !fileContainer.isConnected) {
          return;
        }

        // Wait for contents and metrics; missing data would clamp fresh-mount reveals to line 1 and mark them
        // handled.
        const currentContents = instance.file?.contents;
        const line =
          currentContents === undefined ? null : clampFileLine(currentContents, revealLine);
        const targetTop = line === null ? null : resolveScrollTarget(line);
        if (line === null || targetTop === null) {
          if (attempt < REVEAL_MAX_ATTEMPTS) scheduleReveal(attempt + 1);
          return;
        }
        updateFileLinkReveal(fileContainer, line);

        scrollContainer.scrollTop = targetTop;
        state.handledRequestId = revealRequestId;
        guardScrollTarget(line);
      });
    };

    scheduleReveal(0);
  };
}

const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];

const createFileEditor: EditorFactory<FileCommentAnnotationGroup, undefined> = (
  editorType,
  options,
  editStateKey,
) => new Editor(editorType, options, editStateKey);
type FileEditor = Editor<"file", FileCommentAnnotationGroup, undefined>;

function editableFileContents(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): FileContents {
  return {
    name: relativePath,
    contents,
    cacheKey: `editor:${environmentId}:${projectFileCacheKey(cwd, relativePath, contents)}`,
  };
}

function needsWorkerHighlight(workerPool: WorkerPoolManager | undefined, file: FileContents) {
  if (workerPool?.isWorkingPool() !== true) return false;
  if ((file.lang ?? getFiletypeFromFileName(file.name)) === "text") return false;
  let lines = 1;
  for (
    let index = file.contents.indexOf("\n");
    index !== -1;
    index = file.contents.indexOf("\n", index + 1)
  ) {
    lines += 1;
  }
  return lines <= DEFAULT_TOKENIZE_MAX_LENGTH;
}

/** Enable editing only after worker highlighting renders; active edit sessions highlight on the main
 * thread. */
function useEditableAfterHighlight(file: FileContents) {
  const workerPool = useWorkerPool();
  const [highlightedFile, setHighlightedFile] = useState<FileContents | null>(null);
  const needsHighlight = needsWorkerHighlight(workerPool, file);
  const ready = !needsHighlight || highlightedFile === file;

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- primes the worker pool's highlight cache for this file and falls back to plain text if it fails
  useEffect(() => {
    if (ready || workerPool === undefined) return;
    workerPool.primeFileHighlightCache(file).catch(() => setHighlightedFile(file));
  }, [file, ready, workerPool]);

  const onPostRender = (renderedFile: FileContents | undefined, phase: PostRenderPhase) => {
    if (ready || phase === "unmount" || renderedFile?.cacheKey !== file.cacheKey) return;
    // Cache results arrive just before instance rendering; seeing the cache during render means rows are
    // highlighted.
    if (workerPool?.getFileResultCache(file) !== undefined) setHighlightedFile(file);
  };
  return { ready, onPostRender };
}

interface EditableFileSurfaceProps {
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  cwd: string;
  relativePath: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  contents: string;
  resolvedTheme: "light" | "dark";
  revealRequestId: number;
  wordWrap: boolean;
  onPostRender: FilePostRender;
  onEditorChange: (editor: FileEditor | null, getExternalFile?: () => FileContents) => void;
  onDismissSelections: (
    editor: FileEditor,
    selections: EditorSelection[],
    externalFile: FileContents,
  ) => void;
  onLineSelectionChange?: (
    selection: { startLine: number; endLine: number; text: string } | null,
  ) => void;
}

interface FileSelectionOverride {
  revealRequestId: number;
  range: SelectedLineRange | null;
}

function EditableFileSurface({
  environmentId,
  projectId,
  cwd,
  relativePath,
  composerDraftTarget,
  contents,
  resolvedTheme,
  revealRequestId,
  wordWrap,
  onPostRender,
  onEditorChange,
  onDismissSelections,
  onLineSelectionChange,
}: EditableFileSurfaceProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const promptCommentIds = new Set(
    useComposerDraftStore(
      (store) =>
        store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
    ).map((comment) => comment.id),
  );
  const [lineAnnotations, setLineAnnotations] = useState<FileCommentLineAnnotation[]>([]);
  const [selectionOverride, setSelectionOverride] = useState<FileSelectionOverride | null>(null);
  const selectedRange =
    selectionOverride?.revealRequestId === revealRequestId ? selectionOverride.range : null;
  const setSelectedRange = (range: SelectedLineRange | null) => {
    setSelectionOverride({ revealRequestId, range });
    if (range === null) {
      onLineSelectionChange?.(null);
      return;
    }
    const { startLine, endLine } = normalizeFileCommentRange(range);
    onLineSelectionChange?.({
      startLine,
      endLine,
      text: contents
        .split("\n")
        .slice(startLine - 1, endLine)
        .join("\n"),
    });
  };
  const surfaceRef = useRef<HTMLDivElement>(null);
  const selectionFrameRef = useRef<number | null>(null);
  const saveTarget = { environmentId, cwd, relativePath };
  // Retain file identity for echoed editor changes; only external changes replace the editor's draft.
  const [externalFile, setExternalFile] = useState(() =>
    editableFileContents(environmentId, cwd, relativePath, contents),
  );
  const [editedContents, setEditedContents] = useState<string | null>(null);
  if (contents !== (editedContents ?? externalFile.contents)) {
    setExternalFile(editableFileContents(environmentId, cwd, relativePath, contents));
    setEditedContents(null);
  }
  const { ready: editable, onPostRender: onEditablePostRender } =
    useEditableAfterHighlight(externalFile);
  const getExternalFile = useStableCallback(() => externalFile);
  const editorRef = useRef<FileEditor | null>(null);
  const editorOptions: EditorOptions<"file", FileCommentAnnotationGroup, undefined> = {
    onAttach: (editor) => {
      editorRef.current = editor;
      onEditorChange(editor, getExternalFile);
    },
    onComplete: () => {
      editorRef.current = null;
      onEditorChange(null);
    },
  };

  const handleEditChange = ({
    editor,
    file,
    lineAnnotations: nextLineAnnotations,
  }: EditorChangeEvent<"file", FileCommentAnnotationGroup, undefined>) => {
    if (editorRef.current !== editor) return;
    if (file.contents === getProjectFileContents(environmentId, cwd, relativePath)) return;
    setEditedContents(file.contents);
    setProjectFileQueryData(environmentId, cwd, relativePath, file.contents);
    changeFileSaveSession(saveTarget, file.contents);
    if (!nextLineAnnotations) return;
    const remapped = remapFileCommentAnnotations(nextLineAnnotations);
    // The editor hands back the array it was given until an edit moves an annotation.
    setLineAnnotations((current) => (current === nextLineAnnotations ? current : remapped));
    for (const annotation of remapped) {
      for (const entry of annotation.metadata.entries) {
        if (entry.kind !== "comment" || !promptCommentIds.has(entry.id)) continue;
        addReviewComment(
          composerDraftTarget,
          buildFileReviewComment({
            id: entry.id,
            filePath: relativePath,
            startLine: entry.startLine,
            endLine: entry.endLine,
            text: entry.text,
            contents: file.contents,
          }),
        );
      }
    }
  };

  const removeAnnotationEntry = (entryId: string) => {
    setSelectedRange(null);
    removeReviewComment(composerDraftTarget, entryId);
    setLineAnnotations((current) => {
      return current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.id !== entryId);
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
    });
  };

  const submitAnnotationEntry = (entryId: string, text: string) => {
    setSelectedRange(null);
    const entry = lineAnnotations
      .flatMap((annotation) => annotation.metadata.entries)
      .find((candidate) => candidate.id === entryId);
    if (entry) {
      addReviewComment(
        composerDraftTarget,
        buildFileReviewComment({
          id: entry.id,
          filePath: relativePath,
          startLine: entry.startLine,
          endLine: entry.endLine,
          text,
          contents,
        }),
      );
    }
    setLineAnnotations((current) =>
      current.map((annotation) => ({
        ...annotation,
        metadata: {
          entries: annotation.metadata.entries.map((annotationEntry) =>
            annotationEntry.id === entryId
              ? { ...annotationEntry, kind: "comment", text }
              : annotationEntry,
          ),
        },
      })),
    );
  };

  const beginComment = (range: SelectedLineRange) => {
    editorRef.current?.setSelections([]);
    editorRef.current?.blur();
    const { startLine, endLine } = normalizeFileCommentRange(range);
    const draftEntry: FileCommentAnnotationEntry = {
      id: nextFileCommentId(),
      kind: "draft",
      startLine,
      endLine,
      text: "",
    };
    setLineAnnotations((current) => {
      const withoutDraft = current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.kind !== "draft");
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
      const existingIndex = withoutDraft.findIndex(
        (annotation) => annotation.lineNumber === endLine,
      );
      if (existingIndex < 0) {
        return [
          ...withoutDraft,
          {
            lineNumber: endLine,
            metadata: { entries: [draftEntry] },
          },
        ];
      }
      return withoutDraft.map((annotation, index) =>
        index === existingIndex
          ? {
              ...annotation,
              metadata: { entries: [...annotation.metadata.entries, draftEntry] },
            }
          : annotation,
      );
    });
  };
  const hasOpenCommentForm = lineAnnotations.some((annotation) =>
    annotation.metadata.entries.some((entry) => entry.kind === "draft"),
  );
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- installs selection dismissal listeners on the editor surface DOM node
  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    return installFileEditorDismissal({
      root,
      editor: { setSelections: (selections) => editorRef.current?.setSelections(selections) },
      isBlocked: () => hasOpenCommentForm,
      onDismiss: () => {
        setSelectedRange(null);
        const editor = editorRef.current;
        const selections = editor?.getViewState().selections;
        if (editor && selections?.length) {
          onDismissSelections(editor, selections, getExternalFile());
        }
      },
    });
  }, [getExternalFile, hasOpenCommentForm, onDismissSelections, setSelectedRange]);
  const handleLineSelectionEnd = (range: SelectedLineRange | null) => {
    setSelectedRange(range);
    if (range) {
      beginComment(range);
    }
  };

  const handlePostRender: FilePostRender = (fileContainer, instance, phase) => {
    onPostRender(fileContainer, instance, phase);
    onEditablePostRender(instance.file, phase);

    if (selectionFrameRef.current !== null) {
      cancelAnimationFrame(selectionFrameRef.current);
      selectionFrameRef.current = null;
    }
    if (phase === "unmount") return;

    selectionFrameRef.current = requestAnimationFrame(() => {
      selectionFrameRef.current = null;
      if (!fileContainer.isConnected) return;
      instance.setSelectedLines(selectedRange, { notify: false });
    });
  };

  return (
    <EditProvider createEditor={createFileEditor}>
      <div ref={surfaceRef} className="flex min-h-0 flex-1">
        <Virtualizer
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<FileCommentAnnotationGroup>
            file={externalFile}
            edit={editable}
            editorOptions={editorOptions}
            onEditChange={handleEditChange}
            options={{
              disableFileHeader: true,
              enableGutterUtility: !hasOpenCommentForm,
              enableLineSelection: !hasOpenCommentForm,
              onGutterUtilityClick: setSelectedRange,
              onLineSelectionChange: setSelectedRange,
              onLineSelectionEnd: handleLineSelectionEnd,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: resolveDiffThemeName(resolvedTheme),
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              onPostRender: handlePostRender,
            }}
            selectedLines={selectedRange}
            lineAnnotations={lineAnnotations}
            renderAnnotation={(annotation) => {
              // Sent comments stay annotated so a failed send can restore them at remapped lines.
              const entries = promptFileCommentEntries(
                annotation.metadata.entries,
                promptCommentIds,
              );
              if (entries.length === 0) return null;
              return (
                <div className="py-1">
                  {entries.map((entry) => (
                    <DiffCommentAnnotation
                      key={entry.id}
                      environmentId={environmentId}
                      projectId={projectId}
                      ownerKey={JSON.stringify([
                        environmentId,
                        composerDraftTarget,
                        relativePath,
                        entry.id,
                      ])}
                      kind={entry.kind}
                      rangeLabel={formatFileCommentRange(entry.startLine, entry.endLine)}
                      text={entry.text}
                      onCancel={() => removeAnnotationEntry(entry.id)}
                      onComment={(text) => submitAnnotationEntry(entry.id, text)}
                      onDelete={() => removeAnnotationEntry(entry.id)}
                    />
                  ))}
                </div>
              );
            }}
            className="min-h-full"
          />
        </Virtualizer>
      </div>
    </EditProvider>
  );
}

function selectRenderedContentOnSelectAll(event: ReactKeyboardEvent<HTMLElement>) {
  const mac = isMacPlatform(navigator.platform);
  const selectAll =
    event.key.toLowerCase() === "a" &&
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    !event.shiftKey &&
    !event.altKey;
  // React bubbles keys from portaled children (the image dialog) through this surface.
  if (
    !selectAll ||
    !(event.target instanceof Node) ||
    !event.currentTarget.contains(event.target)
  ) {
    return;
  }
  event.preventDefault();
  window.getSelection()?.selectAllChildren(event.currentTarget);
}

function RenderedMarkdownSurface({
  environmentId,
  cwd,
  relativePath,
  contents,
  threadRef,
  workspaceMutationId,
  readOnly,
}: Omit<
  EditableFileSurfaceProps,
  | "resolvedTheme"
  | "composerDraftTarget"
  | "revealLine"
  | "revealRequestId"
  | "wordWrap"
  | "onPostRender"
  | "onEditorChange"
  | "onDismissSelections"
> & {
  threadRef: ScopedThreadRef;
  readOnly: boolean;
  workspaceMutationId: string | null;
}) {
  const saveTarget = { environmentId, cwd, relativePath };

  return (
    <ScrollArea className="min-h-0 flex-1" onKeyDown={selectRenderedContentOnSelectAll}>
      <FileMarkdownPreview
        text={contents}
        cwd={cwd}
        relativePath={relativePath}
        threadRef={threadRef}
        workspaceMutationId={workspaceMutationId}
        onTaskListChange={
          readOnly
            ? undefined
            : ({ markerOffset, checked }) => {
                const currentContents =
                  getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
                  contents;
                const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
                if (nextContents === currentContents) return;
                setProjectFileQueryData(environmentId, cwd, relativePath, nextContents);
                changeFileSaveSession(saveTarget, nextContents);
              }
        }
      />
    </ScrollArea>
  );
}

interface DismissedEditorSelectionSnapshot {
  readonly editor: FileEditor;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly revealRequestId: number;
  readonly externalFile: FileContents;
  readonly selections: EditorSelection[];
}

function FileSaveStatusControls({
  environmentId,
  cwd,
  relativePath,
  onPendingChange,
}: FileSaveTarget & {
  readonly onPendingChange: FilePendingListener;
}) {
  const gt = useGT();
  const stableOnPendingChange = useStableCallback(onPendingChange);
  useFileSaveSession({ environmentId, cwd, relativePath }, stableOnPendingChange);
  const status = useFileSaveStatus({ environmentId, cwd, relativePath });
  const flush = () => flushFileSaveSession({ environmentId, cwd, relativePath });
  const statusText =
    status === "pending"
      ? gt("Unsaved changes")
      : status === "saving"
        ? gt("Saving…")
        : status === "saved"
          ? gt("Saved")
          : status === "error"
            ? gt("Save failed")
            : "";
  const saveNowLabel = gt("Save now");
  const retryLabel = gt("Retry");

  return (
    <>
      <span role="status" aria-atomic="true" className="sr-only">
        {statusText}
      </span>
      {status === "pending" ? (
        <div className="flex shrink-0 items-center gap-1.5" data-file-save-status="pending">
          <span
            aria-hidden="true"
            className="hidden whitespace-nowrap text-2xs text-muted-foreground @[34rem]/file-subheader:inline"
          >
            {statusText}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  className="shrink-0"
                  aria-label={saveNowLabel}
                  onClick={flush}
                >
                  <SaveIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="hidden @[28rem]/file-subheader:inline">{saveNowLabel}</span>
                </Button>
              }
            />
            <TooltipPopup>{saveNowLabel}</TooltipPopup>
          </Tooltip>
        </div>
      ) : status === "saving" ? (
        <span
          aria-hidden="true"
          data-file-save-status="saving"
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs text-muted-foreground"
        >
          <Spinner size="xs" aria-hidden="true" aria-label={undefined} role={undefined} />
          <span className="hidden @[28rem]/file-subheader:inline">{statusText}</span>
        </span>
      ) : status === "saved" ? (
        <span
          aria-hidden="true"
          data-file-save-status="saved"
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs text-muted-foreground"
        >
          <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
          <span className="hidden @[28rem]/file-subheader:inline">{statusText}</span>
        </span>
      ) : status === "error" ? (
        <div className="flex shrink-0 items-center gap-1.5" data-file-save-status="error">
          <span
            aria-hidden="true"
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs text-destructive"
          >
            <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="hidden @[34rem]/file-subheader:inline">{statusText}</span>
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="compact"
                  variant="destructive-outline"
                  className="shrink-0"
                  aria-label={retryLabel}
                  onClick={flush}
                >
                  <RotateCwIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="hidden @[28rem]/file-subheader:inline">{retryLabel}</span>
                </Button>
              }
            />
            <TooltipPopup>{gt("Retry save")}</TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
    </>
  );
}

function renderedToggleLabel(
  mode: "markdown" | "mermaid" | "html" | "table",
  rendered: boolean,
): string {
  if (mode === "mermaid") return rendered ? "Show Mermaid source" : "Show rendered diagram";
  if (mode === "markdown") return rendered ? "Show markdown source" : "Show rendered markdown";
  if (mode === "table") return rendered ? "Show source" : "Show table";
  return rendered ? "Show HTML source" : "Show rendered page";
}

function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? true;
  } catch (error) {
    console.error(error);
    return true;
  }
}

export function useFilePanelSurfaceDetail(
  environmentId: FilePreviewPanelProps["environmentId"],
  cwd: string,
  projectId: FilePreviewPanelProps["projectId"],
  surface: Extract<RightPanelSurface, { kind: "file" | "files" }> | null,
): SurfaceDetail | undefined {
  const requestedPath =
    surface?.kind === "file" && !surface.attachment ? surface.relativePath : null;
  const path = resolveFilePreviewPath(requestedPath, cwd);
  const additionalRoots = useEnvironmentSettings(
    environmentId,
    (settings) =>
      resolveProjectSettings(settings, projectId ?? null).settings.additionalWorkspaceRoots,
  );
  const roots = resolveFileExplorerRoots({ workspaceRoot: cwd, additionalRoots });
  const { root, filePath } = resolveFilePanelReadPath(roots, path);
  const external = path !== null && isHostPath(path) && root?.host !== false;
  const sharedPath = external ? undefined : surfaceRelativePath(filePath);
  const file = useProjectFileQuery(
    environmentId,
    root?.cwd ?? cwd,
    filePath,
    sharedPath !== undefined && cwd !== "",
  );
  if (surface?.kind === "files") return { kind: "files" };
  if (surface?.kind !== "file") return undefined;
  if (external || surface.attachment || !cwd) return { kind: "file" };
  if (path === null) return { kind: "files" };
  const isFolder = isFilePanelFolder(file, surface.folderTrail);
  return { kind: isFolder ? "files" : "file", ...(sharedPath ? { path: sharedPath } : {}) };
}

// Absolute paths in explorer roots use the matching root for reads.
function resolveFilePanelReadPath(
  roots: ReturnType<typeof resolveFileExplorerRoots>,
  relativePath: string | null,
) {
  const root = roots.find(
    (candidate) =>
      relativePath !== null &&
      explorerSelectedPathForRoot({ relativePath, root: candidate }) !== null,
  );
  return {
    root,
    filePath: root
      ? (explorerSelectedPathForRoot({ relativePath, root }) ?? relativePath)
      : relativePath,
  };
}

function isFilePanelFolder(
  file: ReturnType<typeof useProjectFileQuery>,
  folderTrail: string | undefined,
) {
  return file.isNotFile || (folderTrail !== undefined && file.data === null && file.error === null);
}

export default function FilePreviewPanel({
  environmentId,
  cwd,
  projectName,
  projectId,
  relativePath: requestedPath,
  attachment,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  openInShortcutEnabled,
  revealLine,
  revealRequestId,
  onOpenFile,
  onNavigateFolder,
  folderTrail,
  onSurfaceLines,
  onPendingChange,
  selectedFilePending,
  workspaceMutationId,
}: FilePreviewPanelProps) {
  const gt = useGT();
  const relativePath =
    attachment === undefined ? resolveFilePreviewPath(requestedPath, cwd) : requestedPath;
  const draft = typeof composerDraftTarget === "string";
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const { resolvedTheme } = useTheme();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(environmentId);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const previewAvailable = usePreviewAvailable(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const isVideo = relativePath !== null && isWorkspaceVideoPreviewPath(relativePath);
  const isAudio = relativePath !== null && !isVideo && isWorkspaceAudioPreviewPath(relativePath);
  const isImage = relativePath !== null && !isVideo && isWorkspaceImagePreviewPath(relativePath);
  const isMedia = isImage || isVideo || isAudio;
  const isPdf = relativePath !== null && isPdfPreviewFile(relativePath);
  const isDocument =
    relativePath !== null &&
    (binaryPreviewKind({ name: relativePath }) !== null ||
      officePreviewKind({ name: relativePath }) !== null ||
      isWorkspaceFontPreviewPath(relativePath));
  const isHtml = relativePath !== null && !isPdf && isBrowserPreviewFile(relativePath);
  const isHostFile =
    attachment !== undefined || (relativePath !== null && isHostPath(relativePath));
  const fileAccess = useFilesystemReadAccess(environmentId);
  const { canReadFiles } = fileAccess;
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const additionalWorkspaceRoots = useEnvironmentSettings(
    environmentId,
    (settings) =>
      resolveProjectSettings(settings, projectId ?? null).settings.additionalWorkspaceRoots,
  );
  const explorerRoots = resolveFileExplorerRoots({
    workspaceRoot: cwd,
    additionalRoots: additionalWorkspaceRoots,
  });
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const rawServerSettings = useEnvironmentSettings(environmentId, (settings) => settings);
  const addWorkspaceFolder = async () => {
    const picked = await readLocalApi()?.dialogs.pickFolder();
    if (!picked || projectId === undefined || projectId === null) return;
    const normalized = normalizeProjectPathForComparison(picked);
    if (
      normalizeProjectPathForComparison(cwd) === normalized ||
      additionalWorkspaceRoots.some(
        (root) => normalizeProjectPathForComparison(root) === normalized,
      )
    ) {
      return;
    }
    const result = mapAtomCommandResult(
      await updateServerSettings({
        environmentId,
        input: {
          patch: {
            projectSettingsOverrides: {
              [projectId]: {
                ...rawServerSettings.projectSettingsOverrides[projectId],
                additionalWorkspaceRoots: [...additionalWorkspaceRoots, picked],
              },
            },
          },
        },
      }),
      () => undefined,
    );
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: "Workspace folder not added",
        description: "The project's additional workspace folders could not be updated.",
      });
    }
  };
  const { root: fileExplorerRoot, filePath: fileRelativePath } = resolveFilePanelReadPath(
    explorerRoots,
    relativePath,
  );
  const fileCwd = fileExplorerRoot?.cwd ?? cwd;
  const file = useProjectFileQuery(
    environmentId,
    fileCwd,
    fileRelativePath,
    attachment === undefined && relativePath !== null,
  );
  const [fileRefreshRevision, setFileRefreshRevision] = useState(0);
  const attemptedPath = file.readError?.resolvedPath ?? file.readError?.operationPath;
  // Folder links fail file reads; retain mutation refresh to detect conversion to files. Host folders own
  // roots; folderTrail keeps descendants.
  const breadcrumbPath =
    attachment !== undefined ? null : (relativePath ?? (folderTrail === undefined ? null : ""));
  // Reset crumbs when a host trail reaches the workspace root and no longer passes through the current path.
  const breadcrumbTrail =
    breadcrumbPath === null ? null : retainedBreadcrumbTrail(folderTrail, breadcrumbPath);
  // A trail implies a folder before reads settle, preventing file-preview flashes while navigating up.
  const isFolder = attachment === undefined && isFilePanelFolder(file, folderTrail);
  const hostFolderPath = isFolder && isHostFile ? relativePath : null;
  // A chat-linked folder reads as a file until its read settles, and revealing a
  // folder selects it in its parent instead of opening it, so reveal waits.
  const revealsInFileManager =
    !isFolder &&
    (file.data !== null || file.error !== null) &&
    serverConfig?.shellRevealInFileManager === true;
  // Everything preview-related keys off previewPath; a folder has no preview.
  const previewPath = isFolder ? null : relativePath;
  const [explorerOpen, setExplorerOpen] = useState(initialExplorerOpen);
  const showExplorer = shouldShowFileExplorer({
    relativePath: previewPath,
    explorerOpen,
    attachmentOpen: attachment !== undefined,
    workspaceRoots: explorerRoots.map((root) => root.cwd),
  });
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    RENDER_MARKDOWN_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const [renderBrowserFilePreferred, setRenderBrowserFilePreferred] = useLocalStorage(
    RENDER_BROWSER_FILE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [renderTablePreferred, setRenderTablePreferred] = useLocalStorage(
    RENDER_TABLE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  // Reveal ids restart at one per file; pair with the path so dismissal cannot swallow another file's reveal.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const panelRootRef = useRef<HTMLDivElement>(null);
  // A right-click collapses the DOM selection before the menu opens; the last good one is kept.
  const lastPanelSelectionRef = useRef<{
    path: string;
    text: string;
    startLine?: number | undefined;
    endLine?: number | undefined;
  } | null>(null);
  const [selectionOffer, setSelectionOffer] = useState<{
    top: number;
    left: number;
    text: string;
  } | null>(null);
  // Selecting text in a file offers the snippet as a composer review comment. The offer tracks
  // selectionchange so it survives virtualization and shows while the drag is still in progress.
  // Shadow-tree previews keep their selection in composed ranges; plain text uses the plain range.
  const panelSelection = (): { text: string; rect: DOMRect } | null => {
    const root = panelRootRef.current;
    const selection = document.getSelection();
    if (root === null || selection === null) return null;
    let range: Range | undefined;
    if (!selection.isCollapsed && selection.rangeCount > 0) {
      const candidate = selection.getRangeAt(0);
      // Chromium clamps document-level ranges at the shadow boundary, so a
      // collapsed getRangeAt(0) means "selection lives in a shadow root" — keep looking.
      if (!candidate.collapsed) range = candidate;
    }
    if (range === undefined) {
      const shadowRoots: ShadowRoot[] = [];
      root.querySelectorAll("*").forEach((el) => {
        if (el.shadowRoot) shadowRoots.push(el.shadowRoot);
      });
      const staticRange = selection.getComposedRanges?.({ shadowRoots })[0];
      if (staticRange !== undefined) {
        const lifted = document.createRange();
        try {
          lifted.setStart(staticRange.startContainer, staticRange.startOffset);
          lifted.setEnd(staticRange.endContainer, staticRange.endOffset);
          if (!lifted.collapsed) range = lifted;
        } catch {
          range = undefined;
        }
      }
      // Older engines hide shadow selections from both APIs but keep a per-root Selection.
      if (range === undefined) {
        for (const shadowRoot of shadowRoots) {
          const rootSelection = (
            shadowRoot as ShadowRoot & { getSelection?: () => Selection | null }
          ).getSelection?.();
          if (rootSelection != null && !rootSelection.isCollapsed && rootSelection.rangeCount > 0) {
            const candidate = rootSelection.getRangeAt(0);
            if (!candidate.collapsed) {
              range = candidate;
              break;
            }
          }
        }
      }
    }
    if (range === undefined || range.collapsed) return null;
    const anchorNode = range.commonAncestorContainer;
    const anchor =
      anchorNode instanceof ShadowRoot
        ? anchorNode.host
        : anchorNode instanceof Element
          ? anchorNode
          : (anchorNode?.parentElement ?? null);
    // contains() doesn't cross shadow boundaries — climb host chains to the light DOM first.
    let anchorScope: Node | null = anchor;
    while (anchorScope !== null && !root.contains(anchorScope)) {
      const scopeRoot = anchorScope.getRootNode();
      anchorScope = scopeRoot instanceof ShadowRoot ? scopeRoot.host : null;
    }
    if (anchor === null || anchorScope === null || anchor.closest("input, textarea") !== null)
      return null;
    const text = range.toString();
    return text.trim().length === 0 ? null : { text, rect: range.getBoundingClientRect() };
  };
  // Editable/shadow surfaces report their selection directly; it feeds the menu and pill paths.
  // Retained selections are keyed by path and intentionally kept after a collapse so a
  // right-click can still act on the last selection in this file.
  const handlePanelSelectionChange = (
    selection: { startLine: number; endLine: number; text: string } | null,
  ) => {
    if (relativePath === null) return;
    onSurfaceLines?.(selection ? { start: selection.startLine, end: selection.endLine } : null);
    if (selection !== null) lastPanelSelectionRef.current = { path: relativePath, ...selection };
  };
  const updateSelectionOffer = useStableCallback(() => {
    const root = panelRootRef.current;
    const clear = () => setSelectionOffer((current) => (current === null ? current : null));
    if (root === null || file.data === null || relativePath === null || attachment !== undefined) {
      clear();
      return;
    }
    const selected = panelSelection();
    if (selected === null) {
      clear();
      return;
    }
    lastPanelSelectionRef.current = { path: relativePath, text: selected.text };
    const rect = selected.rect;
    const rootRect = root.getBoundingClientRect();
    setSelectionOffer({
      top: Math.max(rect.top - rootRect.top - 32, 4),
      left: Math.min(
        Math.max(rect.left - rootRect.left + rect.width / 2 - 48, 4),
        Math.max(rootRect.width - 96, 4),
      ),
      text: selected.text,
    });
  });
  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- positions the offer from live selection state
  useEffect(() => {
    document.addEventListener("selectionchange", updateSelectionOffer);
    return () => document.removeEventListener("selectionchange", updateSelectionOffer);
  }, [updateSelectionOffer]);
  const addSelectionToChat = () => {
    if (selectionOffer === null) return;
    addFileToChat();
    document.getSelection()?.removeAllRanges();
    setSelectionOffer(null);
  };
  // Live DOM selection wins; the right-click-collapsed selection is the fallback.
  const resolvePanelSelectionText = () => {
    const live = panelSelection();
    if (live !== null) return live.text;
    const retained = lastPanelSelectionRef.current;
    return retained !== null && retained.path === relativePath ? retained.text : "";
  };
  const selectionLineRange = (selectedText: string) => {
    if (file.data === null) return null;
    const needle = selectedText.replace(/\r\n/g, "\n");
    const haystack = file.data.contents.replace(/\r\n/g, "\n");
    const at = haystack.indexOf(needle);
    if (at >= 0) {
      const startLine = haystack.slice(0, at).split("\n").length;
      return { startLine, endLine: startLine + needle.split("\n").length - 1 };
    }
    // Shadow-DOM selections join virtual rows without real newlines, so a raw
    // indexOf misses. Match on whitespace-stripped text and map the offset back.
    const strip = (value: string) => value.replace(/\s+/g, "");
    const strippedNeedle = strip(needle);
    if (strippedNeedle.length === 0) return null;
    const lines = haystack.split("\n");
    const lineStartOffsets: number[] = [];
    let offset = 0;
    const strippedLines = [];
    for (const line of lines) {
      lineStartOffsets.push(offset);
      const stripped = strip(line);
      offset += stripped.length;
      strippedLines.push(stripped);
    }
    const strippedHaystack = strippedLines.join("");
    const matchAt = strippedHaystack.indexOf(strippedNeedle);
    if (matchAt < 0) return null;
    const lineAt = (position: number) => {
      let low = 0;
      let high = lineStartOffsets.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (lineStartOffsets[middle]! <= position) low = middle;
        else high = middle - 1;
      }
      return low + 1;
    };
    return { startLine: lineAt(matchAt), endLine: lineAt(matchAt + strippedNeedle.length - 1) };
  };
  // Line-editor selections report their range directly; text selections fall back to indexOf.
  const resolvePanelSelectionRange = (selectedText: string) => {
    const retained = lastPanelSelectionRef.current;
    if (
      retained !== null &&
      retained.path === relativePath &&
      retained.startLine !== undefined &&
      retained.endLine !== undefined
    ) {
      return { startLine: retained.startLine, endLine: retained.endLine };
    }
    return selectionLineRange(selectedText);
  };
  const addFileToChat = () => {
    const linkPath =
      fileExplorerRoot !== undefined && fileExplorerRoot.cwd !== cwd
        ? relativePath
        : fileRelativePath;
    if (linkPath === null) return;
    const selectedText = resolvePanelSelectionText();
    const range = selectedText.trim().length > 0 ? resolvePanelSelectionRange(selectedText) : null;
    if (range !== null) {
      // Devin-style quoted card: file path as the title, line range, selected text.
      // Prefer real file lines — shadow-DOM selection text joins virtual rows
      // without newlines; fall back to the raw selection when lines are unavailable.
      const fileLines = file.data?.contents.replace(/\r\n/g, "\n").split("\n") ?? [];
      const sliced = fileLines.slice(range.startLine - 1, range.endLine);
      const diffText =
        sliced.length === range.endLine - range.startLine + 1 && sliced.join("").trim().length > 0
          ? sliced.join("\n")
          : selectedText.replace(/\r\n/g, "\n").trimEnd();
      const comment: ReviewCommentContext = {
        id: randomUUID(),
        sectionId: `file:${linkPath}`,
        sectionTitle: "File comment",
        filePath: linkPath,
        startIndex: range.startLine - 1,
        endIndex: range.endLine - 1,
        rangeLabel:
          range.startLine === range.endLine
            ? `L${range.startLine}`
            : `L${range.startLine}-L${range.endLine}`,
        text: "",
        diff: diffText.slice(0, 32_000),
        fenceLanguage: inferReviewCommentFenceLanguage(linkPath),
      };
      addReviewComment(composerDraftTarget, comment);
    } else {
      const fileName = linkPath.split(/[\\/]/).pop() ?? linkPath;
      writeHandoffToComposer(composerDraftTarget, { prompt: `[${fileName}](${linkPath})` });
    }
    toastManager.add({
      type: "success",
      title: "Added to the composer",
      description: "The file link is in the composer. Read it over, then send.",
    });
  };
  const handleContentContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const api = readLocalApi();
    if (!api || previewPath === null || relativePath === null) return;
    const selectedText = resolvePanelSelectionText();
    const hasSelection = selectedText.trim().length > 0;
    const items = [
      { id: "add-to-chat", label: "Add to chat" },
      hasSelection
        ? { id: "copy", label: "Copy", detail: "Ctrl+C" }
        : { id: "copy-mention", label: "Copy mention" },
    ];
    event.preventDefault();
    void api.contextMenu.show(items, { x: event.clientX, y: event.clientY }).then((clicked) => {
      if (clicked === "add-to-chat") {
        addFileToChat();
      } else if (clicked === "copy") {
        void writeTextToClipboard(selectedText);
      } else if (clicked === "copy-mention") {
        const linkPath =
          fileExplorerRoot !== undefined && fileExplorerRoot.cwd !== cwd
            ? relativePath
            : fileRelativePath;
        if (linkPath !== null) {
          const fileName = linkPath.split(/[\\/]/).pop() ?? linkPath;
          void writeTextToClipboard(`[${fileName}](${linkPath})`);
        }
      }
    });
  };
  const isMarkdown = previewPath ? isMarkdownPreviewFile(previewPath) : false;
  const isMermaid = previewPath !== null && /\.(mmd|mermaid)$/i.test(previewPath);
  const [renderMermaidPreferred, setRenderMermaidPreferred] = useLocalStorage(
    "eccode.renderMermaid",
    true,
    Schema.Boolean,
  );
  const tableDelimiter =
    previewPath && attachment === undefined ? filePreviewDelimiter({ name: previewPath }) : null;
  const revealHandled =
    revealLine === null ||
    (handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId);
  const renderMarkdown = isMarkdown && renderMarkdownPreferred && revealHandled;
  const renderMermaid = isMermaid && renderMermaidPreferred && revealHandled;
  const renderBrowserFile = isPdf || (isHtml && renderBrowserFilePreferred && revealHandled);
  const renderTable = tableDelimiter !== null && renderTablePreferred && revealHandled;
  const renderedMode = isMermaid
    ? ("mermaid" as const)
    : isMarkdown
      ? ("markdown" as const)
      : tableDelimiter
        ? ("table" as const)
        : isHtml
          ? ("html" as const)
          : null;
  const canToggleRendered =
    previewPath !== null && attachment === undefined && renderedMode !== null;
  const showsRawText =
    previewPath !== null &&
    file.data !== null &&
    !(isMarkdown && renderMarkdown) &&
    !renderMermaid &&
    !(tableDelimiter && renderTable) &&
    !renderBrowserFile &&
    !isDocument;
  const canEditTarget =
    previewPath !== null &&
    attachment === undefined &&
    !isHostFile &&
    canReadFiles &&
    canWriteFiles &&
    !fileAccess.isPending &&
    file.readError === null &&
    !file.data?.truncated &&
    !isMedia &&
    !isPdf &&
    !isDocument;
  const canEditFile = canEditTarget && file.data !== null;
  const mayOpenEditor =
    canEditTarget &&
    (file.data !== null || file.error === null) &&
    !renderBrowserFile &&
    !renderMermaid &&
    !(isMarkdown && renderMarkdown) &&
    !(tableDelimiter && renderTable);
  const contentFocusRef = useRef<HTMLDivElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const fileEditorRef = useRef<FileEditor | null>(null);
  const externalFileGetterRef = useRef<(() => FileContents) | null>(null);
  const dismissedSelectionsRef = useRef<DismissedEditorSelectionSnapshot | null>(null);
  const pendingEditFocusTargetRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly relativePath: string;
    readonly revealRequestId: number;
  } | null>(null);
  const focusEditor = (editor: FileEditor) => {
    const liveSelections = editor.getViewState().selections;
    if (liveSelections?.length) {
      dismissedSelectionsRef.current = null;
      editor.focus({ preventScroll: true });
      return;
    }

    const dismissed = dismissedSelectionsRef.current;
    dismissedSelectionsRef.current = null;
    const currentExternalFile = externalFileGetterRef.current?.();
    if (
      dismissed !== null &&
      dismissed.editor === editor &&
      dismissed.environmentId === environmentId &&
      dismissed.cwd === cwd &&
      dismissed.relativePath === relativePath &&
      dismissed.revealRequestId === revealRequestId &&
      dismissed.externalFile === currentExternalFile &&
      dismissed.selections.length > 0
    ) {
      const single = dismissed.selections.length === 1 ? dismissed.selections[0] : undefined;
      if (
        single !== undefined &&
        single.start.line === single.end.line &&
        single.start.character === single.end.character
      ) {
        editor.focus({
          preventScroll: true,
          lineNumber: single.start.line + 1,
          character: single.start.character,
        });
        return;
      }

      editor.setViewState({ ...editor.getViewState(), selections: dismissed.selections });
      editor.focus({ preventScroll: true });
      return;
    }

    // Without a caret the editor focuses with no selection, so no caret shows and typing
    // lands on whatever the browser selection held.
    editor.focus({ preventScroll: true, lineNumber: revealLine ?? "first-visible" });
  };
  const focusEditorFromContent = () => {
    const editor = fileEditorRef.current;
    if (!editor || document.activeElement !== contentFocusRef.current) return;
    pendingEditFocusTargetRef.current = null;
    focusEditor(editor);
  };
  const handleDismissSelections = (
    editor: FileEditor,
    selections: EditorSelection[],
    externalFile: FileContents,
  ) => {
    if (relativePath === null || selections.length === 0) return;
    dismissedSelectionsRef.current = {
      editor,
      environmentId,
      cwd,
      relativePath,
      revealRequestId,
      externalFile,
      selections,
    };
  };
  const handleDismissSelectionsStable = useStableCallback(handleDismissSelections);
  const handleEditorChange = (editor: FileEditor | null, getExternalFile?: () => FileContents) => {
    if (dismissedSelectionsRef.current && dismissedSelectionsRef.current.editor !== editor) {
      dismissedSelectionsRef.current = null;
    }
    fileEditorRef.current = editor;
    externalFileGetterRef.current = editor ? (getExternalFile ?? null) : null;
    if (!editor) return;
    if (document.activeElement === contentFocusRef.current) {
      focusEditorFromContent();
      return;
    }
    const pendingTarget = pendingEditFocusTargetRef.current;
    if (
      pendingTarget !== null &&
      pendingTarget.environmentId === environmentId &&
      pendingTarget.cwd === cwd &&
      pendingTarget.relativePath === relativePath &&
      pendingTarget.revealRequestId === revealRequestId
    ) {
      pendingEditFocusTargetRef.current = null;
      const active = document.activeElement;
      if (
        active === null ||
        active === document.body ||
        active === contentFocusRef.current ||
        active === editButtonRef.current
      ) {
        focusEditor(editor);
      }
    }
  };
  const handleEditorChangeStable = useStableCallback(handleEditorChange);
  const focusEditorOnTreeRowClickOrEnter = (event: {
    nativeEvent: Event;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  }) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = event.nativeEvent
      .composedPath()
      .find(
        (node): node is Element =>
          node instanceof Element && node.matches('[role="treeitem"][data-item-path]'),
      );
    const path = row?.getAttribute("data-item-path");
    if (!path || path.endsWith("/")) return;
    requestWorkspaceFocus({ area: "panel", selector: "[data-file-content-focus]" });
  };
  const rendered = isMermaid
    ? renderMermaid
    : isMarkdown
      ? renderMarkdown
      : tableDelimiter
        ? renderTable
        : renderBrowserFile;
  const setRenderedPreferred = isMermaid
    ? setRenderMermaidPreferred
    : isMarkdown
      ? setRenderMarkdownPreferred
      : tableDelimiter
        ? setRenderTablePreferred
        : setRenderBrowserFilePreferred;
  const editActionLabel = rendered ? gt("Edit source") : gt("Edit");
  const handleEditAction = () => {
    if (!canEditFile || relativePath === null) return;
    if (rendered && canToggleRendered && renderedMode) {
      onSurfaceLines?.(null);
      setRenderedPreferred(false);
      setHandledReveal(null);
    } else if (fileEditorRef.current !== null) {
      pendingEditFocusTargetRef.current = null;
      focusEditor(fileEditorRef.current);
      return;
    }
    pendingEditFocusTargetRef.current = {
      environmentId,
      cwd,
      relativePath,
      revealRequestId,
    };
    requestWorkspaceFocus({ area: "panel", selector: "[data-file-content-focus]" });
  };
  const canOpenInBrowser =
    canOperatePreview &&
    previewPath !== null &&
    attachment === undefined &&
    !isVideo &&
    previewAvailable &&
    isBrowserPreviewFile(previewPath);
  // Navigating up preserves the file tab; retain the trail's path spelling to find its folder tab.
  const navigateToFolder = (crumbPath: string) => {
    const path =
      breadcrumbTrail !== null && breadcrumbPathOf(breadcrumbTrail) === crumbPath
        ? breadcrumbTrail
        : crumbPath;
    onNavigateFolder(path, retainedBreadcrumbTrail(breadcrumbTrail ?? undefined, path), !isFolder);
  };
  const absolutePath =
    breadcrumbPath === ""
      ? cwd
      : relativePath && attachment === undefined
        ? resolvePathLinkTarget(relativePath, cwd)
        : null;
  const onFilePostRender = useFileLineReveal(relativePath, revealLine, revealRequestId);
  // Mounting the file read under the workspace mutation id refetches it after each mutation.
  useAtomMount(
    canReadFiles &&
      attachment === undefined &&
      relativePath !== null &&
      // Skip mutation reads for media and documents; folders still detect conversion to files.
      (isFolder || (!isMedia && !isPdf && !isDocument)) &&
      !selectedFilePending
      ? revisionedQuery(
          getProjectFileQueryAtom(environmentId, fileCwd, fileRelativePath),
          workspaceMutationId,
        )
      : NO_FILE_REVISION_ATOM,
  );

  // oxlint-disable-next-line eccode/no-unreasoned-state-sync -- scrolls the breadcrumb DOM so the deepest and current crumbs are in view after commit
  useEffect(() => {
    const crumbs = breadcrumbRef.current?.querySelectorAll<HTMLElement>("[data-file-crumb]");
    // Show the deepest crumb when it fits, but never at the cost of the current one.
    crumbs?.[crumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" });
    breadcrumbRef.current
      ?.querySelector<HTMLElement>("[data-current-file-crumb='true']")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new path or trail re-renders the crumbs, so the current one scrolls back into view.
  }, [breadcrumbPath, breadcrumbTrail]);

  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const handleOpenInBrowser = () => {
    if (!canReadFiles || !canOperatePreview || !absolutePath || !environmentHttpBaseUrl) return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: absolutePath,
        workspaceRoot: cwd,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open file in browser",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    })();
  };

  if (attachment === undefined && !canReadFiles) {
    if (fileAccess.isPending) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          Checking file access...
        </div>
      );
    }
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {fileAccess.error ?? "This connection cannot read host files."}
      </div>
    );
  }

  return (
    <div
      ref={panelRootRef}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      onMouseUpCapture={updateSelectionOffer}
    >
      {selectionOffer !== null ? (
        <div
          className="absolute z-50"
          style={{ top: selectionOffer.top, left: selectionOffer.left }}
          // The button must not collapse the selection before the click resolves.
          onMouseDown={(event) => event.preventDefault()}
        >
          <Button size="xs" variant="secondary" onClick={addSelectionToChat}>
            <MessageSquarePlusIcon aria-hidden className="size-3" />
            Add to chat
          </Button>
        </div>
      ) : null}
      {breadcrumbPath !== null && breadcrumbTrail !== null ? (
        <div
          className={cn(FILE_SURFACE_SUBHEADER_CLASS, "@container/file-subheader")}
          data-surface-subheader
        >
          <ScrollArea
            radius="none"
            ref={breadcrumbRef}
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1"
            data-file-breadcrumbs
          >
            <div className="flex h-full w-max min-w-full items-center text-xs">
              <FileBreadcrumbs
                cwd={cwd}
                environmentId={environmentId}
                onNavigateFolder={navigateToFolder}
                onOpenFile={onOpenFile}
                projectName={projectName}
                relativePath={breadcrumbPath}
                trail={breadcrumbTrail}
                workspaceMutationId={workspaceMutationId}
              />
            </div>
          </ScrollArea>
          {canEditFile && relativePath !== null ? (
            <FileSaveStatusControls
              environmentId={environmentId}
              cwd={cwd}
              relativePath={relativePath}
              onPendingChange={onPendingChange}
            />
          ) : null}
          {canEditFile ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    ref={editButtonRef}
                    type="button"
                    size="compact"
                    variant="ghost"
                    className="shrink-0"
                    aria-label={editActionLabel}
                    onClick={handleEditAction}
                  >
                    <PencilIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="hidden @[28rem]/file-subheader:inline">{editActionLabel}</span>
                  </Button>
                }
              />
              <TooltipPopup>{editActionLabel}</TooltipPopup>
            </Tooltip>
          ) : null}
          {absolutePath &&
          (environmentId === primaryEnvironmentId ||
            environmentId === hostEnvironmentId ||
            remoteOpenState.mode !== "local-exec") ? (
            <OpenInPicker
              environmentId={environmentId}
              keybindings={keybindings}
              availableEditors={availableEditors}
              enableShortcut={openInShortcutEnabled}
              openInCwd={absolutePath}
              openInCwdIsFile={file.isFile}
              compact
              revealFileManager={revealsInFileManager}
            />
          ) : null}
          {canToggleRendered && renderedMode && !(canEditFile && rendered) ? (
            <FileSurfaceAction
              label={renderedToggleLabel(renderedMode, rendered)}
              pressed={rendered}
              onPress={() => {
                const pressed = !rendered;
                if (pressed) onSurfaceLines?.(null);
                setRenderedPreferred(pressed);
                setHandledReveal(
                  pressed && relativePath !== null
                    ? { path: relativePath, requestId: revealRequestId }
                    : null,
                );
              }}
            >
              {rendered ? (
                <Code2Icon className="size-3.5" />
              ) : renderedMode === "table" ? (
                <Table2Icon className="size-3.5" />
              ) : (
                <EyeIcon className="size-3.5" />
              )}
            </FileSurfaceAction>
          ) : null}
          {showsRawText ? (
            <FileSurfaceAction
              label={wordWrap ? "Disable word wrap" : "Enable word wrap"}
              pressed={wordWrap}
              onPress={() => setWordWrapOverride(!wordWrap)}
            >
              <WrapTextIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {canOpenInBrowser ? (
            <FileSurfaceAction label="Open file in preview browser" onPress={handleOpenInBrowser}>
              <Globe2 className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {/* Absolute paths are host files, but a path inside a workspace root still has a tree. */}
          {previewPath !== null &&
          shouldShowFileExplorer({
            relativePath: previewPath,
            explorerOpen: true,
            attachmentOpen: attachment !== undefined,
            workspaceRoots: explorerRoots.map((root) => root.cwd),
          }) ? (
            <FileSurfaceAction
              label={explorerOpen ? "Hide file explorer" : "Show file explorer"}
              pressed={explorerOpen}
              onPress={toggleExplorer}
            >
              <FolderTree className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
        </div>
      ) : null}
      {relativePath && !attachment && !isHostFile && !canWriteFiles && !fileAccess.isPending ? (
        <div className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
          Read-only connection. Unsaved edits are kept until write access returns.
        </div>
      ) : null}
      {previewPath &&
      attachment === undefined &&
      !isMedia &&
      !renderBrowserFile &&
      file.data?.truncated &&
      (draft || isMarkdown || isMermaid || isHtml) ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground">
          Preview limited to the first 1 MB of a {file.data.byteLength.toLocaleString()} byte file.
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          className={cn("min-w-0 flex-1 flex-col overflow-hidden", previewPath ? "flex" : "hidden")}
          onContextMenu={handleContentContextMenu}
        >
          {mayOpenEditor ? (
            // Panel focus lands here and passes to the editor once it attaches. sr-only keeps the
            // 1px box workspace focus needs, and clips it so clicks in the file never reach it.
            // The hand-off waits a microtask: workspace focus checks that focus stayed here.
            <div
              ref={contentFocusRef}
              tabIndex={-1}
              data-workspace-focus-default
              data-file-content-focus
              aria-label="File contents"
              className="sr-only"
              onFocus={() => queueMicrotask(focusEditorFromContent)}
            />
          ) : null}
          {isFolder ? null : relativePath && attachment ? (
            <AttachmentFilePreview
              key={`${environmentId}:${attachment.id}`}
              name={attachment.name}
              mimeType={attachment.mimeType}
              sizeBytes={attachment.sizeBytes}
              asset={{ environmentId, attachmentId: attachment.id }}
              htmlRender={attachment.htmlRender === true}
              threadRef={threadRef}
            />
          ) : relativePath && isVideo && absolutePath ? (
            <WorkspaceVideoPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath && isAudio && absolutePath ? (
            <WorkspaceAudioPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath && isImage && absolutePath ? (
            <WorkspaceImagePreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              alt={relativePath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath && renderBrowserFile && absolutePath ? (
            <WorkspaceBrowserPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              title={relativePath}
              workspaceMutationId={workspaceMutationId}
            />
          ) : relativePath &&
            absolutePath &&
            file.data?.truncated &&
            !isDocument &&
            !draft &&
            !isMarkdown &&
            !isMermaid &&
            !isHtml ? (
            <WorkspaceLargeTextPreview
              key={`${absolutePath}:${renderTable}:${fileRefreshRevision}`}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              name={relativePath}
              delimiter={renderTable ? tableDelimiter : null}
              workspaceMutationId={workspaceMutationId}
              revealLine={revealLine}
              revealRequestId={revealRequestId}
              wordWrap={wordWrap}
            />
          ) : relativePath &&
            absolutePath &&
            (isDocument || file.readError?.failure === "binary_file") ? (
            <WorkspaceDocumentPreview
              key={`${environmentId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              document={isDocument}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath.split(/[\\/]/).at(-1) || relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
            />
          ) : relativePath && file.error && file.data === null ? (
            <div
              role="alert"
              className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-auto"
            >
              <div className="my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed">
                <p className="text-destructive">
                  {file.readError ? filePreviewReadErrorMessage(file.readError) : file.error}
                </p>
                {attemptedPath ? (
                  <p className="text-muted-foreground">
                    Attempted path
                    <code className="block break-all font-mono text-foreground select-all">
                      {attemptedPath}
                    </code>
                  </p>
                ) : null}
                {!isHostFile ? (
                  <p className="text-muted-foreground">
                    Workspace folder:{" "}
                    <code className="break-all font-mono select-all">
                      {file.readError?.cwd ?? cwd}
                    </code>
                    . Check the link's path or locate the file in Files.
                  </p>
                ) : null}
              </div>
            </div>
          ) : relativePath && file.data === null ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <Spinner size="lg" />
            </div>
          ) : relativePath && file.data ? (
            renderMermaid ? (
              <Suspense fallback={<FileSurfaceLoading />}>
                <MermaidFilePreview text={file.data.contents} />
              </Suspense>
            ) : isMarkdown && renderMarkdown ? (
              <RenderedMarkdownSurface
                key={relativePath}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                threadRef={threadRef}
                contents={file.data.contents}
                workspaceMutationId={workspaceMutationId}
                readOnly={!canEditFile}
              />
            ) : tableDelimiter && renderTable ? (
              <DelimitedTablePreview
                key={relativePath}
                name={relativePath}
                text={file.data.contents}
                delimiter={tableDelimiter}
              />
            ) : !canEditFile ? (
              <SourceFilePreview
                name={relativePath}
                text={file.data.contents}
                cacheKey={projectFileCacheKey(cwd, relativePath, file.data.contents)}
                onPostRender={onFilePostRender}
                wordWrap={wordWrap}
                onSelectionChange={handlePanelSelectionChange}
              />
            ) : (
              <DiffWorkerPoolProvider>
                <EditableFileSurface
                  key={`${relativePath}:${resolvedTheme}`}
                  environmentId={environmentId}
                  projectId={projectId}
                  cwd={cwd}
                  relativePath={relativePath}
                  composerDraftTarget={composerDraftTarget}
                  contents={file.data.contents}
                  resolvedTheme={resolvedTheme}
                  revealRequestId={revealRequestId}
                  wordWrap={wordWrap}
                  onPostRender={onFilePostRender}
                  onEditorChange={handleEditorChangeStable}
                  onDismissSelections={handleDismissSelectionsStable}
                  onLineSelectionChange={handlePanelSelectionChange}
                />
              </DiffWorkerPoolProvider>
            )
          ) : null}
        </div>
        {showExplorer ? (
          <FileExplorerPane resizable={Boolean(previewPath)}>
            <div
              className="contents"
              onClick={focusEditorOnTreeRowClickOrEnter}
              onKeyDown={(event) => {
                if (event.key === "Enter") focusEditorOnTreeRowClickOrEnter(event);
              }}
            >
              {hostFolderPath !== null || explorerRoots.length === 1 ? (
                <FileBrowserPanel
                  key={`${environmentId}:${hostFolderPath ?? cwd}`}
                  environmentId={environmentId}
                  cwd={hostFolderPath ?? cwd}
                  projectName={hostFolderPath ?? projectName}
                  hostFolder={hostFolderPath !== null}
                  selectedPath={
                    hostFolderPath === null
                      ? relativePath
                      : trailChildOf(hostFolderPath, breadcrumbTrail ?? hostFolderPath)
                  }
                  selectedPathRevealId={revealRequestId}
                  onOpenFile={onOpenFile}
                  answersPanelFind={!previewPath}
                  workspaceMutationId={workspaceMutationId}
                  {...(previewPath && !isMedia && !isPdf
                    ? {
                        onRefreshSelectedFile: () => {
                          if (!isDocument) file.refresh();
                          setFileRefreshRevision((value) => value + 1);
                        },
                      }
                    : {})}
                />
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {explorerRoots.map((root, index) => (
                    <FileExplorerRootSection key={root.cwd} label={root.label} path={root.cwd}>
                      <FileBrowserPanel
                        key={`${environmentId}:${root.cwd}`}
                        environmentId={environmentId}
                        cwd={root.cwd}
                        projectName={root.label}
                        hostFolder={root.host}
                        selectedPath={explorerSelectedPathForRoot({ relativePath, root })}
                        selectedPathRevealId={revealRequestId}
                        onOpenFile={onOpenFile}
                        answersPanelFind={!previewPath && index === 0}
                        workspaceMutationId={workspaceMutationId}
                        {...(previewPath && !isMedia && !isPdf
                          ? {
                              onRefreshSelectedFile: () => {
                                if (!isDocument) file.refresh();
                                setFileRefreshRevision((value) => value + 1);
                              },
                            }
                          : {})}
                      />
                    </FileExplorerRootSection>
                  ))}
                  {hostFolderPath === null && projectId !== undefined && projectId !== null ? (
                    <button
                      type="button"
                      onClick={() => void addWorkspaceFolder()}
                      className="flex h-7 shrink-0 items-center gap-1 px-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
                    >
                      <FolderPlusIcon className="size-3.5 shrink-0" />
                      Add workspace folder
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          </FileExplorerPane>
        ) : null}
      </div>
    </div>
  );
}

const LargeTextViewer = lazy(() => import("./LargeTextViewer"));
export function WorkspaceLargeTextPreview(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  absolutePath: string;
  name: string;
  delimiter: "," | "\t" | null;
  workspaceMutationId: string | null;
  revealLine: number | null;
  revealRequestId: number;
  wordWrap: boolean;
}) {
  const resource = {
    _tag: "media-file",
    threadId: props.threadRef.threadId,
    path: props.absolutePath,
    disposition: "attachment",
  } as const;
  const copyContents = useRef<(() => Promise<string>) | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(props.name),
  });
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: "Could not read file",
      description: cause instanceof Error ? cause.message : "Try again.",
    });
  };
  // Each workspace mutation re-mints the URL, so an edited file loads its new bytes.
  const assetUrl = useAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const contentRevision = JSON.stringify([
    props.environmentId,
    resource,
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : null,
    revision,
  ]);
  const [loaded, setLoaded] = useState<{ revision: string; url: string } | null>(null);
  if (assetUrl._tag === "Success" && loaded?.revision !== contentRevision) {
    setLoaded({ revision: contentRevision, url: assetUrl.url });
  }
  if (assetUrl._tag === "Failure")
    return (
      <FileSurfaceFailure
        message="Unable to load file preview."
        onRetry={() => {
          setRevision((value) => value + 1);
          void refreshAssetUrl().catch(showError);
        }}
      />
    );
  if (assetUrl._tag !== "Success" || loaded === null)
    return <div className="p-6 text-xs text-muted-foreground">Loading…</div>;
  const src = `${loaded.url}${loaded.url.includes("?") ? "&" : "?"}revision=${encodeURIComponent(loaded.revision)}`;
  return (
    <>
      <div className={FILE_SURFACE_SUBHEADER_CLASS}>
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">Full file</span>
        <FileSurfaceAction
          label={isCopied ? "Copied" : "Copy contents"}
          onPress={() => {
            const copy = copyContents.current;
            if (!copy) return;
            void copy()
              .then((text) => copyToClipboard(text, undefined))
              .catch(showError);
          }}
        >
          {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        </FileSurfaceAction>
        <FileSurfaceAction
          label={saving ? "Preparing file…" : "Save file"}
          disabled={saving}
          onPress={() => {
            setSaving(true);
            void (async () => {
              const url = await refreshAssetUrl();
              if (!url) throw new Error("Reconnect to the environment and try again.");
              const response = await fetch(url);
              if (!response.ok) throw new Error("The file could not be loaded. Try again.");
              const downloadUrl = URL.createObjectURL(await response.blob());
              setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
              const anchor = document.createElement("a");
              anchor.href = downloadUrl;
              anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
              anchor.click();
            })()
              .catch(showError)
              .finally(() => setSaving(false));
          }}
        >
          <DownloadIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
      <Suspense fallback={<div className="p-6 text-xs text-muted-foreground">Loading…</div>}>
        <LargeTextViewer
          key={`${src}:${revision}`}
          name={props.name}
          copyContents={copyContents}
          onRetry={() => {
            void refreshAssetUrl()
              .then(() => setRevision((value) => value + 1))
              .catch(showError);
          }}
          src={src}
          delimiter={props.delimiter}
          revealLine={props.revealLine}
          revealRequestId={props.revealRequestId}
          wordWrap={props.wordWrap}
        />
      </Suspense>
    </>
  );
}
