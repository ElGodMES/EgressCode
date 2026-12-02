import * as Digest from "effect/crypto/Digest";
import { NodeId, PositiveInt, ThreadId, TrimmedNonEmptyString } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import type { SimMemoryInjectedRef } from "../persistence/SimMemoryRepository.ts";

const PendingDelegatedSimSelection = Schema.Struct({
  taskId: NodeId,
  childThreadId: ThreadId,
  records: Schema.Array(Schema.Struct({ recordId: TrimmedNonEmptyString, revision: PositiveInt })),
});
type PendingDelegatedSimSelection = typeof PendingDelegatedSimSelection.Type;

const selectionJson = Schema.fromJsonString(PendingDelegatedSimSelection);
const decode = Schema.decodeUnknownEffect(selectionJson);
const isSelection = Schema.is(PendingDelegatedSimSelection);
const encode = Schema.encodeEffect(selectionJson);
const fallbackSelections = new Map<NodeId, PendingDelegatedSimSelection>();

const locate = Effect.fn("DelegatedSimSelectionStore.locate")(function* (taskId: NodeId) {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (
    Option.isNone(config) ||
    typeof config.value.stateDir !== "string" ||
    config.value.stateDir.length === 0 ||
    Option.isNone(fileSystem) ||
    Option.isNone(path)
  )
    return undefined;
  const directory = path.value.join(config.value.stateDir, "delegated-sim-selections");
  const hash = yield* Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(taskId)),
  ).pipe(Effect.provide(Digest.layerWebCrypto));
  return {
    fs: fileSystem.value,
    path: path.value,
    directory,
    file: path.value.join(directory, hash + ".json"),
  };
});

export const removeDelegatedSimSelection = Effect.fn("DelegatedSimSelectionStore.remove")(
  function* (taskId: NodeId) {
    fallbackSelections.delete(taskId);
    const location = yield* locate(taskId);
    if (location !== undefined) yield* location.fs.remove(location.file, { force: true });
  },
  (effect, taskId) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to remove delegated SIM memory selection", { taskId, cause }),
      ),
    ),
);

export const persistDelegatedSimSelection = Effect.fn("DelegatedSimSelectionStore.persist")(
  function* (entry: PendingDelegatedSimSelection) {
    if (entry.records.length === 0) return yield* removeDelegatedSimSelection(entry.taskId);
    const location = yield* locate(entry.taskId);
    if (location === undefined) {
      fallbackSelections.set(entry.taskId, entry);
      return;
    }
    const { fs, directory, file } = location;
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = location.path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped({
          directory,
          prefix: ".selection-",
        });
        const temporary = path.join(temporaryDirectory, "selection.json");
        yield* fs.writeFileString(temporary, yield* encode(entry));
        yield* fs.rename(temporary, file);
      }),
    );
    fallbackSelections.delete(entry.taskId);
  },
  (effect, entry) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to persist delegated SIM memory selection", {
          taskId: entry.taskId,
          cause,
        }),
      ),
    ),
);

export const readDelegatedSimSelection = Effect.fn("DelegatedSimSelectionStore.read")(
  function* (taskId: NodeId, childThreadId: ThreadId) {
    const location = yield* locate(taskId);
    const selection =
      location === undefined
        ? fallbackSelections.get(taskId)
        : yield* location.fs.readFileString(location.file).pipe(Effect.flatMap(decode));
    const records: ReadonlyArray<SimMemoryInjectedRef> =
      isSelection(selection) &&
      selection.taskId === taskId &&
      selection.childThreadId === childThreadId
        ? selection.records
        : [];
    return records;
  },
  Effect.orElseSucceed(() => []),
);
