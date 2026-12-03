export function normalizePath(value: string): string {
  const path = value.replaceAll("\\", "/");
  const prefix = /^(?:\/\/[^/]+\/+[^/]+|[a-z]:|\/)/i.exec(path)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of path.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length && parts.at(-1) !== "..") parts.pop();
    else if (!prefix) parts.push(part);
  }
  const base = prefix.replace(/([^/])\/{2,}/g, "$1/");
  return base + (parts.length && base && base !== "/" ? "/" : "") + parts.join("/");
}

export function pathKey(value: string): string {
  return /^(?:[a-z]:\/|\/\/)/i.test(value) ? value.toLowerCase() : value;
}

export function normalizeKnownRoot(root: unknown): string | null {
  if (typeof root !== "string" || root.trim() !== root) return null;
  if (root.includes("\0") || root.split(/[/\\]+/).includes("..")) return null;
  if (/^[/\\]{2}[?.][/\\]/.test(root)) return null;
  // Without the destination OS, a backslash in a slash-prefixed root is ambiguous.
  const isSlashRoot = !root.includes("\\") && /^(?:\/(?!\/)|\/\/[^/]+\/[^/]+)/.test(root);
  const isWindowsRoot = /^(?:[a-z]:[/\\]|\\\\[^/\\]+[/\\]+[^/\\]+)/i.test(root);
  if (!isSlashRoot && !isWindowsRoot) return null;
  const normalized = normalizePath(root).replace(/^[a-z]:/i, (drive) => drive.toUpperCase());
  return /^[a-z]:$/i.test(normalized) ? normalized + "/" : normalized;
}

export function matchesEcWsReplaceRoot(value: unknown, root: string): boolean {
  return normalizeKnownRoot(value) === root;
}
