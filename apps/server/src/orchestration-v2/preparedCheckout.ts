import type { OrchestrationV2Run, OrchestrationV2ThreadProjection } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as VcsProcess from "../vcs/VcsProcess.ts";

export const CHECKOUT_MISMATCH =
  "Recorded checkout no longer matches the prepared run. Restore the checkout and retry.";

export const hasPreparedCheckoutBinding = (run: OrchestrationV2Run) =>
  run.worktreeBindingProjectId !== undefined || run.preparedWorktreeRoot !== undefined;

export const makePreparedCheckoutVerifier = Effect.gen(function* () {
  const vcs = yield* VcsProcess.VcsProcess;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  return Effect.fn("Orchestrator.preparedCheckoutMatches")(
    function* (
      run: OrchestrationV2Run,
      thread: OrchestrationV2ThreadProjection["thread"],
      leasedCanonicalPath?: string,
    ) {
      const root = run.preparedWorktreeRoot;
      const branch = run.preparedWorktreeBranch;
      const repository = run.preparedWorktreeRepository;
      if (
        root === undefined ||
        root !== thread.worktreePath ||
        branch === undefined ||
        branch !== thread.branch ||
        repository === undefined ||
        run.worktreeBindingProjectId !== thread.projectId
      )
        return false;
      const git = (cwd: string, args: string[]) =>
        vcs.run({
          operation: "Orchestrator.verifyPreparedCheckout",
          command: "git",
          cwd,
          args,
          outputMode: "error",
        });
      const listed = yield* git(repository, ["worktree", "list", "--porcelain", "-z"]);
      const registered = listed.stdout
        .split("\0\0")
        .slice(1)
        .flatMap((record) => {
          const [directory, ...fields] = record.split("\0");
          const candidate = directory?.startsWith("worktree ")
            ? directory.slice("worktree ".length)
            : undefined;
          return candidate !== undefined &&
            path.relative(root, candidate) === "" &&
            fields.includes(`branch refs/heads/${branch}`)
            ? [candidate]
            : [];
        });
      if (registered.length !== 1) return false;
      const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
      const owner = yield* git(repository, args);
      const checkout = yield* git(root, [
        ...args,
        "--show-toplevel",
        "--symbolic-full-name",
        "HEAD",
      ]);
      const ref = `\nrefs/heads/${branch}\n`;
      if (!checkout.stdout.startsWith(owner.stdout) || !checkout.stdout.endsWith(ref)) return false;
      const topLevel = checkout.stdout.slice(owner.stdout.length, -ref.length);
      if (path.relative(topLevel, root) !== "") return false;
      const canonical = yield* fileSystem.realPath(root);
      return (
        (leasedCanonicalPath === undefined || canonical === leasedCanonicalPath) &&
        (yield* fileSystem.realPath(registered[0]!)) === canonical &&
        (yield* fileSystem.realPath(topLevel)) === canonical
      );
    },
    Effect.orElseSucceed(() => false),
  );
});
