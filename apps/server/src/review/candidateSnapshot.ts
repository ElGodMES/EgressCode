import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ReviewVerificationError } from "@egresscode/contracts";
import * as HostProcess from "@egresscode/shared/HostProcess";
import { SpawnExecutableResolution } from "@egresscode/shared/shell";

type FileMode = "100644" | "100755";
type ObjectKind = "commit" | "tree" | "blob";
type ObjectFormat = "sha1" | "sha256";

type GitDirectoryIdentity = {
  readonly path: string;
  readonly directoryId: string;
};

export interface SnapshotBinding {
  readonly root: string;
  readonly sourceDirectoryId: string;
  readonly baseCommit: string;
  readonly policyHash: string;
  readonly authority: "select-and-replay" | "replay";
}

// The trusted source registrar persists canonical paths, directory IDs and an approved tip OID
// in protected state for this team, source and checklist policy. Never derive the pin from a
// selection request or the live checkout. Ancestry is an untrusted hint verified against the pin.
export interface SnapshotSelectionBinding extends SnapshotBinding {
  readonly authority: "select-and-replay";
  readonly gitDirectory: GitDirectoryIdentity;
  readonly commonDirectory: GitDirectoryIdentity;
  readonly candidateProvenance: {
    readonly authorizedTip: string;
    // Inclusive path from the pinned tip to the selected commit, following direct Git parents.
    readonly ancestry: readonly string[];
  };
}

interface ProfileInput {
  readonly guestPath: string;
  readonly mode: FileMode;
  readonly digest: string;
}

export interface CandidateSnapshotProfileManifest {
  readonly guestRoot: string;
  readonly imageDigest: string;
  readonly verifierDigest: string;
  readonly toolchainDigest: string;
  readonly environmentDigest: string;
  readonly externalInputs: readonly ProfileInput[];
}

// The backend authorizes this profile for the binding before snapshot capture or replay.
export interface CandidateSnapshotProfile {
  readonly manifest: CandidateSnapshotProfileManifest;
  readonly readExternalBlob: (digest: string) => Stream.Stream<Uint8Array, ReviewVerificationError>;
}

export interface SnapshotFile extends ProfileInput {
  readonly path: string;
  readonly oid: string;
  readonly size: number;
}

interface SnapshotObject {
  readonly oid: string;
  readonly kind: ObjectKind;
  readonly digest: string;
}

export interface SealedSnapshot {
  readonly inputId: string;
  readonly profileDigest: string;
  readonly baseCommit: string;
  readonly baseTree: string;
  readonly candidateCommit: string;
  readonly candidateTree: string;
  readonly guestRoot: string;
  readonly baseFiles: readonly SnapshotFile[];
  readonly candidateFiles: readonly SnapshotFile[];
  readonly externalFiles: readonly (ProfileInput & { readonly size: number })[];
  readonly changedPaths: readonly string[];
  readonly objects: readonly SnapshotObject[];
}

// Provide a host-owned, team-scoped store. put durably creates if absent and must not
// replace existing bytes. Both readers must stream bounded chunks without preloading a blob.
export class CandidateSnapshotStore extends Context.Service<
  CandidateSnapshotStore,
  {
    readonly put: (
      digest: string,
      bytes: Uint8Array,
    ) => Effect.Effect<void, ReviewVerificationError>;
    readonly get: (digest: string) => Stream.Stream<Uint8Array, ReviewVerificationError>;
  }
>()("ec/review/candidateSnapshot/CandidateSnapshotStore") {}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SHA256 = /^[0-9a-f]{64}$/;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROFILE_VERSION = "ec-candidate-profile/v1";
const SNAPSHOT_VERSION = "ec-candidate-snapshot/v1";
const MAX_GIT_OUTPUT = 128 * 1024 * 1024;
const BATCH_SIZE = 32;
const MAX_PROVENANCE_COMMITS = 256;
const MAX_PROVENANCE_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_POINTER = 4096;
const snapshotLimits = {
  entries: 100_000,
  pathBytes: 32 * 1024 * 1024,
  manifestBytes: 32 * 1024 * 1024,
  processedBytes: 512 * 1024 * 1024,
};
type BudgetKind = keyof typeof snapshotLimits;
type SnapshotLimits = Readonly<Partial<typeof snapshotLimits>>;
const budgetDetails: Record<BudgetKind, string> = {
  entries: "Candidate snapshot exceeds the expanded entry limit.",
  pathBytes: "Candidate snapshot exceeds the cumulative path byte limit.",
  manifestBytes: "Candidate snapshot exceeds the manifest byte limit.",
  processedBytes: "Candidate snapshot exceeds the cumulative processed byte limit.",
};

function makeBudget(overrides?: SnapshotLimits) {
  const remaining = { ...snapshotLimits };
  for (const key of Object.keys(remaining) as BudgetKind[]) {
    const override = overrides?.[key];
    if (override !== undefined) {
      requireInput(
        Number.isSafeInteger(override) && override > 0,
        "Invalid candidate snapshot limit.",
      );
      remaining[key] = Math.min(remaining[key], override);
    }
  }
  return {
    remaining: (kind: BudgetKind) => remaining[kind],
    spend(kind: BudgetKind, size: number) {
      requireInput(size <= remaining[kind], budgetDetails[kind]);
      remaining[kind] -= size;
    },
  };
}

type SnapshotBudget = ReturnType<typeof makeBudget>;

const isVerificationError = Schema.is(ReviewVerificationError);

const failure = (detail: string, cause?: unknown) =>
  new ReviewVerificationError({
    operation: "candidateSnapshot",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

function requireInput(condition: unknown, detail: string): asserts condition {
  if (!condition) throw failure(detail);
}

const validate = Effect.fn("CandidateSnapshot.validate")(function* <A>(evaluate: () => A) {
  return yield* Effect.try({
    try: evaluate,
    catch: (cause) =>
      isVerificationError(cause) ? cause : failure("Malformed candidate input.", cause),
  });
});

function validateSegment(segment: string) {
  const dosStem = segment.split(".")[0]!.trimEnd();
  requireInput(
    segment.length > 0 &&
      segment.length <= 255 &&
      !/[. ]$/.test(segment) &&
      !/[<>:"/\\|?*]/.test(segment) &&
      !Array.from(segment).some((character) => character.charCodeAt(0) < 32) &&
      segment.toLowerCase() !== ".git" &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i.test(dosStem) &&
      !/~[0-9]/.test(segment) &&
      segment === segment.normalize("NFC") &&
      decoder.decode(encoder.encode(segment)) === segment,
    "Unsupported filename in candidate input.",
  );
}

function guestSegments(guestPath: string) {
  requireInput(
    /^[A-Z]:\\/.test(guestPath) && guestPath.length < 32_000,
    "Expected an absolute Windows guest path of supported length.",
  );
  const parts = guestPath.split("\\");
  parts.slice(1).forEach(validateSegment);
  return parts;
}

type GuestPaths = Map<string, { path: string; file: boolean }>;

function registerGuestPath(paths: GuestPaths, guestPath: string, file: boolean) {
  const key = guestPath.toLowerCase().toUpperCase();
  const existing = paths.get(key);
  requireInput(
    existing === undefined || (!existing.file && !file && existing.path === guestPath),
    "Candidate inputs collide or shadow one another at " + guestPath,
  );
  if (existing === undefined) paths.set(key, { path: guestPath, file });
}

function addGuestPath(
  paths: GuestPaths,
  guestPath: string,
  isFile: boolean,
  budget: SnapshotBudget,
) {
  const parts = guestSegments(guestPath);
  let prefix = parts[0]!;
  let size = Buffer.byteLength(prefix);
  for (let i = 1; i < parts.length; i++) {
    size += 1 + Buffer.byteLength(parts[i]!);
    budget.spend("pathBytes", size);
    prefix += "\\" + parts[i];
    registerGuestPath(paths, prefix, isFile && i === parts.length - 1);
  }
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function encodeFrames(fields: () => Iterable<string>, budget: SnapshotBudget) {
  let total = 0;
  for (const field of fields()) {
    total += 4 + Buffer.byteLength(field);
    requireInput(total <= budget.remaining("manifestBytes"), budgetDetails.manifestBytes);
  }
  budget.spend("processedBytes", total);
  const bytes = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const field of fields()) {
    const size = Buffer.byteLength(field);
    bytes.writeUInt32BE(size, offset);
    bytes.write(field, offset + 4, size, "utf8");
    offset += 4 + size;
  }
  return bytes;
}

function* decodeFrames(bytes: Buffer) {
  for (let offset = 0; offset < bytes.length;) {
    requireInput(bytes.length - offset >= 4, "Incomplete snapshot frame.");
    const size = bytes.readUInt32BE(offset);
    offset += 4;
    requireInput(size <= bytes.length - offset, "Incomplete snapshot frame.");
    yield decoder.decode(bytes.subarray(offset, offset + size));
    offset += size;
  }
}

const sha256 = Effect.fn("CandidateSnapshot.sha256")(function* (bytes: Uint8Array) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, bytes);
});

function normalizeProfile(manifest: CandidateSnapshotProfileManifest, budget: SnapshotBudget) {
  const paths: GuestPaths = new Map();
  addGuestPath(paths, manifest.guestRoot, false, budget);
  budget.spend("entries", manifest.externalInputs.length);
  const digests = [
    manifest.imageDigest,
    manifest.verifierDigest,
    manifest.toolchainDigest,
    manifest.environmentDigest,
  ];
  for (const digest of digests) {
    requireInput(SHA256.test(digest), "Invalid execution profile digest field.");
  }
  const externalInputs = manifest.externalInputs
    .map(({ guestPath, mode, digest }) => ({ guestPath, mode, digest }))
    .sort((a, b) => compareText(a.guestPath, b.guestPath));
  for (const input of externalInputs) {
    addGuestPath(paths, input.guestPath, true, budget);
    requireInput(
      input.mode === "100644" || input.mode === "100755",
      "Unsupported external input mode.",
    );
    requireInput(SHA256.test(input.digest), "Invalid external input digest.");
  }
  return {
    guestRoot: manifest.guestRoot,
    externalInputs,
    bytes: encodeFrames(function* () {
      yield* [PROFILE_VERSION, manifest.guestRoot, ...digests];
      for (const { guestPath, mode, digest } of externalInputs) yield* [guestPath, mode, digest];
    }, budget),
  };
}

export const digestCandidateProfile = Effect.fn("CandidateSnapshot.digestProfile")(function* (
  manifest: CandidateSnapshotProfileManifest,
) {
  const profile = yield* validate(() => normalizeProfile(manifest, makeBudget()));
  return yield* sha256(profile.bytes);
});

const readBounded = Effect.fn("CandidateSnapshot.readBounded")(function* <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  budget: SnapshotBudget,
  maxBytes: number,
  detail: string,
) {
  const output = yield* stream.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Uint8Array[], size: 0 }),
      (acc, chunk) => {
        if (chunk.byteLength > budget.remaining("processedBytes"))
          return Effect.fail(failure(budgetDetails.processedBytes));
        if (chunk.byteLength > maxBytes - acc.size) return Effect.fail(failure(detail));
        if (chunk.byteLength > 0) {
          budget.spend("processedBytes", chunk.byteLength);
          acc.size += chunk.byteLength;
          acc.chunks.push(chunk);
        }
        return Effect.succeed(acc);
      },
    ),
  );
  return Buffer.concat(output.chunks, output.size);
});

const readArtifact = Effect.fn("CandidateSnapshot.readArtifact")(function* (
  digest: string,
  budget: SnapshotBudget,
  maxBytes = MAX_GIT_OUTPUT,
  detail = "Candidate artifact exceeds the read byte limit.",
) {
  if (!SHA256.test(digest)) return yield* failure("Invalid candidate artifact digest.");
  const store = yield* CandidateSnapshotStore;
  const bytes = yield* readBounded(store.get(digest), budget, maxBytes, detail);
  if ((yield* sha256(bytes)) !== digest)
    return yield* failure("Candidate artifact digest mismatch.");
  return bytes;
});

export const readCandidateSnapshotArtifact = Effect.fn("CandidateSnapshot.readEvidence")(function* (
  digest: string,
) {
  return yield* readArtifact(digest, makeBudget());
});

const retain = Effect.fn("CandidateSnapshot.retain")(function* (
  digest: string,
  bytes: Uint8Array,
  budget: SnapshotBudget,
) {
  const store = yield* CandidateSnapshotStore;
  yield* validate(() => budget.spend("processedBytes", bytes.byteLength));
  yield* store.put(digest, bytes);
  yield* readArtifact(digest, budget);
});

const checkDirectory = Effect.fn("CandidateSnapshot.checkDirectory")(function* (
  actual: string,
  expected: GitDirectoryIdentity,
  label: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const canonical = yield* fs.realPath(actual);
  const info = yield* fs.lstat(canonical);
  if (
    canonical !== expected.path ||
    info.type !== "Directory" ||
    Option.isNone(info.ino) ||
    info.ino.value === 0n ||
    expected.directoryId !== info.dev + ":" + info.ino.value
  ) {
    return yield* failure("Candidate " + label + " directory identity changed.");
  }
});

const readMetadataPointer = Effect.fn("CandidateSnapshot.readMetadataPointer")(function* (
  filename: string,
  prefix: string,
  budget: SnapshotBudget,
) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* readBounded(
    fs.stream(filename, { bytesToRead: MAX_METADATA_POINTER + 1 }),
    budget,
    MAX_METADATA_POINTER,
    "Candidate Git metadata pointer is too large.",
  );
  return yield* validate(() => {
    const text = decoder.decode(bytes).replace(/[\r\n]+$/, "");
    const target = text.slice(prefix.length);
    requireInput(
      text.startsWith(prefix) && target.length > 0 && !/[\r\n\0]/.test(target),
      "Invalid candidate Git metadata pointer.",
    );
    return target;
  });
});

const checkSource = Effect.fn("CandidateSnapshot.checkSource")(
  function* (binding: SnapshotSelectionBinding, budget: SnapshotBudget) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (
      !binding.gitDirectory ||
      !binding.commonDirectory ||
      !path.isAbsolute(binding.gitDirectory.path) ||
      !path.isAbsolute(binding.commonDirectory.path)
    ) {
      return yield* failure("Missing authorized candidate Git directory identities.");
    }
    yield* checkDirectory(
      binding.root,
      { path: binding.root, directoryId: binding.sourceDirectoryId },
      "source",
    );
    const gitEntry = path.join(binding.root, ".git");
    const gitInfo = yield* fs.lstat(gitEntry);
    if (gitInfo.type !== "Directory" && gitInfo.type !== "File")
      return yield* failure("Unsupported candidate worktree Git directory marker.");
    const gitDir =
      gitInfo.type === "Directory"
        ? gitEntry
        : path.resolve(binding.root, yield* readMetadataPointer(gitEntry, "gitdir: ", budget));
    yield* checkDirectory(gitDir, binding.gitDirectory, "worktree Git");

    const commonEntry = path.join(binding.gitDirectory.path, "commondir");
    const commonInfo = yield* fs.lstat(commonEntry).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(cause),
      }),
    );
    if (commonInfo !== undefined && commonInfo.type !== "File")
      return yield* failure("Unsupported candidate common Git directory marker.");
    const commonDir =
      commonInfo === undefined
        ? binding.gitDirectory.path
        : path.resolve(
            binding.gitDirectory.path,
            yield* readMetadataPointer(commonEntry, "", budget),
          );
    yield* checkDirectory(commonDir, binding.commonDirectory, "common Git");
  },
  Effect.mapError((cause) =>
    isVerificationError(cause)
      ? cause
      : failure("Could not open candidate source or Git metadata directory.", cause),
  ),
);

const makeGitReader = Effect.fn("CandidateSnapshot.gitReader")(
  function* (binding: SnapshotSelectionBinding, budget: SnapshotBudget) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const resolve = yield* SpawnExecutableResolution;
    const exe = resolve("git", platform, environment);
    if (exe === undefined || !path.isAbsolute(exe) || !path.isAbsolute(binding.root)) {
      return yield* failure("Could not resolve an absolute Git executable or source directory.");
    }
    const nullDevice = platform === "win32" ? "NUL" : "/dev/null";
    const env = {
      ...Object.fromEntries(
        Object.entries(environment).filter(([key]) =>
          /^(?:PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key),
        ),
      ),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: nullDevice,
      GIT_GRAFT_FILE: nullDevice,
      GIT_COMMON_DIR: binding.commonDirectory?.path,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_ALLOW_PROTOCOL: "",
      LC_ALL: "C",
    };

    const git = Effect.fn("CandidateSnapshot.gitRead")(
      function* (
        args: readonly string[],
        input?: string,
        maxBytes = MAX_GIT_OUTPUT,
        detail = "Git object batch exceeds the capture limit.",
      ) {
        yield* checkSource(binding, budget);
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(
                exe,
                [
                  "--no-pager",
                  "--no-replace-objects",
                  "--no-lazy-fetch",
                  "--git-dir=" + binding.gitDirectory.path,
                  "--work-tree=" + binding.root,
                  "-c",
                  "core.fsmonitor=false",
                  "-c",
                  "core.commitGraph=false",
                  ...args,
                ],
                {
                  cwd: binding.root,
                  env,
                  extendEnv: false,
                  shell: false,
                  stderr: "ignore",
                  ...(input === undefined ? {} : { stdin: Stream.make(encoder.encode(input)) }),
                },
              ),
            );
            const [output, exitCode] = yield* Effect.all(
              [readBounded(handle.stdout, budget, maxBytes, detail), handle.exitCode],
              { concurrency: 2 },
            );
            return { bytes: output, exitCode };
          }),
        ).pipe(Effect.timeout("30 seconds"));
        yield* checkSource(binding, budget);
        return result;
      },
      Effect.mapError((cause) =>
        isVerificationError(cause)
          ? cause
          : failure("Could not read candidate Git objects.", cause),
      ),
    );

    const top = yield* git(["rev-parse", "--show-toplevel"]);
    const topPath = yield* validate(() => decoder.decode(top.bytes).replace(/\r?\n$/, ""));
    if (top.exitCode !== 0 || !topPath || (yield* fs.realPath(topPath)) !== binding.root) {
      return yield* failure("Candidate source directory is not the Git checkout root.");
    }
    const result = yield* git(["rev-parse", "--show-object-format"]);
    const format = result.bytes.toString("ascii").trim();
    if (result.exitCode !== 0 || (format !== "sha1" && format !== "sha256")) {
      return yield* failure("Unsupported candidate Git object format.");
    }
    return { git, format } as const;
  },
  Effect.mapError((cause) =>
    isVerificationError(cause)
      ? cause
      : failure("Could not establish candidate Git source.", cause),
  ),
);

function objectIdLength(format: ObjectFormat) {
  return format === "sha1" ? 40 : 64;
}

function parseBatch(bytes: Buffer, oids: readonly string[]) {
  let offset = 0;
  const objects = oids.map((oid) => {
    const newline = bytes.indexOf(10, offset);
    requireInput(
      newline !== -1 && newline - offset < 128,
      "Missing or malformed Git object header.",
    );
    const [id, kind, sizeText, extra] = bytes.toString("latin1", offset, newline).split(" ");
    requireInput(
      id === oid &&
        (kind === "blob" || kind === "tree" || kind === "commit") &&
        sizeText !== undefined &&
        /^[0-9]+$/.test(sizeText) &&
        extra === undefined,
      "Missing or unsupported Git object " + oid,
    );
    const end = newline + 1 + Number(sizeText);
    requireInput(end < bytes.length && bytes[end] === 10, "Incomplete Git object " + oid);
    const body = bytes.subarray(newline + 1, end);
    offset = end + 1;
    return { oid, kind, body };
  });
  requireInput(offset === bytes.length, "Unexpected Git object output.");
  return objects;
}

const verifyGitObject = Effect.fn("CandidateSnapshot.verifyGitObject")(function* (
  format: ObjectFormat,
  oid: string,
  kind: ObjectKind,
  body: Uint8Array,
) {
  const digest = yield* Digest.Digest;
  const actual = yield* digest.digestHex(
    format === "sha1" ? Digest.sha1 : Digest.sha256,
    Buffer.concat([encoder.encode(kind + " " + body.length + "\0"), body]),
  );
  if (actual !== oid) return yield* failure("Candidate Git object ID mismatch for " + oid);
});

function commitTree(body: Uint8Array, format: ObjectFormat) {
  const commit = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const newline = commit.indexOf(10);
  requireInput(newline === 5 + objectIdLength(format), "Candidate Git commit lacks a tree header.");
  const firstLine = commit.toString("latin1", 0, newline);
  const oid = firstLine.slice(5);
  requireInput(
    firstLine.startsWith("tree ") && OID.test(oid) && oid.length === objectIdLength(format),
    "Candidate Git commit has an invalid tree header.",
  );
  return oid;
}

function hasDirectParent(body: Buffer, format: ObjectFormat, parent: string) {
  commitTree(body, format);
  let found = false;
  for (let offset = 6 + objectIdLength(format); offset < body.length;) {
    if (body.toString("latin1", offset, offset + 7) !== "parent ") break;
    const newline = body.indexOf(10, offset + 7);
    requireInput(
      newline === offset + 7 + objectIdLength(format),
      "Candidate provenance has a malformed Git parent header.",
    );
    const oid = body.toString("latin1", offset + 7, newline);
    requireInput(OID.test(oid), "Candidate provenance has an invalid Git parent ID.");
    if (oid === parent) found = true;
    offset = newline + 1;
  }
  return found;
}

const verifyCandidateProvenance = Effect.fn("CandidateSnapshot.verifyProvenance")(function* (
  provenance: SnapshotSelectionBinding["candidateProvenance"],
  commit: string,
  format: ObjectFormat,
  git: Effect.Success<ReturnType<typeof makeGitReader>>["git"],
) {
  const ancestry = yield* validate(() => {
    requireInput(
      provenance !== undefined && Array.isArray(provenance.ancestry),
      "Missing host-authorized Git commit provenance.",
    );
    const { authorizedTip, ancestry } = provenance;
    requireInput(
      ancestry.length > 0 && ancestry.length <= MAX_PROVENANCE_COMMITS,
      "Candidate commit provenance exceeds the ancestry limit or is empty.",
    );
    const path = Array.from(ancestry);
    requireInput(
      path[0] === authorizedTip &&
        path.at(-1) === commit &&
        path.every(
          (oid) =>
            typeof oid === "string" && OID.test(oid) && oid.length === objectIdLength(format),
        ) &&
        new Set(path).size === path.length,
      "Candidate commit is not reachable through the supplied host-authorized provenance.",
    );
    return path;
  });
  let remaining = MAX_PROVENANCE_BYTES;
  for (let i = 0; i < ancestry.length - 1; i += BATCH_SIZE) {
    const batch = ancestry.slice(i, Math.min(i + BATCH_SIZE, ancestry.length - 1));
    const result = yield* git(
      ["cat-file", "--batch"],
      batch.join("\n") + "\n",
      remaining,
      "Candidate commit provenance exceeds the ancestry byte limit.",
    );
    if (result.exitCode !== 0) return yield* failure("Could not read candidate commit provenance.");
    remaining -= result.bytes.byteLength;
    const objects = yield* validate(() => parseBatch(result.bytes, batch));
    for (const [index, { oid, kind, body }] of objects.entries()) {
      if (kind !== "commit")
        return yield* failure("Expected a Git commit in candidate provenance.");
      yield* verifyGitObject(format, oid, kind, body);
      const isParent = yield* validate(() =>
        hasDirectParent(body, format, ancestry[i + index + 1]!),
      );
      if (!isParent)
        return yield* failure("Candidate commit is not reachable from the authorized tip.");
    }
  }
});

function* parseTree(
  body: Uint8Array,
  format: ObjectFormat,
  directoryBytes: number,
  guestRootBytes: number,
  budget: SnapshotBudget,
) {
  const tree = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const oidBytes = objectIdLength(format) / 2;
  const seen = new Set<string>();
  for (let offset = 0; offset < tree.length;) {
    const space = tree.indexOf(32, offset);
    const nul = tree.indexOf(0, offset);
    requireInput(
      space > offset && space - offset <= 6 && nul > space && nul + 1 + oidBytes <= tree.length,
      "Malformed Git tree entry.",
    );
    const mode = tree.toString("latin1", offset, space);
    requireInput(
      mode === "40000" || mode === "100644" || mode === "100755",
      "Unsupported Git file type or mode " + mode + " (symlinks and submodules are not supported).",
    );
    const pathBytes = directoryBytes + (directoryBytes === 0 ? 0 : 1) + nul - space - 1;
    budget.spend("entries", 1);
    budget.spend("pathBytes", 2 * pathBytes + guestRootBytes + 1);
    requireInput(nul - space - 1 <= 4 * 255, "Unsupported filename in candidate input.");
    const name = decoder.decode(tree.subarray(space + 1, nul));
    validateSegment(name);
    requireInput(!seen.has(name), "Duplicate path in Git tree.");
    seen.add(name);
    offset = nul + 1 + oidBytes;
    yield { name, mode, oid: tree.toString("hex", nul + 1, offset), pathBytes } as const;
  }
}

function rejectLfs(bytes: Uint8Array) {
  const beginning = Buffer.from(bytes.subarray(0, 96)).toString("latin1");
  requireInput(
    !/^version (?:https:\/\/(?:git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1|http:\/\/git-media\.io\/v\/2)(?:\r?\n|$)/.test(
      beginning,
    ),
    "Git LFS pointer is not a sealed input.",
  );
}

interface LoadedObject extends SnapshotObject {
  readonly body: Uint8Array;
}

type SnapshotServices = Digest.Digest | CandidateSnapshotStore;
type LoadObjects<R> = (
  oids: readonly string[],
) => Effect.Effect<readonly LoadedObject[], ReviewVerificationError, R>;

const walkTree = Effect.fn("CandidateSnapshot.walkTree")(function* <R>(
  tree: string,
  format: ObjectFormat,
  guestRoot: string,
  load: LoadObjects<R>,
  budget: SnapshotBudget,
) {
  const guestRootBytes = Buffer.byteLength(guestRoot);
  const files: SnapshotFile[] = [];
  const leaves: { path: string; oid: string; mode: FileMode; guestPath: string }[] = [];
  const paths: GuestPaths = new Map();
  yield* validate(() => addGuestPath(paths, guestRoot, false, budget));
  let pending = [{ path: "", pathBytes: 0, oid: tree }];
  while (pending.length > 0) {
    const directories = pending;
    pending = [];
    for (let i = 0; i < directories.length; i += BATCH_SIZE) {
      const batch = directories.slice(i, i + BATCH_SIZE);
      const objects = yield* load(batch.map(({ oid }) => oid));
      yield* validate(() => {
        for (const [index, directory] of batch.entries()) {
          const object = objects[index]!;
          requireInput(object.kind === "tree", "Expected a Git tree object.");
          requireInput(
            directory.path === "" || object.body.byteLength > 0,
            "Unsupported empty nested Git tree.",
          );
          for (const { name, oid, mode, pathBytes } of parseTree(
            object.body,
            format,
            directory.pathBytes,
            guestRootBytes,
            budget,
          )) {
            const path = directory.path === "" ? name : directory.path + "/" + name;
            const guestPath = guestRoot + "\\" + path.replaceAll("/", "\\");
            requireInput(guestPath.length < 32_000, "Unsupported candidate guest path length.");
            registerGuestPath(paths, guestPath, mode !== "40000");
            if (mode === "40000") pending.push({ path, pathBytes, oid });
            else leaves.push({ path, oid, mode, guestPath });
          }
        }
      });
    }
  }
  for (let i = 0; i < leaves.length; i += BATCH_SIZE) {
    const batch = leaves.slice(i, i + BATCH_SIZE);
    const objects = yield* load(batch.map(({ oid }) => oid));
    yield* validate(() => {
      for (const [index, leaf] of batch.entries()) {
        const object = objects[index]!;
        requireInput(object.kind === "blob", "Expected a Git blob object.");
        budget.spend("processedBytes", object.body.byteLength);
        rejectLfs(object.body);
        files.push({ ...leaf, digest: object.digest, size: object.body.byteLength });
      }
    });
  }
  return { files: files.sort((a, b) => compareText(a.path, b.path)), paths };
});

const collectSnapshot = Effect.fn("CandidateSnapshot.collect")(function* <R>(
  binding: SnapshotBinding,
  commit: string,
  profile: ReturnType<typeof normalizeProfile>,
  profileDigest: string,
  format: ObjectFormat,
  readObjects: LoadObjects<R>,
  readExternal: (
    digest: string,
  ) => Effect.Effect<Uint8Array, ReviewVerificationError, SnapshotServices>,
  budget: SnapshotBudget,
) {
  const objects = new Map<string, SnapshotObject>();
  const load = Effect.fn("CandidateSnapshot.collectObjects")(function* (oids: readonly string[]) {
    const result = yield* readObjects(oids);
    for (const { oid, kind, digest } of result) objects.set(oid, { oid, kind, digest });
    return result;
  });
  const roots = yield* load([binding.baseCommit, commit]);
  const [baseTree, candidateTree] = yield* validate(() => {
    requireInput(
      roots.length === 2 && roots.every(({ kind }) => kind === "commit"),
      "Expected full base and candidate Git commit objects.",
    );
    return [commitTree(roots[0]!.body, format), commitTree(roots[1]!.body, format)] as const;
  });
  const base = yield* walkTree(baseTree, format, profile.guestRoot, load, budget);
  const candidate = yield* walkTree(candidateTree, format, profile.guestRoot, load, budget);
  const externalFiles = yield* Effect.forEach(profile.externalInputs, (entry) =>
    Effect.gen(function* () {
      yield* validate(() => {
        addGuestPath(base.paths, entry.guestPath, true, budget);
        addGuestPath(candidate.paths, entry.guestPath, true, budget);
      });
      const data = yield* readExternal(entry.digest);
      return { ...entry, size: data.byteLength };
    }),
  );

  const before = new Map(base.files.map((file) => [file.path, file]));
  const after = new Map(candidate.files.map((file) => [file.path, file]));
  const changedPaths = Array.from(new Set([...before.keys(), ...after.keys()]))
    .filter(
      (path) =>
        before.get(path)?.oid !== after.get(path)?.oid ||
        before.get(path)?.mode !== after.get(path)?.mode,
    )
    .sort(compareText);

  const retained = Array.from(objects.values()).sort((a, b) => compareText(a.oid, b.oid));
  const fileFields = ({ path, guestPath, oid, mode, digest, size }: SnapshotFile) => [
    path,
    guestPath,
    oid,
    mode,
    digest,
    String(size),
  ];
  const manifest = yield* validate(() =>
    encodeFrames(function* () {
      yield* [
        SNAPSHOT_VERSION,
        binding.policyHash,
        binding.baseCommit,
        commit,
        format,
        profileDigest,
        profile.guestRoot,
        baseTree,
        candidateTree,
        String(retained.length),
      ];
      for (const { oid, kind, digest } of retained) yield* [oid, kind, digest];
      yield String(base.files.length);
      for (const file of base.files) yield* fileFields(file);
      yield String(candidate.files.length);
      for (const file of candidate.files) yield* fileFields(file);
      yield String(externalFiles.length);
      for (const { guestPath, mode, digest, size } of externalFiles)
        yield* [guestPath, mode, digest, String(size)];
    }, budget),
  );
  const snapshot: SealedSnapshot = {
    inputId: yield* sha256(manifest),
    profileDigest,
    baseCommit: binding.baseCommit,
    baseTree,
    candidateCommit: commit,
    candidateTree,
    guestRoot: profile.guestRoot,
    baseFiles: base.files,
    candidateFiles: candidate.files,
    externalFiles,
    changedPaths,
    objects: retained,
  };
  return { snapshot, manifest };
});

export const prepareCandidateSnapshot = Effect.fn("CandidateSnapshot.prepare")(function* (
  binding: SnapshotSelectionBinding,
  selector: { readonly commit: string; readonly profileDigest: string },
  approved: CandidateSnapshotProfile,
  limits?: SnapshotLimits,
) {
  if (binding.authority !== "select-and-replay")
    return yield* failure("Candidate selection is not authorized.");
  if (
    !OID.test(binding.baseCommit) ||
    !OID.test(selector.commit) ||
    !SHA256.test(binding.policyHash)
  ) {
    return yield* failure("Expected full Git commit IDs and a bound candidate policy.");
  }
  const budget = yield* validate(() => makeBudget(limits));
  const profile = yield* validate(() => normalizeProfile(approved.manifest, budget));
  const profileDigest = yield* sha256(profile.bytes);
  if (profileDigest !== selector.profileDigest)
    return yield* failure("Approved profile digest mismatch.");
  const { git, format } = yield* makeGitReader(binding, budget);
  if ([binding.baseCommit, selector.commit].some((oid) => oid.length !== objectIdLength(format))) {
    return yield* failure("Commit ID does not match the repository object format.");
  }
  yield* verifyCandidateProvenance(binding.candidateProvenance, selector.commit, format, git);

  const known = new Map<string, SnapshotObject>();
  const load = Effect.fn("CandidateSnapshot.captureObjects")(function* (oids: readonly string[]) {
    const fresh = Array.from(new Set(oids.filter((oid) => !known.has(oid))));
    const loaded = new Map<string, LoadedObject>();
    if (fresh.length > 0) {
      const result = yield* git(["cat-file", "--batch"], fresh.join("\n") + "\n");
      if (result.exitCode !== 0) return yield* failure("Git object capture failed.");
      const raw = yield* validate(() => parseBatch(result.bytes, fresh));
      for (const object of raw) {
        yield* verifyGitObject(format, object.oid, object.kind, object.body);
        const digest = yield* sha256(object.body);
        yield* retain(digest, object.body, budget);
        known.set(object.oid, { oid: object.oid, kind: object.kind, digest });
        loaded.set(object.oid, { ...object, digest });
      }
    }
    return yield* Effect.forEach(oids, (oid) =>
      Effect.gen(function* () {
        const existing = loaded.get(oid);
        if (existing !== undefined) return existing;
        const object = known.get(oid)!;
        const retained = { ...object, body: yield* readArtifact(object.digest, budget) };
        loaded.set(oid, retained);
        return retained;
      }),
    );
  });
  const readExternal = Effect.fn("CandidateSnapshot.captureExternal")(function* (digest: string) {
    const content = yield* readBounded(
      approved.readExternalBlob(digest),
      budget,
      MAX_GIT_OUTPUT,
      "Candidate external input exceeds the read byte limit.",
    );
    if ((yield* sha256(content)) !== digest)
      return yield* failure("External input digest mismatch.");
    yield* validate(() => rejectLfs(content));
    yield* retain(digest, content, budget);
    return content;
  });
  const { snapshot, manifest } = yield* collectSnapshot(
    binding,
    selector.commit,
    profile,
    profileDigest,
    format,
    load,
    readExternal,
    budget,
  );
  yield* checkSource(binding, budget);
  yield* retain(profileDigest, profile.bytes, budget);
  yield* retain(snapshot.inputId, manifest, budget);
  yield* checkSource(binding, budget);
  return snapshot;
});

// Replay receives its input ID from an authenticated receipt written after successful selection.
export const restoreCandidateSnapshot = Effect.fn("CandidateSnapshot.restore")(function* (
  binding: SnapshotBinding,
  inputId: string,
  approved: CandidateSnapshotProfile,
  limits?: SnapshotLimits,
) {
  const budget = yield* validate(() => makeBudget(limits));
  const manifest = yield* readArtifact(
    inputId,
    budget,
    budget.remaining("manifestBytes"),
    budgetDetails.manifestBytes,
  );
  const profile = yield* validate(() => normalizeProfile(approved.manifest, budget));
  const profileDigest = yield* sha256(profile.bytes);
  const { descriptors, commit, format } = yield* validate(() => {
    const fields = decodeFrames(manifest);
    const [version, policy, base, commit, format, storedProfile, , , , objectCount] = Array.from(
      { length: 10 },
      () => fields.next().value,
    );
    requireInput(
      version === SNAPSHOT_VERSION &&
        policy === binding.policyHash &&
        base === binding.baseCommit &&
        (format === "sha1" || format === "sha256") &&
        storedProfile === profileDigest &&
        commit !== undefined &&
        OID.test(commit) &&
        commit.length === objectIdLength(format) &&
        OID.test(base) &&
        base.length === objectIdLength(format),
      "Stored snapshot does not match the bound candidate policy, base or profile digest.",
    );
    const count = Number(objectCount);
    requireInput(
      Number.isSafeInteger(count) && count >= 0 && count <= manifest.byteLength / 12,
      "Invalid retained Git object count.",
    );
    requireInput(count <= budget.remaining("entries") + 4, budgetDetails.entries);
    const descriptors = new Map<string, SnapshotObject>();
    for (let i = 0; i < count; i++) {
      const [oid, kind, digest] = Array.from({ length: 3 }, () => fields.next().value);
      requireInput(
        oid !== undefined &&
          OID.test(oid) &&
          oid.length === objectIdLength(format) &&
          (kind === "commit" || kind === "tree" || kind === "blob") &&
          digest !== undefined &&
          SHA256.test(digest) &&
          !descriptors.has(oid),
        "Invalid retained Git object descriptor.",
      );
      descriptors.set(oid, { oid, kind, digest });
    }
    return { descriptors, commit, format } as const;
  });
  yield* readArtifact(profileDigest, budget, profile.bytes.byteLength);
  const load = Effect.fn("CandidateSnapshot.restoreObjects")(function* (oids: readonly string[]) {
    const loaded = new Map<string, LoadedObject>();
    for (const oid of new Set(oids)) {
      const object = descriptors.get(oid);
      if (object === undefined) return yield* failure("Missing retained Git object " + oid);
      const body = yield* readArtifact(object.digest, budget);
      yield* verifyGitObject(format, oid, object.kind, body);
      loaded.set(oid, { ...object, body });
    }
    return oids.map((oid) => loaded.get(oid)!);
  });
  const { snapshot } = yield* collectSnapshot(
    binding,
    commit,
    profile,
    profileDigest,
    format,
    load,
    (digest) => readArtifact(digest, budget),
    budget,
  );
  if (snapshot.inputId !== inputId)
    return yield* failure("Stored candidate manifest differs from retained inputs.");
  return snapshot;
});
