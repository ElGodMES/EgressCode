import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec|testkit)\.[cm]?[jt]sx?$/u;

const BANNED_NODE_IO_MODULES = new Set([
  "fs",
  "fs/promises",
  "child_process",
  "http",
  "http2",
  "https",
  "net",
  "tls",
  "dgram",
  "dns",
  "dns/promises",
  "sqlite",
  "worker_threads",
  "readline",
  "readline/promises",
  "stream",
  "stream/promises",
  "os",
]);

const BANNED_EFFECT_IO_PREFIXES = [
  "effect/FileSystem",
  "effect/http",
  "effect/process",
  "effect/sql",
  "effect/Terminal",
];

const BANNED_EFFECT_SCOPED_IO_PATTERN = /^@effect\/(?:platform|sql)(?:[-/]|$)/u;

const BANNED_EFFECT_ROOT_EXPORTS = new Set([
  "FileSystem",
  "HttpClient",
  "HttpServer",
  "ChildProcess",
  "ChildProcessSpawner",
  "Terminal",
]);

const BANNED_STORAGE_MODULE_PATTERN =
  /(?:^|\/)(?:ProjectionStore|teamScratchpadStore|Sqlite[A-Za-z0-9_]*)(?:\.[cm]?[jt]s)?$/u;

const EFFECT_ROOT_MODULES = new Set(["effect", "effect/index"]);
const GLOBAL_FETCH_HOSTS = new Set(["globalThis", "window", "self"]);

const MESSAGE =
  "Keep OrchestratorMcpService as a thin compatibility adapter without direct I/O. Delegate runtime I/O through OrchestratorCoreService and its focused services.";

const literalString = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "Literal" && typeof expression.value === "string") {
      return Option.some(expression.value);
    }
    if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
      return Option.fromNullishOr(expression.quasis[0]?.value.cooked);
    }
    return Option.none();
  });

const isBannedIoModule = (specifier: string): boolean => {
  const normalized = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  if (BANNED_NODE_IO_MODULES.has(normalized)) return true;
  if (specifier === "better-sqlite3") return true;
  if (
    BANNED_EFFECT_IO_PREFIXES.some(
      (prefix) => specifier === prefix || specifier.startsWith(`${prefix}/`),
    )
  ) {
    return true;
  }
  if (BANNED_EFFECT_SCOPED_IO_PATTERN.test(specifier)) {
    return true;
  }
  return BANNED_STORAGE_MODULE_PATTERN.test(specifier);
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct filesystem, process, network, or persistence I/O in the slim OrchestratorMcpService adapter.",
    },
  },
  create(context) {
    if (TEST_FILE_PATTERN.test(context.filename)) {
      return {};
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = Option.getOrUndefined(literalString(node.source));
        if (source === undefined) return;

        if (isBannedIoModule(source)) {
          const hasRuntimeImport =
            node.specifiers.length === 0 ||
            node.specifiers.some(
              (specifier) =>
                specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
            );
          if (hasRuntimeImport) {
            context.report({ node, message: MESSAGE });
          }
          return;
        }

        if (EFFECT_ROOT_MODULES.has(source)) {
          for (const specifier of node.specifiers) {
            if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") {
              continue;
            }
            const imported = Option.getOrUndefined(getPropertyName(specifier.imported));
            if (imported !== undefined && BANNED_EFFECT_ROOT_EXPORTS.has(imported)) {
              context.report({ node: specifier, message: MESSAGE });
            }
          }
        }
      },

      ExportNamedDeclaration(node) {
        if (node.source === null || node.exportKind === "type") return;
        const source = Option.getOrUndefined(literalString(node.source));
        if (source === undefined) return;

        if (isBannedIoModule(source)) {
          const hasRuntimeExport = node.specifiers.some(
            (specifier) => specifier.exportKind !== "type",
          );
          if (hasRuntimeExport) {
            context.report({ node, message: MESSAGE });
          }
          return;
        }

        if (EFFECT_ROOT_MODULES.has(source)) {
          for (const specifier of node.specifiers) {
            if (specifier.exportKind === "type") continue;
            const local = Option.getOrUndefined(getPropertyName(specifier.local));
            if (local !== undefined && BANNED_EFFECT_ROOT_EXPORTS.has(local)) {
              context.report({ node: specifier, message: MESSAGE });
            }
          }
        }
      },

      ExportAllDeclaration(node) {
        if (node.exportKind === "type") return;
        const source = Option.getOrUndefined(literalString(node.source));
        if (source !== undefined && isBannedIoModule(source)) {
          context.report({ node, message: MESSAGE });
        }
      },

      ImportExpression(node) {
        const source = Option.getOrUndefined(literalString(node.source));
        if (source !== undefined && isBannedIoModule(source)) {
          context.report({ node, message: MESSAGE });
        }
      },

      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee)) return;

        if (isIdentifier(callee, "fetch")) {
          context.report({ node, message: MESSAGE });
          return;
        }

        if (isIdentifier(callee, "require")) {
          const source = Option.getOrUndefined(literalString(node.arguments[0]));
          if (source !== undefined && isBannedIoModule(source)) {
            context.report({ node, message: MESSAGE });
          }
          return;
        }

        if (callee.value.type === "MemberExpression") {
          const object = unwrapExpression(callee.value.object);
          const property = Option.getOrUndefined(getPropertyName(callee.value.property));
          if (
            property === "fetch" &&
            Option.isSome(object) &&
            object.value.type === "Identifier" &&
            GLOBAL_FETCH_HOSTS.has(object.value.name)
          ) {
            context.report({ node, message: MESSAGE });
            return;
          }
          if (property === "getBuiltinModule" && isIdentifier(object, "process")) {
            const source = Option.getOrUndefined(literalString(node.arguments[0]));
            if (source !== undefined && isBannedIoModule(source)) {
              context.report({ node, message: MESSAGE });
            }
          }
        }
      },
    };
  },
});
