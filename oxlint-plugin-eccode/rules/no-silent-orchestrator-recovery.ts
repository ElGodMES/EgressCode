import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec|testkit)\.[cm]?[jt]sx?$/u;
const EFFECT_MODULES = new Set(["effect/Effect", "effect", "effect/index"]);
const SILENT_RECOVERY_METHODS = new Set(["catchCause", "catch", "catchAll", "catchDefect"]);
const SILENT_RETURN_EFFECTS = new Set(["undefined", "void"]);

const MESSAGE =
  "Do not silently swallow orchestrator failures with undefined/void recovery. Use recoverOptionalMcpOperation or recoverOptionalMcpOperationWithFallback so interrupts propagate and unexpected failures are logged.";

const literalString = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) =>
    expression.type === "Literal" && typeof expression.value === "string"
      ? Option.some(expression.value)
      : Option.none(),
  );

const isSilentEffectExpression = (
  node: unknown,
  effectNamespaces: ReadonlySet<string>,
  silentEffectIdentifiers: ReadonlySet<string>,
  succeedIdentifiers: ReadonlySet<string>,
): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  const value = expression.value;

  if (value.type === "Identifier") {
    return silentEffectIdentifiers.has(value.name);
  }

  if (value.type === "MemberExpression") {
    const object = unwrapExpression(value.object);
    const property = Option.getOrUndefined(getPropertyName(value.property));
    return (
      Option.isSome(object) &&
      object.value.type === "Identifier" &&
      effectNamespaces.has(object.value.name) &&
      property !== undefined &&
      SILENT_RETURN_EFFECTS.has(property)
    );
  }

  if (value.type === "CallExpression") {
    const callee = unwrapExpression(value.callee);
    if (Option.isNone(callee)) return false;

    const isSucceedCall =
      (callee.value.type === "Identifier" && succeedIdentifiers.has(callee.value.name)) ||
      (callee.value.type === "MemberExpression" &&
        Option.isSome(unwrapExpression(callee.value.object)) &&
        (() => {
          const object = unwrapExpression(callee.value.object);
          return (
            Option.isSome(object) &&
            object.value.type === "Identifier" &&
            effectNamespaces.has(object.value.name) &&
            Option.getOrUndefined(getPropertyName(callee.value.property)) === "succeed"
          );
        })());

    if (!isSucceedCall) return false;
    if (value.arguments.length === 0) return true;
    const [firstArg] = value.arguments;
    const unwrappedArg = unwrapExpression(firstArg);
    return (
      isIdentifier(unwrappedArg, "undefined") ||
      (Option.isSome(unwrappedArg) &&
        unwrappedArg.value.type === "UnaryExpression" &&
        unwrappedArg.value.operator === "void")
    );
  }

  return false;
};

const getSingleReturnedExpression = (
  fnNode: ESTree.ArrowFunctionExpression | ESTree.Function,
): Option.Option<unknown> => {
  if (fnNode.body === null) {
    return Option.none();
  }
  if (fnNode.body.type !== "BlockStatement") {
    return Option.some(fnNode.body);
  }
  if (fnNode.body.body.length !== 1) {
    return Option.none();
  }
  const [statement] = fnNode.body.body;
  if (statement?.type !== "ReturnStatement" || statement.argument === null) {
    return Option.none();
  }
  return Option.some(statement.argument);
};

const isSilentRecoveryCallback = (
  node: unknown,
  effectNamespaces: ReadonlySet<string>,
  silentEffectIdentifiers: ReadonlySet<string>,
  succeedIdentifiers: ReadonlySet<string>,
): boolean => {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression)) return false;
  if (
    expression.value.type !== "ArrowFunctionExpression" &&
    expression.value.type !== "FunctionExpression"
  ) {
    return false;
  }

  const returned = getSingleReturnedExpression(expression.value);
  if (Option.isNone(returned)) return false;

  return isSilentEffectExpression(
    returned.value,
    effectNamespaces,
    silentEffectIdentifiers,
    succeedIdentifiers,
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow silent undefined/void failure swallowing in orchestrator runtime files.",
    },
  },
  create(context) {
    if (TEST_FILE_PATTERN.test(context.filename)) {
      return {};
    }

    const effectNamespaces = new Set<string>(["Effect"]);
    const recoveryIdentifiers = new Map<string, string>();
    const silentEffectIdentifiers = new Set<string>();
    const succeedIdentifiers = new Set<string>();

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = Option.getOrUndefined(literalString(node.source));
        if (source === undefined || !EFFECT_MODULES.has(source)) return;

        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            if (source === "effect/Effect") {
              effectNamespaces.add(specifier.local.name);
            }
            continue;
          }
          if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") {
            continue;
          }
          const imported = Option.getOrUndefined(getPropertyName(specifier.imported));
          if (imported === undefined) continue;

          if (source !== "effect/Effect") {
            if (imported === "Effect") {
              effectNamespaces.add(specifier.local.name);
            }
            continue;
          }

          if (SILENT_RECOVERY_METHODS.has(imported)) {
            recoveryIdentifiers.set(specifier.local.name, imported);
          } else if (SILENT_RETURN_EFFECTS.has(imported)) {
            silentEffectIdentifiers.add(specifier.local.name);
          } else if (imported === "succeed") {
            succeedIdentifiers.add(specifier.local.name);
          }
        }
      },

      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee)) return;

        let isRecoveryCall = false;
        if (callee.value.type === "MemberExpression") {
          const object = unwrapExpression(callee.value.object);
          const property = Option.getOrUndefined(getPropertyName(callee.value.property));
          if (
            Option.isSome(object) &&
            object.value.type === "Identifier" &&
            effectNamespaces.has(object.value.name) &&
            property !== undefined &&
            SILENT_RECOVERY_METHODS.has(property)
          ) {
            isRecoveryCall = true;
          }
        } else if (callee.value.type === "Identifier") {
          isRecoveryCall = recoveryIdentifiers.has(callee.value.name);
        }

        if (!isRecoveryCall) return;
        const callbackArg =
          node.arguments.length === 1
            ? node.arguments[0]
            : node.arguments.length === 2
              ? node.arguments[1]
              : undefined;
        if (callbackArg === undefined) return;

        if (
          isSilentRecoveryCallback(
            callbackArg,
            effectNamespaces,
            silentEffectIdentifiers,
            succeedIdentifiers,
          )
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
