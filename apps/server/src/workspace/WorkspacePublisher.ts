// @effect-diagnostics nodeBuiltinImport:off - ECP3 retains a native directory handle over private child-process pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const executable = "ec-workspace-publisher.exe";

export function workspacePublisherPath(
  moduleDirectory: string,
  standaloneExecutable: string | undefined,
  resourcesDirectory: string | undefined,
) {
  if (standaloneExecutable) {
    return NodePath.join(NodePath.dirname(standaloneExecutable), "workspace-publisher", executable);
  }
  const directory = /^(.*)\/apps\/server\/(?:src\/workspace|dist(?:\/.*)?)$/.exec(
    moduleDirectory.replaceAll("\\", "/"),
  )?.[1];
  if (!directory || NodePath.basename(directory) === "server.asar") {
    const resources = resourcesDirectory ?? (directory && NodePath.dirname(directory));
    return resources && NodePath.isAbsolute(resources)
      ? NodePath.join(resources, "workspace-publisher", executable)
      : undefined;
  }
  if (!NodePath.isAbsolute(directory)) return undefined;
  const target = NodePath.join(directory, "native", "workspace-publisher", "target");
  const debug = NodePath.join(target, "debug", executable);
  const release = NodePath.join(target, "release", executable);
  return !NodeFS.existsSync(debug) && NodeFS.existsSync(release) ? release : debug;
}

export const WorkspacePublisherBinary = Context.Reference<string | undefined>(
  "ec/WorkspacePublisherBinary",
  {
    defaultValue: () => undefined,
  },
);

/** `denied` is an authorization refusal, `io` a server or helper fault, `invalid` a request it cannot serve. */
const WorkspacePublisherFailureReason = Schema.Literals(["denied", "io", "invalid"]);
type WorkspacePublisherFailureReason = typeof WorkspacePublisherFailureReason.Type;

export class WorkspacePublisherError extends Schema.TaggedError<WorkspacePublisherError>()(
  "WorkspacePublisherError",
  { detail: Schema.String, reason: WorkspacePublisherFailureReason },
) {
  override get message() {
    return this.detail;
  }
}

const unknown = "Publication outcome is unknown. Inspect the target before any further edit.";
const statusFailures: Readonly<
  Record<number, { detail: string; reason: WorkspacePublisherFailureReason }>
> = {
  3: { detail: "Unsupported path or text for missing-file creation.", reason: "invalid" },
  4: {
    detail:
      "Missing-file creation requires canonical plain directories on fixed local NTFS and supported path components.",
    reason: "invalid",
  },
  5: {
    detail: "Publication denied by workspace directory protections or filesystem permissions.",
    reason: "denied",
  },
  7: { detail: "Workspace publisher reported an I/O failure.", reason: "io" },
  8: {
    detail: "Target file already exists and is empty; empty 'old' creates missing files only.",
    reason: "invalid",
  },
  9: {
    detail:
      "Target file already exists and is non-empty; provide a non-empty 'old' block to edit existing content.",
    reason: "invalid",
  },
  10: {
    detail:
      "Target already exists or another writer won publication. Inspect the target before editing.",
    reason: "invalid",
  },
};

const failure = (detail: string, reason: WorkspacePublisherFailureReason) =>
  new WorkspacePublisherError({ detail, reason });

/** An unlisted status is a helper fault: the request may or may not have taken effect. */
const workspacePublisherStatusFailure = (status: number, fallback: string) =>
  new WorkspacePublisherError(statusFailures[status] ?? { detail: fallback, reason: "io" });

export const openWorkspaceAuthority = (root: string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFS.promises.open(root, "r"),
      catch: () => failure("Cannot open the selected workspace directory.", "io"),
    }),
    (handle) => Effect.promise(() => handle.close()),
  );

const spawnPublisher = (binary: string, authority: NodeFS.promises.FileHandle) =>
  NodeChildProcess.spawn(binary, [], { windowsHide: true, stdio: ["pipe", "pipe", authority.fd] });

export const openWorkspacePublisher = Effect.fn("WorkspacePublisher.open")(function* (
  configuredRoot: string,
  authority: NodeFS.promises.FileHandle,
  registeredWorktree: boolean,
  binaryOverride?: string,
  launch: typeof spawnPublisher = spawnPublisher,
) {
  if ((yield* HostProcess.Platform) !== "win32") {
    return yield* failure(
      "Missing-file creation requires a Windows server on fixed local NTFS.",
      "invalid",
    );
  }
  const binary =
    binaryOverride ??
    workspacePublisherPath(
      import.meta.dirname,
      NodeSea.isSea() ? process.execPath : undefined,
      (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    );
  if (!binary) {
    return yield* failure("Workspace publisher unavailable in this installation.", "io");
  }
  const spelling = configuredRoot.replaceAll("/", "\\");
  const root = Buffer.from(spelling);
  if (root.toString("utf8") !== spelling || spelling.length > 32_767) {
    return yield* failure("Unsupported configured workspace root spelling.", "invalid");
  }
  const connection = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const child = launch(binary, authority);
        // A numeric stderr descriptor widens Node's overload, but stdin and stdout are always pipes.
        const stdin = child.stdin!;
        const stdout = child.stdout!;
        child.on("error", (error) => stdout.destroy(error));
        stdin.on("error", (error) => stdout.destroy(error));
        stdout.on("error", () => {}); // The frame reader observes stream errors.
        const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
        return { child, stdin, stdout, closed };
      },
      catch: () => failure("Workspace publisher unavailable at " + binary, "io"),
    }),
    ({ child, stdin, closed }) =>
      Effect.gen(function* () {
        stdin.end();
        yield* Effect.promise(() => closed).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () =>
              Effect.promise(() => {
                child.kill();
                return closed;
              }),
          }),
        );
      }),
  );
  const output = connection.stdout[Symbol.asyncIterator]();
  const exchange = (frame: Buffer, publishing: boolean) =>
    Effect.tryPromise({
      try: async () => {
        connection.stdin.write(frame);
        const result = await output.next();
        if (result.done || result.value.length !== 1) throw new Error("Invalid ECP3 response");
        return (result.value as Buffer).readUInt8();
      },
      catch: () =>
        failure(publishing ? unknown : "Workspace publisher unavailable at " + binary, "io"),
    }).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.fail(
            failure(
              publishing ? unknown : "Workspace publisher did not acknowledge the configured root.",
              "io",
            ),
          ),
      }),
    );
  const hello = Buffer.alloc(9 + root.length);
  hello.write("ECP3");
  hello[4] = registeredWorktree ? 1 : 0;
  hello.writeUInt32LE(root.length, 5);
  root.copy(hello, 9);
  const ready = yield* exchange(hello, false);
  if (ready === 5) {
    return yield* new WorkspacePublisherError({
      detail: "Selected workspace directory identity or access changed.",
      reason: "denied",
    });
  }
  if (ready !== 0) {
    return yield* workspacePublisherStatusFailure(
      ready,
      "Configured workspace root could not be opened.",
    );
  }
  let used = false;
  const publishMissing = Effect.fn("WorkspacePublisher.publishMissing")(function* (
    components: readonly string[],
    contents: Uint8Array,
  ) {
    if (used) return yield* failure("Workspace publisher lease has already been used.", "io");
    used = true;
    const path = Buffer.from(components.join("\\"));
    const header = Buffer.alloc(9);
    header[0] = 1;
    header.writeUInt32LE(path.length, 1);
    header.writeUInt32LE(contents.length, 5);
    const status = yield* exchange(Buffer.concat([header, path, contents]), true);
    if (status === 1) return;
    return yield* status === 6
      ? failure("Parent directory must already exist.", "invalid")
      : workspacePublisherStatusFailure(status, unknown);
  }, Effect.uninterruptible);
  return { publishMissing };
});
