import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// The gt CLI picks its commands from package.json, and gt-i18n alone gets no `generate`.
let gtRoot;
try {
  gtRoot = NodePath.dirname(NodeURL.fileURLToPath(import.meta.resolve("gt/package.json")));
} catch {
  gtRoot = NodePath.resolve(import.meta.dirname, "../../../node_modules/.pnpm/node_modules/gt");
}
const { Command } = NodeModule.createRequire(NodePath.join(gtRoot, "package.json"))("commander");
const { NodeCLI } = await import(
  NodeURL.pathToFileURL(NodePath.join(gtRoot, "dist/cli/node.js")).href
);

const program = new Command("gt");
new NodeCLI(program, "gt-node", []).init();
await program.parseAsync([
  "node",
  "gt",
  "generate",
  "--skip-version-check",
  ...process.argv.slice(2),
]);
