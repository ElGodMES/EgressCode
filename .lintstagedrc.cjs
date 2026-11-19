/** Windows cannot pass thousands of staged paths on one cmd.exe argv; format the tree, lint in chunks. */
const STAGED_LINT_PATH_CHUNK = 12;

function chunkStagedLintCommand(files) {
  if (files.length === 0) {
    return ["vp lint --no-error-on-unmatched-pattern"];
  }
  const commands = [];
  for (let index = 0; index < files.length; index += STAGED_LINT_PATH_CHUNK) {
    const chunk = files.slice(index, index + STAGED_LINT_PATH_CHUNK);
    const quoted = chunk.map((file) => JSON.stringify(file)).join(" ");
    commands.push(`vp lint --no-error-on-unmatched-pattern ${quoted}`);
  }
  return commands;
}

module.exports = {
  "*": [() => "vp fmt --no-error-on-unmatched-pattern", (files) => chunkStagedLintCommand(files)],
  "{*.{js,jsx,ts,tsx,mjs,cjs,mts,cts},package.json,knip.jsonc}": () => "vp run knip:check",
};
