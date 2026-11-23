import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ReceivedProjectIcon,
  StoredProjectIcon,
  PROJECT_READ_FILE_SLICE_DEFAULT_MAX_LINES,
  PROJECT_READ_FILE_SLICE_MAX_BYTES,
  PROJECT_READ_FILE_SLICE_MAX_LINES,
  PROJECT_READ_FILE_SLICE_MAX_SOURCE_BYTES,
  PROJECT_READ_FILE_SLICE_PATH_MAX_LENGTH,
  PROJECT_READ_FILE_SLICE_SYMBOL_MAX_LENGTH,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectReadFileSliceInput,
  ProjectReadFileSliceResult,
  ProjectReadFileSliceStatus,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectMutation,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodeProjectCreatePayload = Schema.decodeUnknownSync(ProjectCreatePayload);
const decodeProjectUpdatePayload = Schema.decodeUnknownSync(ProjectUpdatePayload);
const decodeProjectMutation = Schema.decodeUnknownSync(ProjectMutation);

describe("project RPC errors", () => {
  it("keeps whitespace in file paths across the wire", () => {
    const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) =>
      Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value));

    for (const relativePath of [" ", " report.txt", "report.txt\t"]) {
      const cwd = "/workspace";
      const resolvedPath = `${cwd}/${relativePath}`;
      expect(roundTrip(ProjectReadFileInput, { cwd, relativePath }).relativePath).toBe(
        relativePath,
      );
      expect(
        roundTrip(ProjectWriteFileInput, { cwd, relativePath, contents: "" }).relativePath,
      ).toBe(relativePath);
      expect(
        roundTrip(ProjectReadFileResult, {
          relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
        }).relativePath,
      ).toBe(relativePath);
      expect(roundTrip(ProjectWriteFileResult, { relativePath }).relativePath).toBe(relativePath);
      for (const FileError of [ProjectReadFileError, ProjectWriteFileError]) {
        const error = new FileError({
          cwd,
          relativePath,
          failure: "operation_failed",
          resolvedPath,
          operationPath: resolvedPath,
        });
        expect(roundTrip(FileError, error)).toMatchObject({
          relativePath,
          resolvedPath,
          operationPath: resolvedPath,
        });
      }
    }
  });

  it("derives stable messages from structured request context while retaining causes", () => {
    const cause = new Error("sensitive platform detail");
    const searchError = new ProjectSearchEntriesError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 20,
      failure: "search_index_search_failed",
      normalizedCwd: "/workspace",
      detail: "index unavailable",
      cause,
    });
    const readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "src/index.ts",
      failure: "operation_failed",
      operation: "read",
      operationPath: "/workspace/src/index.ts",
      resolvedPath: "/workspace/src/index.ts",
      cause,
    });

    expect(searchError.message).toBe("Failed to search workspace entries in '/workspace'.");
    expect(searchError.message).not.toContain(cause.message);
    expect(searchError.normalizedCwd).toBe("/workspace");
    expect(searchError.queryLength).toBe("authorization: Bearer secret-token".length);
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.message).not.toMatch(/Bearer|secret-token/);
    expect(searchError.cause).toBe(cause);
    expect(readError.message).toBe("Failed to read workspace file 'src/index.ts' in '/workspace'.");
    expect(readError.message).not.toContain(cause.message);
    expect(readError.cause).toBe(cause);

    const contentSearchError = new ProjectSearchContentsError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 100,
      failure: "search_index_search_failed",
      cause,
    });
    expect(contentSearchError.message).toBe("Failed to search workspace contents in '/workspace'.");
    expect(contentSearchError.message).not.toContain(cause.message);
    expect(contentSearchError).not.toHaveProperty("query");
    expect(contentSearchError.cause).toBe(cause);
  });

  it("decodes legacy message-only errors during rolling upgrades", () => {
    const decodeSearchError = Schema.decodeUnknownSync(ProjectSearchEntriesError);
    const decodeWriteError = Schema.decodeUnknownSync(ProjectWriteFileError);

    const searchError = decodeSearchError({
      _tag: "ProjectSearchEntriesError",
      message: "Legacy project search failure.",
      query: "legacy sensitive query",
    });
    const writeError = decodeWriteError({
      _tag: "ProjectWriteFileError",
      message: "Legacy project write failure.",
    });

    expect(searchError.message).toBe("Legacy project search failure.");
    expect(searchError.cwd).toBeUndefined();
    expect(searchError.queryLength).toBeUndefined();
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.failure).toBeUndefined();
    expect(writeError.message).toBe("Legacy project write failure.");
    expect(writeError.relativePath).toBeUndefined();
    expect(writeError.failure).toBeUndefined();
  });
});

describe("shared project payloads", () => {
  it("preserves omitted, false, and null values through RPC envelopes", () => {
    const create = decodeProjectCreatePayload({
      title: " Example ",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    const update = decodeProjectUpdatePayload({
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    const envelope = { commandId: "command", projectId: "project" };
    expect(decodeProjectMutation({ type: "project.create", ...envelope, ...create })).toEqual({
      type: "project.create",
      ...envelope,
      title: "Example",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    expect(decodeProjectMutation({ type: "project.update", ...envelope, ...update })).toEqual({
      type: "project.update",
      ...envelope,
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    expect(Object.hasOwn(create, "scripts")).toBe(false);
    expect(Object.hasOwn(update, "title")).toBe(false);
    expect(
      decodeProjectMutation({ type: "project.update", ...envelope, title: undefined }),
    ).toHaveProperty("title", undefined);
  });
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);

const decodeStoredIcon = Schema.decodeUnknownEffect(StoredProjectIcon);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("reads monograms stored in the pre-v2 fallback shape", () =>
  Effect.gen(function* () {
    const monogram = { kind: "monogram", text: "EC", color: "violet" } as const;
    const fallback = { kind: "lucide", name: "folder-code", color: "violet" } as const;
    for (const legacy of [
      { ...fallback, monogramText: "EC" },
      { ...fallback, monogram: "EC" },
    ]) {
      assert.deepEqual(yield* decodeStoredIcon(legacy), monogram);
      assert.deepEqual(yield* decodeReceivedIcon(legacy), monogram);
    }
  }),
);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);

describe("project readFileSlice contract", () => {
  const decodeSliceInput = Schema.decodeUnknownEffect(ProjectReadFileSliceInput);
  const decodeSliceResult = Schema.decodeUnknownEffect(ProjectReadFileSliceResult);
  const decodeSliceStatus = Schema.decodeUnknownEffect(ProjectReadFileSliceStatus);

  it("exports agreed slice bounds constants and registers the RPC method", () => {
    expect(PROJECT_READ_FILE_SLICE_MAX_LINES).toBe(500);
    expect(PROJECT_READ_FILE_SLICE_DEFAULT_MAX_LINES).toBe(200);
    expect(PROJECT_READ_FILE_SLICE_MAX_BYTES).toBe(64 * 1024);
    expect(PROJECT_READ_FILE_SLICE_MAX_SOURCE_BYTES).toBe(8 * 1024 * 1024);
    expect(PROJECT_READ_FILE_SLICE_PATH_MAX_LENGTH).toBe(1000);
    expect(PROJECT_READ_FILE_SLICE_SYMBOL_MAX_LENGTH).toBe(256);
    expect(WS_METHODS.projectsReadFileSlice).toBe("projects.readFileSlice");
    expect(WsRpcGroup.requests.has(WS_METHODS.projectsReadFileSlice)).toBe(true);
  });

  effectIt.effect("decodes valid line-range and symbol slice inputs", () =>
    Effect.gen(function* () {
      const rangeInput = yield* decodeSliceInput({
        cwd: " /workspace ",
        path: "src/app.ts",
        startLine: 10,
        endLine: 40,
        maxLines: 200,
        toolCallTimestampMs: 1_700_000_000_000,
      });
      assert.deepEqual(rangeInput, {
        cwd: "/workspace",
        path: "src/app.ts",
        startLine: 10,
        endLine: 40,
        maxLines: 200,
        toolCallTimestampMs: 1_700_000_000_000,
      });

      const symbolInput = yield* decodeSliceInput({
        cwd: "/workspace",
        path: " src/app.ts",
        symbol: " parseSlices ",
        contextLines: 5,
      });
      assert.deepEqual(symbolInput, {
        cwd: "/workspace",
        path: " src/app.ts",
        symbol: "parseSlices",
        contextLines: 5,
      });
    }),
  );

  effectIt.effect("rejects out-of-bounds slice inputs", () =>
    Effect.gen(function* () {
      const invalidInputs = [
        { cwd: "/workspace", path: "src/app.ts", maxLines: 501 },
        { cwd: "/workspace", path: "src/app.ts", maxLines: 0 },
        { cwd: "/workspace", path: "src/app.ts", startLine: 0 },
        { cwd: "/workspace", path: "src/app.ts", endLine: 0 },
        { cwd: "/workspace", path: "src/app.ts", contextLines: -1 },
        { cwd: "/workspace", path: "src/app.ts", contextLines: 51 },
        { cwd: "/workspace", path: "src/app.ts", toolCallTimestampMs: -1 },
        { cwd: "/workspace", path: "src/app.ts", toolCallTimestampMs: Number.POSITIVE_INFINITY },
        { cwd: "/workspace", path: "x".repeat(PROJECT_READ_FILE_SLICE_PATH_MAX_LENGTH + 1) },
        {
          cwd: "/workspace",
          path: "src/app.ts",
          symbol: "s".repeat(PROJECT_READ_FILE_SLICE_SYMBOL_MAX_LENGTH + 1),
        },
      ];
      for (const candidate of invalidInputs) {
        const exit = yield* Effect.exit(decodeSliceInput(candidate));
        assert.strictEqual(exit._tag, "Failure");
      }
    }),
  );

  effectIt.effect("decodes normal, missing/empty, and symbol-not-found slice results", () =>
    Effect.gen(function* () {
      for (const status of [
        "ok",
        "missing_root",
        "missing_file",
        "binary_file",
        "too_large",
        "symbol_not_found",
        "past_eof",
      ] as const) {
        assert.strictEqual(yield* decodeSliceStatus(status), status);
      }

      const okResult = yield* decodeSliceResult({
        status: "ok",
        exists: true,
        resolvedRelativePath: "src/app.ts",
        startLine: 10,
        endLine: 12,
        totalLines: 100,
        clampedToEof: false,
        pastEof: false,
        truncated: false,
        contents: "line10\nline11\nline12",
        byteLength: 20,
        mtimeMs: 1_700_000_000_000,
        modifiedSinceRead: false,
        resolvedSymbolName: "renderApp",
      });
      assert.strictEqual(okResult.status, "ok");
      assert.strictEqual(okResult.resolvedSymbolName, "renderApp");

      const missingResult = yield* decodeSliceResult({
        status: "missing_file",
        exists: false,
        resolvedRelativePath: "src/deleted.ts",
        startLine: 1,
        endLine: 0,
        totalLines: 0,
        clampedToEof: false,
        pastEof: false,
        truncated: false,
        contents: "",
        byteLength: 0,
        mtimeMs: null,
        modifiedSinceRead: false,
      });
      assert.strictEqual(missingResult.exists, false);
      assert.strictEqual(missingResult.endLine, 0);
      assert.isNull(missingResult.mtimeMs);

      const symbolMissing = yield* decodeSliceResult({
        status: "symbol_not_found",
        exists: true,
        resolvedRelativePath: "src/app.ts",
        startLine: 1,
        endLine: 0,
        totalLines: 45,
        clampedToEof: false,
        pastEof: false,
        truncated: false,
        contents: "",
        byteLength: 0,
        mtimeMs: 1_700_000_000_123,
        modifiedSinceRead: true,
        symbolNotFound: true,
      });
      assert.strictEqual(symbolMissing.symbolNotFound, true);
    }),
  );
});
