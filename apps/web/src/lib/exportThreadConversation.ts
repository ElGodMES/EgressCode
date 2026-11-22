import { scopedThreadKey } from "@egresscode/client-runtime/environment";
import { thrownErrorMessage } from "@egresscode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@egresscode/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@egresscode/contracts";
import {
  buildConversationExportFilename,
  formatConversationExportJson,
  formatConversationExportMarkdown,
} from "@egresscode/shared/conversationExport";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import {
  ClipboardApiUnavailableError,
  ClipboardWriteError,
  writeTextToClipboard,
} from "../hooks/useCopyToClipboard";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";

type ExportMode = "export-markdown" | "export-json" | "copy-markdown";

const inFlightExports = new Set<string>();
const listeners = new Set<() => void>();
const markdownMimeType = "text/markdown;charset=utf-8";
const isClipboardError = Schema.is(
  Schema.Union([ClipboardWriteError, ClipboardApiUnavailableError]),
);

export function subscribeToThreadExports(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isThreadExportInFlight(threadRef: ScopedThreadRef): boolean {
  return inFlightExports.has(scopedThreadKey(threadRef));
}

function notifyThreadExportListeners() {
  for (const listener of listeners) listener();
}

function downloadConversationExportFile(filename: string, contents: string, mimeType: string) {
  const url = URL.createObjectURL(new Blob([contents], { type: mimeType }));
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
}

export async function runThreadConversationExport(
  threadRef: ScopedThreadRef,
  mode: ExportMode,
  fallbackTitle: string,
  now: Date = new Date(Date.now()),
): Promise<void> {
  const key = scopedThreadKey(threadRef);
  if (inFlightExports.has(key)) return;
  inFlightExports.add(key);
  const copying = mode === "copy-markdown";
  const data = { threadRef };
  let clipboardDownload: { filename: string; markdown: string } | undefined;
  let toastId: ReturnType<typeof toastManager.add> | undefined;

  try {
    notifyThreadExportListeners();
    toastId = toastManager.add(
      stackedThreadToast({
        type: "loading",
        title: copying ? m(msg("Copying conversation…")) : m(msg("Exporting conversation…")),
        data,
      }),
    );
    const result = await runAtomCommand(
      appAtomRegistry,
      orchestrationEnvironment.threadExport,
      { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        toastManager.close(toastId);
        return;
      }
      throw squashAtomCommandFailure(result);
    }

    const payload = result.value;
    const title = payload.thread.title || fallbackTitle;
    const format = mode === "export-json" ? "json" : "md";
    const filename = buildConversationExportFilename(title, format, now);
    const contents =
      format === "json"
        ? formatConversationExportJson(payload)
        : formatConversationExportMarkdown(payload);
    if (copying) {
      clipboardDownload = { filename, markdown: contents };
      await writeTextToClipboard(contents, {
        target: "conversation Markdown",
        unavailableMessage: msg(
          "Clipboard API is unavailable while copying conversation Markdown.",
        ),
        failureMessage: msg("Failed to copy conversation Markdown to the clipboard."),
      });
    } else {
      downloadConversationExportFile(
        filename,
        contents,
        format === "json" ? "application/json;charset=utf-8" : markdownMimeType,
      );
    }
    toastManager.update(
      toastId,
      stackedThreadToast({
        type: "success",
        title: copying ? m(msg("Copied Markdown to clipboard")) : m(msg("Exported conversation")),
        description: copying ? title : filename,
        data,
      }),
    );
  } catch (error) {
    const id = toastId;
    const download = clipboardDownload;
    const actionProps =
      id !== undefined && download && isClipboardError(error)
        ? {
            children: m(msg("Download .md")),
            onClick: () => {
              downloadConversationExportFile(
                download.filename,
                download.markdown,
                markdownMimeType,
              );
              toastManager.close(id);
            },
          }
        : undefined;
    const failure = stackedThreadToast({
      type: "error",
      title: copying
        ? m(msg("Failed to copy conversation"))
        : m(msg("Failed to export conversation")),
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      data,
      ...(actionProps ? { actionProps } : {}),
    });
    if (id === undefined) {
      toastManager.add(failure);
    } else {
      toastManager.update(id, failure);
    }
  } finally {
    inFlightExports.delete(key);
    notifyThreadExportListeners();
  }
}
