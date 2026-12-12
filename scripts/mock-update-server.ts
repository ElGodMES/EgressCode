// @effect-diagnostics-next-line nodeBuiltinImport:off - NodeHttpServer.layer takes `NodeHttp.createServer` as arg
import * as NodeHttp from "node:http";

import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

interface MockUpdateServerConfig {
  readonly port: number;
  readonly rootRealPath: string;
}

const resolveMockUpdateServerConfig = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* Config.all({
    port: Config.Port("ECCODE_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(Config.withDefault(3000)),
    root: Config.String("ECCODE_DESKTOP_MOCK_UPDATE_SERVER_ROOT").pipe(
      Config.withDefault("../release-mock"),
    ),
  });

  const resolvedRoot = path.resolve(import.meta.dirname, config.root);

  return {
    port: config.port,
    rootRealPath: yield* fileSystem.realPath(resolvedRoot),
  } satisfies MockUpdateServerConfig;
});

const isOutsideRoot = Effect.fn("mock-update-server.isOutsideRoot")(function* (
  rootRealPath: string,
  filePath: string,
) {
  const path = yield* Path.Path;
  const relativePath = path.relative(rootRealPath, filePath);
  return relativePath === ".." || relativePath.startsWith("../") || relativePath.startsWith("..\\");
});

const isWithinRoot = Effect.fn("mock-update-server.isWithinRoot")(function* (
  rootRealPath: string,
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolvedFilePath = yield* fileSystem.realPath(filePath).pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: (resolvedPath) => resolvedPath,
    }),
  );

  return resolvedFilePath !== undefined && !(yield* isOutsideRoot(rootRealPath, resolvedFilePath));
});

const resolveRequestedFilePath = Effect.fn("mock-update-server.resolveRequestedFilePath")(
  function* (rootRealPath: string, requestUrl: string | undefined) {
    const path = yield* Path.Path;
    const rawPath = (requestUrl ?? "/").split("?", 1)[0] ?? "/";
    const decodedPath = yield* Effect.try({
      try: () => decodeURIComponent(rawPath),
      catch: () => null,
    }).pipe(
      Effect.match({
        onFailure: () => undefined,
        onSuccess: (value) => value,
      }),
    );

    if (!decodedPath) {
      return undefined;
    }

    if (decodedPath.includes("\0")) {
      return undefined;
    }

    const filePath = path.resolve(
      rootRealPath,
      `.${decodedPath.startsWith("/") ? decodedPath : `/${decodedPath}`}`,
    );

    return (yield* isOutsideRoot(rootRealPath, filePath)) ? undefined : filePath;
  },
);

const isServableFile = Effect.fn("mock-update-server.isServableFile")(function* (
  rootRealPath: string,
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const stat = yield* fileSystem.stat(filePath).pipe(
    Effect.match({
      onFailure: () => undefined,
      onSuccess: (info) => info,
    }),
  );

  if (stat?.type !== "File") {
    return false;
  }

  return yield* isWithinRoot(rootRealPath, filePath);
});

export const makeMockUpdateRouteLayer = (
  rootRealPath: string,
  onServe?: (requestPath: string) => void,
) => {
  return HttpRouter.add(
    "*",
    "*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const requestPath = (request.url ?? "/").split("?", 1)[0] ?? "/";
      yield* Effect.logInfo(`Request received for path: ${requestPath}`);

      const filePath = yield* resolveRequestedFilePath(rootRealPath, request.url);
      if (!filePath) {
        yield* Effect.logWarning(`Attempted to access file outside of root: ${request.url ?? "/"}`);
        return HttpServerResponse.text("Not Found", { status: 404 });
      }

      if (!(yield* isServableFile(rootRealPath, filePath))) {
        yield* Effect.logWarning("Requested update asset is missing or invalid");
        return HttpServerResponse.text("Not Found", { status: 404 });
      }

      yield* Effect.logInfo("Serving requested update asset");
      onServe?.(requestPath);
      return yield* HttpServerResponse.file(filePath, { status: 200 });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logError(`Unhandled mock update request failure: ${cause}`);
          return HttpServerResponse.text("Internal Server Error", { status: 500 });
        }),
      ),
    ),
  );
};

const makeMockUpdateServerLayer = (config: MockUpdateServerConfig) =>
  HttpRouter.serve(makeMockUpdateRouteLayer(config.rootRealPath)).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(NodeHttp.createServer, {
        host: "localhost",
        port: config.port,
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

if (import.meta.main) {
  resolveMockUpdateServerConfig.pipe(
    Effect.map(makeMockUpdateServerLayer),
    Layer.unwrap,
    Layer.launch,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

export function withMockUpdateServer<A, E, R>(
  rootRealPath: string,
  use: (port: number, served: ReadonlySet<string>) => Effect.Effect<A, E, R>,
) {
  return Effect.suspend(() => {
    const served = new Set<string>();
    return Effect.gen(function* () {
      const { address } = yield* HttpServer.HttpServer;
      if (address._tag !== "InetAddressV4")
        return yield* Effect.die("Expected an IPv4 update feed");
      return yield* use(address.port, served);
    }).pipe(
      Effect.provide(
        HttpRouter.serve(
          makeMockUpdateRouteLayer(rootRealPath, (path) => served.add(path)),
          {
            disableListenLog: true,
            disableLogger: true,
          },
        ).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  });
}
