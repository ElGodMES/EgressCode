import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { FetchHttpClient, HttpClient, HttpRouter } from "effect/http";

import { makeMockUpdateRouteLayer, withMockUpdateServer } from "./mock-update-server.ts";
import { symlinksSupported } from "@egresscode/shared/testing/symlinks";

const withTestMockUpdateServer = <A, E, R>(rootRealPath: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(
      HttpRouter.serve(makeMockUpdateRouteLayer(rootRealPath), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    ),
  );

it.layer(NodeServices.layer)("mock-update-server", (it) => {
  it.effect("rejects encoded path traversal outside the configured root", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "mock-update-server-root-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "mock-update-server-outside-",
      });
      const rootRealPath = yield* fileSystem.realPath(root);

      yield* fileSystem.writeFileString(path.join(outside, "secret.txt"), "nope\n");

      yield* withTestMockUpdateServer(
        rootRealPath,
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.get("/%2e%2e/secret.txt");

          assert.equal(response.status, 404);
          assert.equal(yield* response.text, "Not Found");
        }),
      );
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects symlinked files that escape the configured root",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "mock-update-server-root-",
        });
        const outside = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "mock-update-server-outside-",
        });
        const rootRealPath = yield* fileSystem.realPath(root);
        const outsideFile = path.join(outside, "outside.yml");
        const linksDir = path.join(root, "links");
        const symlinkPath = path.join(linksDir, "outside.yml");

        yield* fileSystem.writeFileString(outsideFile, "version: outside\n");
        yield* fileSystem.makeDirectory(linksDir, { recursive: true });
        yield* fileSystem.symlink(outsideFile, symlinkPath);

        yield* withTestMockUpdateServer(
          rootRealPath,
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const response = yield* client.get("/links/outside.yml");

            assert.equal(response.status, 404);
            assert.equal(yield* response.text, "Not Found");
          }),
        );
      }),
  );
});

it.live("serves the candidate from an ephemeral loopback port and closes it on failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* files.makeTempDirectoryScoped({ prefix: "windows-upgrade-feed-" });
      yield* files.writeFileString(path.join(root, "latest.yml"), "version: 0.1.41\n");
      const realPath = yield* files.realPath(root);
      let origin: string | undefined;
      const getManifest = (url: string) =>
        HttpClient.get(`${url}/latest.yml`, { headers: { connection: "close" } }).pipe(
          Effect.flatMap((response) => response.text),
        );
      const failure = new Error("abort download");
      const aborted = yield* withMockUpdateServer(realPath, (port, served) =>
        Effect.gen(function* () {
          origin = `http://localhost:${port}`;
          expect(yield* getManifest(origin)).toBe("version: 0.1.41\n");
          expect(served.has("/latest.yml")).toBe(true);
          return yield* Effect.fail(failure);
        }),
      ).pipe(Effect.flip);
      expect(aborted).toBe(failure);
      expect(origin).toBeDefined();
      yield* getManifest(origin!).pipe(Effect.flip);
    }),
  ).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
);
