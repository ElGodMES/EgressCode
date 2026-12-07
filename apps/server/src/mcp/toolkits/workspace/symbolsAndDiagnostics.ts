import { normalizeUtf8ProcessOutput, withUtf8ProcessEnv } from "@egresscode/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as VcsProcess from "../../../vcs/VcsProcess.ts";

interface ModuleBinding {
  readonly kind: "import" | "reexport" | "export";
  readonly source?: string;
  readonly imported: string;
  readonly local: string;
  readonly offset: number;
  readonly importedOffset: number;
}

const identifier = "[A-Za-z_$][\\w$]*";
const named = `\\{[^{}]*\\}`;
const namespace = `\\*\\s+as\\s+${identifier}`;
const imports = `(?:${identifier}\\s*,\\s*)?(?:${named}|${namespace})|${identifier}`;
const importPattern = new RegExp(
  `\\bimport\\s+(?:type\\s+)?(${imports})\\s+from\\s+(['"])([^\\n]*?)\\2`,
  "gd",
);
const exportPattern = new RegExp(
  `\\bexport\\s+(?:type\\s+)?(${named}|${namespace}|\\*)(?:\\s+from\\s+(['"])([^\\n]*?)\\2)?`,
  "gd",
);
const namedPattern = new RegExp(
  `(?:^|,)\\s*(?:type\\s+)?(${identifier})(?:\\s+as\\s+(${identifier}))?\\s*(?=,|$)`,
  "gd",
);

export const scanTypeScriptBindings = (code: string, source: string): ModuleBinding[] => {
  const bindings: ModuleBinding[] = [];
  for (const [pattern, importing] of [
    [importPattern, true],
    [exportPattern, false],
  ] as const) {
    for (const statement of code.matchAll(pattern)) {
      const clause = statement[1]!;
      const start = statement.indices![1]![0];
      const specifier = statement.indices![3];
      const module = specifier === undefined ? undefined : source.slice(...specifier);
      if (!importing && clause.startsWith("*") && module === undefined) continue;
      const kind = importing ? "import" : module === undefined ? "export" : "reexport";
      const add = (imported: string, local: string, offset: number, importedOffset: number) => {
        bindings.push({
          kind,
          ...(module === undefined ? {} : { source: module }),
          imported,
          local,
          offset,
          importedOffset,
        });
      };
      const first = new RegExp(`^${identifier}`).exec(clause)?.[0];
      if (first !== undefined) add("default", first, start, start);
      const star = new RegExp(`\\*\\s+as\\s+(${identifier})`, "d").exec(clause);
      if (star !== null) {
        add("*", star[1]!, start + star.indices![1]![0], start + star.index);
      } else if (clause === "*") {
        add("*", "*", statement.index, statement.index);
      }
      const brace = clause.indexOf("{");
      if (brace === -1) continue;
      const innerStart = start + brace + 1;
      for (const binding of clause.slice(brace + 1, -1).matchAll(namedPattern)) {
        const originalOffset = innerStart + binding.indices![1]![0];
        const alias = binding.indices![2];
        add(
          binding[1]!,
          binding[2] ?? binding[1]!,
          alias === undefined ? originalOffset : innerStart + alias[0],
          originalOffset,
        );
      }
    }
  }
  return bindings.sort((left, right) => left.offset - right.offset);
};

export const scanRustBindings = (code: string): ModuleBinding[] => {
  const bindings: ModuleBinding[] = [];
  for (const statement of code.matchAll(/\b(pub(?:\s*\([^)]*\))?\s+)?use\s+([^;"']+);/dg)) {
    const start = statement.indices![2]![0];
    const tokens = [...statement[2]!.matchAll(/[A-Za-z_]\w*|::|[{},*]/g)];
    let index = 0;
    const parse = (prefix: ReadonlyArray<string>, depth: number): void => {
      if (depth > 32) return;
      const segments = [...prefix];
      let token = tokens[index++];
      if (token?.[0] === "::") token = tokens[index++];
      while (token !== undefined && tokens[index]?.[0] === "::") {
        segments.push(token[0]);
        index++;
        token = tokens[index++];
      }
      if (token?.[0] === "{") {
        while (index < tokens.length && tokens[index]?.[0] !== "}") {
          const before = index;
          parse(segments, depth + 1);
          if (tokens[index]?.[0] === ",") index++;
          else if (index === before) break;
        }
        index++;
        return;
      }
      if (token === undefined || !/^(?:[A-Za-z_]\w*|\*)$/.test(token[0])) return;
      const imported = token[0] === "self" ? (segments.at(-1) ?? "self") : token[0];
      const alias = tokens[index]?.[0] === "as" ? tokens[index + 1] : undefined;
      if (alias !== undefined) index += 2;
      bindings.push({
        kind: statement[1] === undefined ? "import" : "reexport",
        source: (token[0] === "self" ? segments : [...segments, imported]).join("::"),
        imported,
        local: alias?.[0] ?? imported,
        offset: start + (alias ?? token).index,
        importedOffset: start + token.index,
      });
    };
    parse([], 0);
  }
  return bindings;
};

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_BARREL_DEPTH = 4;
const MAX_MANIFEST_CACHE = 512;
const MAX_PACKAGE_DIRECTORIES = 512;

const jsonObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const parseJson = (source: string): unknown => {
  try {
    return JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
};

const manifestCache = new Map<
  string,
  {
    readonly mtimeMs: number;
    readonly size: bigint;
    readonly source: string;
  }
>();

const inside = (path: Path.Path, root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

// Hot-path filesystem check inside traced symbol graph operations.
const accessiblePath = Effect.fnUntraced(function* (root: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!inside(path, root, target)) return undefined;
  const real = yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => undefined));
  return real !== undefined && inside(path, root, real) ? real : undefined;
});

// Hot-path source loader inside traced symbol graph operations.
const readSource = Effect.fnUntraced(function* (root: string, target: string, manifest = false) {
  const fs = yield* FileSystem.FileSystem;
  const real = yield* accessiblePath(root, target);
  if (real === undefined) return undefined;
  const info = yield* fs.stat(real).pipe(Effect.orElseSucceed(() => undefined));
  if (info?.type !== "File" || Number(info.size) > MAX_SOURCE_BYTES) return undefined;
  const mtimeMs = info.mtime._tag === "Some" ? info.mtime.value.getTime() : undefined;
  const cached = manifest ? manifestCache.get(real) : undefined;
  if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === info.size) {
    return cached.source;
  }
  const source = yield* fs.readFileString(real).pipe(Effect.orElseSucceed(() => undefined));
  if (source === undefined || Buffer.byteLength(source) > MAX_SOURCE_BYTES) return undefined;
  if (manifest && mtimeMs !== undefined) {
    if (manifestCache.size >= MAX_MANIFEST_CACHE)
      manifestCache.delete(manifestCache.keys().next().value!);
    manifestCache.set(real, { mtimeMs, size: info.size, source });
  }
  return source;
});

export const readWorkspaceSymbolSource = Effect.fn("WorkspaceSymbols.readWorkspaceSource")(
  function* (root: string, file: string) {
    const path = yield* Path.Path;
    return yield* readSource(root, path.join(root, file));
  },
);

const sourceExportTargets = (value: unknown): ReadonlyArray<string> => {
  if (typeof value === "string") return value.startsWith("./") ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(sourceExportTargets);
  const conditions = jsonObject(value);
  return conditions === undefined
    ? []
    : ["types", "source", "development", "import", "node", "default", "require"].flatMap((key) =>
        sourceExportTargets(conditions[key]),
      );
};

const targetsForExport = (exports: unknown, subpath: string): ReadonlyArray<string> => {
  const entries = jsonObject(exports);
  if (entries !== undefined && Object.keys(entries).some((key) => key.startsWith("."))) {
    if (Object.hasOwn(entries, subpath)) return sourceExportTargets(entries[subpath]);
    const patterns = Object.keys(entries)
      .filter((key) => key.includes("*"))
      .sort((left, right) => right.indexOf("*") - left.indexOf("*") || right.length - left.length);
    for (const pattern of patterns) {
      const [prefix, suffix = ""] = pattern.split("*");
      if (
        prefix === undefined ||
        !subpath.startsWith(prefix) ||
        !subpath.endsWith(suffix) ||
        subpath.length < prefix.length + suffix.length
      )
        continue;
      const segment = subpath.slice(prefix.length, subpath.length - suffix.length);
      return sourceExportTargets(entries[pattern]).map((target) => target.replaceAll("*", segment));
    }
    return [];
  }
  return subpath === "." ? sourceExportTargets(exports) : [];
};

const DECLARED_EXPORT =
  /\bexport\s+(?:(?:declare|abstract|async)\s+)*(?:function\s*\*?|class|interface|type|enum|namespace|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
const isWorkspaceModuleSpecifier = (specifier: string): boolean =>
  /^(?:\.\.?\/|@egresscode\/)/.test(specifier);

interface ModuleExports {
  readonly names: Set<string>;
  readonly bindings: ModuleBinding[];
  readonly reexportSources: ReadonlyArray<string>;
}

const buildModuleExports = (code: string, source: string): ModuleExports => {
  const names = new Set([...code.matchAll(DECLARED_EXPORT)].map((match) => match[1]!));
  if (/\bexport\s+default\b/.test(code)) names.add("default");
  const bindings = scanTypeScriptBindings(code, source);
  const reexportSet = new Set<string>();
  let localImports: Map<string, string> | undefined;
  for (const binding of bindings) {
    if (binding.kind === "reexport") {
      if (binding.source !== undefined && isWorkspaceModuleSpecifier(binding.source)) {
        reexportSet.add(binding.source);
      }
      continue;
    }
    if (binding.kind === "export" && binding.source === undefined) {
      if (localImports === undefined) {
        localImports = new Map<string, string>();
        for (const item of bindings) {
          if (
            item.kind === "import" &&
            item.source !== undefined &&
            !localImports.has(item.local)
          ) {
            localImports.set(item.local, item.source);
          }
        }
      }
      const importedSource = localImports.get(binding.imported);
      if (importedSource !== undefined && isWorkspaceModuleSpecifier(importedSource)) {
        reexportSet.add(importedSource);
      }
    }
  }
  return { names, bindings, reexportSources: [...reexportSet] };
};
const CARGO_PACKAGE = /(?:^|\n)\s*\[package\]\s*\n([^[]*)/;
const CARGO_WORKSPACE = /(?:^|\n)\s*\[workspace\]\s*\n([\s\S]*?)(?=\n\s*\[|$)/;
const CARGO_LIBRARY = /(?:^|\n)\s*\[lib\]\s*\n([^[]*)/;

const cargoKey = (section: string | undefined, name: string) =>
  section?.match(new RegExp(`^\\s*${name}\\s*=\\s*["']([^"'\\n]+)["']`, "m"))?.[1];

const readDirectories = Effect.fn("WorkspaceSymbols.readDirectories")(function* (
  root: string,
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const real = yield* accessiblePath(root, directory);
  if (real === undefined) return [];
  return (yield* fs.readDirectory(real).pipe(Effect.orElseSucceed(() => []))).sort();
});

const cargoMembers = Effect.fn("WorkspaceSymbols.cargoMembers")(function* (
  root: string,
  directory: string,
  manifest: string,
) {
  const path = yield* Path.Path;
  const members = CARGO_WORKSPACE.exec(manifest)?.[1]?.match(/\bmembers\s*=\s*\[([^\]]*)\]/)?.[1];
  const directories: string[] = [];
  for (const match of (members ?? "").replace(/#[^\n]*/g, "").matchAll(/["']([^"']+)["']/g)) {
    let prefixes = [directory];
    for (const segment of match[1]!.split("/")) {
      if (!segment.includes("*")) {
        prefixes = prefixes.map((prefix) => path.join(prefix, segment));
        continue;
      }
      const pattern = new RegExp(
        `^${segment
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      );
      const children: string[] = [];
      for (const prefix of prefixes) {
        const names = yield* readDirectories(root, prefix);
        for (const name of names) {
          if (pattern.test(name) && children.length < MAX_PACKAGE_DIRECTORIES)
            children.push(path.join(prefix, name));
        }
      }
      prefixes = children;
    }
    for (const prefix of prefixes) {
      if (directories.length >= MAX_PACKAGE_DIRECTORIES) return directories;
      if (inside(path, root, prefix)) directories.push(prefix);
    }
  }
  return directories;
});

export const makeWorkspaceSymbolGraph = Effect.fn("WorkspaceSymbols.makeGraph")(function* (
  root: string,
  cargoManifestPaths: Iterable<string>,
  maskNonCode: (language: "rust" | "typescript", source: string) => string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packages = new Map<string, { directory: string; manifest: Record<string, unknown> }>();
  const crates = new Map<string, string>();
  const modulePaths = new Map<string, string | undefined>();
  const moduleExports = new Map<string, ModuleExports | undefined>();
  const dirEntriesCache = new Map<string, ReadonlySet<string>>();

  const toRelativePosix = (absoluteFile: string): string =>
    path.relative(root, absoluteFile).split(path.sep).join("/");

  // Hot-path directory entry prefilter avoids failed realPath/stat syscalls across extension probes.
  const hasDirEntry = Effect.fnUntraced(function* (candidate: string) {
    const dir = path.dirname(candidate);
    let cached = dirEntriesCache.get(dir);
    if (cached === undefined) {
      const entries = yield* readDirectories(root, dir);
      cached = new Set(entries.map((entry) => entry.toLowerCase()));
      dirEntriesCache.set(dir, cached);
    }
    return cached.has(path.basename(candidate).toLowerCase());
  });

  const discoverPackages = yield* Effect.cached(
    Effect.gen(function* () {
      const directories = [
        root,
        ...[...cargoManifestPaths].map((file) => path.dirname(path.join(root, file))),
      ];
      for (const parent of ["packages", "apps", "native"]) {
        const directory = path.join(root, parent);
        const names = yield* readDirectories(root, directory);
        directories.push(
          ...names.slice(0, MAX_PACKAGE_DIRECTORIES).map((name) => path.join(directory, name)),
        );
      }
      const topLevel = yield* readDirectories(root, root);
      directories.push(
        ...topLevel
          .filter((name) => name.startsWith("oxlint-plugin-"))
          .map((name) => path.join(root, name)),
      );
      const seen = new Set<string>();
      for (const directory of directories) {
        if (seen.has(directory)) continue;
        if (seen.size >= MAX_PACKAGE_DIRECTORIES) break;
        seen.add(directory);
        const manifest = jsonObject(
          parseJson((yield* readSource(root, path.join(directory, "package.json"), true)) ?? ""),
        );
        if (typeof manifest?.name === "string" && manifest.name.startsWith("@egresscode/")) {
          packages.set(manifest.name, { directory, manifest });
        }
        const cargo = yield* readSource(root, path.join(directory, "Cargo.toml"), true);
        if (cargo === undefined) continue;
        const name = cargoKey(CARGO_PACKAGE.exec(cargo)?.[1], "name");
        if (name !== undefined) {
          const library = CARGO_LIBRARY.exec(cargo)?.[1];
          const crateName = cargoKey(library, "name") ?? name.replaceAll("-", "_");
          const crateEntry = cargoKey(library, "path") ?? "src/lib.rs";
          crates.set(crateName, path.resolve(directory, crateEntry));
        }
        directories.push(
          ...(yield* cargoMembers(root, directory, cargo)).filter((member) => !seen.has(member)),
        );
      }
    }),
  );

  // Hot-path candidate probe inside traced makeGraph.
  const firstFile = Effect.fnUntraced(function* (candidates: ReadonlyArray<string>) {
    for (const candidate of candidates) {
      if (!(yield* hasDirEntry(candidate))) continue;
      const real = yield* accessiblePath(root, candidate);
      if (real === undefined) continue;
      const info = yield* fs.stat(real).pipe(Effect.orElseSucceed(() => undefined));
      if (info?.type === "File") return real;
    }
    return undefined;
  });

  // Hot-path TS module resolver inside traced makeGraph.
  const resolveTs = Effect.fnUntraced(function* (file: string, specifier: string) {
    const cacheKey = specifier.startsWith(".") ? `${path.dirname(file)}:${specifier}` : specifier;
    if (modulePaths.has(cacheKey)) return modulePaths.get(cacheKey);
    let targets: ReadonlyArray<string> = [];
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      targets = [path.resolve(path.dirname(file), specifier)];
    } else if (specifier.startsWith("@egresscode/")) {
      yield* discoverPackages;
      const [scope, name, ...subpath] = specifier.split("/");
      const entry = packages.get(`${scope}/${name}`);
      if (entry !== undefined) {
        const key = subpath.length === 0 ? "." : `./${subpath.join("/")}`;
        const exported =
          entry.manifest.exports === undefined && key === "."
            ? [
                entry.manifest.types,
                entry.manifest.module,
                entry.manifest.main,
                "./src/index.ts",
              ].filter((target): target is string => typeof target === "string")
            : targetsForExport(entry.manifest.exports, key);
        targets = exported
          .map((target) => path.resolve(entry.directory, target))
          .filter((target) => inside(path, entry.directory, target));
      }
    }
    const found = yield* firstFile(
      targets.flatMap((target) => {
        const base = target.replace(/\.[cm]?jsx?$/i, "");
        return [
          ...(base === target ? [] : [`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`]),
          target,
          ...[".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js"].map(
            (extension) => `${target}${extension}`,
          ),
          ...["index.ts", "index.tsx", "index.js"].map((name) => path.join(target, name)),
        ];
      }),
    );
    modulePaths.set(cacheKey, found);
    return found;
  });

  // Hot-path export loader inside traced makeGraph.
  const loadModuleExports = Effect.fnUntraced(function* (file: string) {
    if (moduleExports.has(file)) return moduleExports.get(file);
    const source = yield* readSource(root, file);
    const exports =
      source === undefined
        ? undefined
        : buildModuleExports(maskNonCode("typescript", source), source);
    moduleExports.set(file, exports);
    return exports;
  });

  const traceCache = new Map<string, { file: string; name: string } | undefined>();
  // Hot-path barrel tracer inside traced resolveBinding.
  const trace: (
    file: string,
    name: string,
    followOriginal: boolean,
    depth?: number,
  ) => Effect.Effect<
    { file: string; name: string } | undefined,
    never,
    FileSystem.FileSystem | Path.Path
  > = Effect.fnUntraced(function* (file, name, followOriginal, depth = 0) {
    if (depth > MAX_BARREL_DEPTH) return undefined;
    const key = `${file}\0${name}\0${followOriginal}\0${depth}`;
    if (traceCache.has(key)) return traceCache.get(key);
    const exports = yield* loadModuleExports(file);
    let result: { file: string; name: string } | undefined;
    if (exports?.names.has(name)) result = { file, name };
    for (const binding of exports?.bindings ?? []) {
      if (result !== undefined) break;
      if (binding.kind === "import") continue;
      const wildcard = binding.local === "*" && binding.imported === "*";
      if (wildcard && name === "default") continue;
      if (!wildcard && binding.local !== name && !(followOriginal && binding.imported === name))
        continue;
      const localImport =
        binding.kind === "export"
          ? exports?.bindings.find(
              (item) => item.kind === "import" && item.local === binding.imported,
            )
          : undefined;
      const source = binding.source ?? localImport?.source;
      if (source === undefined) {
        result = { file, name: binding.imported };
        break;
      }
      const target = yield* resolveTs(file, source);
      if (target === undefined) continue;
      const imported = wildcard ? name : (localImport ?? binding).imported;
      result = yield* trace(target, imported, followOriginal, depth + 1);
      if (!wildcard && result === undefined) result = { file: target, name: imported };
    }
    traceCache.set(key, result);
    return result;
  });

  let cachedScopePredicate: ((relative: string) => boolean) | undefined;
  const reachTrueMinHops = new Map<string, number>();
  const reachFalseMaxHops = new Map<string, number>();

  type TargetReachResult =
    | { readonly reachable: true; readonly minHops: number }
    | { readonly reachable: false; readonly hitCycle: boolean };

  // Hot-path barrel reachability check avoids tracing imports that cannot reach scope.
  const canTargetReach: (
    targetReal: string,
    isInScope: (relative: string) => boolean,
    remainingHops: number,
    visiting: Set<string>,
  ) => Effect.Effect<TargetReachResult, never, FileSystem.FileSystem | Path.Path> =
    Effect.fnUntraced(function* (targetReal, isInScope, remainingHops, visiting) {
      if (isInScope(toRelativePosix(targetReal))) {
        return { reachable: true, minHops: 0 } satisfies TargetReachResult;
      }
      if (remainingHops <= 0) {
        return { reachable: false, hitCycle: false } satisfies TargetReachResult;
      }
      if (visiting.has(targetReal)) {
        return { reachable: false, hitCycle: true } satisfies TargetReachResult;
      }
      const cachedMin = reachTrueMinHops.get(targetReal);
      if (cachedMin !== undefined && cachedMin <= remainingHops) {
        return { reachable: true, minHops: cachedMin } satisfies TargetReachResult;
      }
      const cachedFalse = reachFalseMaxHops.get(targetReal);
      if (cachedFalse !== undefined && cachedFalse >= remainingHops) {
        return { reachable: false, hitCycle: false } satisfies TargetReachResult;
      }
      const exports = yield* loadModuleExports(targetReal);
      if (exports === undefined || exports.reexportSources.length === 0) {
        reachFalseMaxHops.set(targetReal, MAX_BARREL_DEPTH + 1);
        return { reachable: false, hitCycle: false } satisfies TargetReachResult;
      }
      visiting.add(targetReal);
      let bestHops = Infinity;
      let hitCycle = false;
      for (const specifier of exports.reexportSources) {
        const nextTarget = yield* resolveTs(targetReal, specifier);
        if (nextTarget === undefined) continue;
        const child = yield* canTargetReach(nextTarget, isInScope, remainingHops - 1, visiting);
        if (child.reachable) {
          bestHops = Math.min(bestHops, 1 + child.minHops);
          if (bestHops === 1) break;
        } else if (child.hitCycle) {
          hitCycle = true;
        }
      }
      visiting.delete(targetReal);
      if (Number.isFinite(bestHops)) {
        const prev = reachTrueMinHops.get(targetReal);
        if (prev === undefined || bestHops < prev) reachTrueMinHops.set(targetReal, bestHops);
        return { reachable: true, minHops: bestHops } satisfies TargetReachResult;
      }
      if (!hitCycle) {
        const prev = reachFalseMaxHops.get(targetReal) ?? -1;
        if (remainingHops > prev) reachFalseMaxHops.set(targetReal, remainingHops);
      }
      return { reachable: false, hitCycle } satisfies TargetReachResult;
    });

  // Hot-path Rust module resolver inside traced resolveBinding.
  const resolveRust = Effect.fnUntraced(function* (file: string, binding: ModuleBinding) {
    const parts = binding.source?.split("::") ?? [];
    if (parts.length < 2) return undefined;
    const first = parts.shift();
    const module = parts.slice(0, -1);
    let base: string;
    let entry: string | undefined;
    if (first === "crate") {
      let directory = path.dirname(file);
      while (inside(path, root, directory)) {
        const manifest = yield* readSource(root, path.join(directory, "Cargo.toml"), true);
        if (manifest !== undefined && CARGO_PACKAGE.test(manifest)) {
          const lib = cargoKey(CARGO_LIBRARY.exec(manifest)?.[1], "path") ?? "src/lib.rs";
          entry = path.resolve(directory, lib);
          base = path.dirname(entry);
          break;
        }
        if (directory === root) break;
        directory = path.dirname(directory);
      }
      base ??= path.dirname(file);
    } else if (first === "self" || first === "super") {
      const filename = path.basename(file, ".rs");
      base = path.dirname(file);
      if (!["lib", "main", "mod"].includes(filename)) base = path.join(base, filename);
      if (first === "super") base = path.dirname(base);
      while (module[0] === "super") {
        module.shift();
        base = path.dirname(base);
      }
      if (first === "self" && base !== path.dirname(file)) entry = file;
    } else {
      yield* discoverPackages;
      entry = first === undefined ? undefined : crates.get(first);
      if (entry === undefined) return undefined;
      base = path.dirname(entry);
    }
    const directory = path.join(base, ...module);
    const nested =
      binding.imported === "*"
        ? []
        : [
            path.join(directory, `${binding.imported}.rs`),
            path.join(directory, binding.imported, "mod.rs"),
          ];
    return yield* firstFile([
      ...nested,
      ...(module.length > 0 ? [`${directory}.rs`] : []),
      ...(module.length === 0 && entry !== undefined ? [entry] : []),
      path.join(directory, "mod.rs"),
      ...(module.length === 0
        ? [path.join(directory, "lib.rs"), path.join(directory, "main.rs")]
        : []),
    ]);
  });

  const resetScopeCacheIfNeeded = (isInScope: (relative: string) => boolean) => {
    if (cachedScopePredicate !== isInScope) {
      reachTrueMinHops.clear();
      reachFalseMaxHops.clear();
      cachedScopePredicate = isInScope;
    }
  };

  return {
    isWorkspacePackagePath: Effect.fn("WorkspaceSymbols.isWorkspacePackagePath")(function* (
      relative: string,
    ) {
      const absolute = path.join(root, relative);
      if (!/^(?:apps\/[^/]+|packages\/[^/]+|oxlint-plugin-[^/]+)(?:\/|$)/.test(relative))
        return false;
      yield* discoverPackages;
      return [...packages.values()].some(({ directory }) => inside(path, directory, absolute));
    }),
    // Hot-path reachability check inside traced file scan.
    canReachScope: Effect.fnUntraced(function* (
      file: string,
      specifier: string,
      isInScope: (relative: string) => boolean,
    ) {
      if (!isWorkspaceModuleSpecifier(specifier)) return false;
      resetScopeCacheIfNeeded(isInScope);
      const target = yield* resolveTs(path.join(root, file), specifier);
      if (target === undefined) return false;
      const reached = yield* canTargetReach(target, isInScope, MAX_BARREL_DEPTH + 1, new Set());
      return reached.reachable;
    }),
    // This runs once per binding inside the traced file scan.
    resolveBinding: Effect.fnUntraced(function* (
      file: string,
      language: "rust" | "typescript",
      binding: ModuleBinding,
      query: string | undefined,
    ) {
      if (binding.source === undefined) return undefined;
      const absolute = path.join(root, file);
      if (language === "rust") {
        const resolved = yield* resolveRust(absolute, binding);
        if (resolved !== undefined && binding.imported === "*" && query !== undefined) {
          const source = yield* readSource(root, resolved);
          if (
            source === undefined ||
            !Array.from(
              maskNonCode("rust", source).matchAll(
                /\bpub\s+(?:(?:async|unsafe|const)\s+)*(?:fn|struct|enum|union|trait|type|const|static|mod)\s+(\w+)/g,
              ),
            ).some((match) => match[1] === query)
          )
            return undefined;
        }
        return resolved === undefined
          ? undefined
          : {
              file: toRelativePosix(resolved),
              name: binding.imported,
            };
      }
      if (!isWorkspaceModuleSpecifier(binding.source)) return undefined;
      const target = yield* resolveTs(absolute, binding.source);
      if (target === undefined) return undefined;
      const wildcard = binding.local === "*" && binding.imported === "*";
      const name = wildcard ? query : binding.imported;
      const final = name === undefined ? undefined : yield* trace(target, name, wildcard);
      if (wildcard && query !== undefined && final === undefined) return undefined;
      return {
        file: toRelativePosix(final?.file ?? target),
        name: final?.name ?? binding.imported,
      };
    }),
  };
});

interface CompilerDiagnostic {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly severity: string;
  readonly code?: string;
  readonly message: string;
}

export interface WorkspaceDiagnostics {
  readonly entries: ReadonlyArray<CompilerDiagnostic>;
  readonly total: number;
  readonly truncated: boolean;
  readonly statuses: ReadonlyArray<string>;
}

const linesOfOutput = (output: string): string[] =>
  normalizeUtf8ProcessOutput(output)
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/);

export const parseTypeScriptDiagnostics = (output: string): CompilerDiagnostic[] =>
  linesOfOutput(output).flatMap((line) => {
    const match =
      /^(.*)\((\d+),(\d+)\):\s+(error|warning|message|suggestion)\s+(TS\d+):\s*(.*)$/.exec(line) ??
      /^(.*):(\d+):(\d+)\s*-?\s*(error|warning|message|suggestion)\s+(TS\d+):\s*(.*)$/.exec(line);
    if (match === null) return [];
    return [
      {
        file: match[1]!,
        line: Number(match[2]),
        column: Number(match[3]),
        severity: match[4]!,
        code: match[5]!,
        message: match[6]!.trim(),
      },
    ];
  });

export const parseCargoDiagnostics = (output: string): CompilerDiagnostic[] =>
  linesOfOutput(output).flatMap((line) => {
    const event = jsonObject(parseJson(line));
    if (event?.reason !== "compiler-message") return [];
    const message = jsonObject(event.message);
    if (
      message === undefined ||
      typeof message.message !== "string" ||
      typeof message.level !== "string" ||
      !Array.isArray(message.spans)
    )
      return [];
    const text = message.message;
    const severity = message.level;
    const code = jsonObject(message.code)?.code;
    return message.spans.flatMap((value) => {
      const span = jsonObject(value);
      if (
        span?.is_primary !== true ||
        typeof span.file_name !== "string" ||
        typeof span.line_start !== "number" ||
        typeof span.column_start !== "number"
      )
        return [];
      return [
        {
          file: span.file_name,
          line: span.line_start,
          column: span.column_start,
          severity,
          ...(typeof code === "string" ? { code } : {}),
          message: text.replace(/\s+/g, " ").trim(),
        },
      ];
    });
  });

type Compiler = "effect-tsgo" | "cargo";

type DiagnosticTarget = {
  readonly directory: string;
  readonly outputBase: string;
} & (
  | { readonly compiler: "effect-tsgo" }
  | { readonly compiler: "cargo"; readonly packageName: string }
);

const MAX_DIAGNOSTIC_PACKAGES = 3;
const MAX_DIAGNOSTICS = 25;
const MAX_DIAGNOSTIC_OUTPUT = 256 * 1024;
const DIAGNOSTIC_TIMEOUT_MS = 25_000;
const diagnosticProcesses = Semaphore.makeUnsafe(2);

export const collectWorkspaceDiagnostics = Effect.fn("WorkspaceSymbols.collectDiagnostics")(
  function* (input: {
    readonly root: string;
    readonly relative: string;
    readonly targetIsFile: boolean;
    readonly readOnlyCaller?: boolean;
    readonly matchedFiles: ReadonlyArray<string> | undefined;
    readonly sourceFiles: ReadonlyArray<string>;
  }) {
    const { root, relative, targetIsFile, matchedFiles, sourceFiles } = input;
    const readOnlyCaller = input.readOnlyCaller === true;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const vcs = yield* VcsProcess.VcsProcess;
    const targets: DiagnosticTarget[] = [];
    const statuses: string[] = [];
    const cargoRoots = new Map<string, string>();
    const owners = new Map<string, DiagnosticTarget | undefined>();

    const findOwner = Effect.fn("WorkspaceSymbols.findDiagnosticOwner")(function* (
      directory: string,
      compiler: Compiler,
    ) {
      const visited: string[] = [];
      let owner: DiagnosticTarget | undefined;
      let current = directory;
      while (inside(path, root, current)) {
        const key = `${compiler}\0${current}`;
        if (owners.has(key)) {
          owner = owners.get(key);
          break;
        }
        visited.push(key);
        if (compiler === "effect-tsgo") {
          const config = yield* readSource(root, path.join(current, "tsconfig.json"), true);
          if (config !== undefined) {
            owner = { compiler, directory: current, outputBase: current };
            break;
          }
        } else {
          const manifest = yield* readSource(root, path.join(current, "Cargo.toml"), true);
          const packageName = cargoKey(manifest?.match(CARGO_PACKAGE)?.[1], "name");
          if (packageName !== undefined && /^[A-Za-z0-9_-]+$/.test(packageName)) {
            let workspace = cargoRoots.get(current);
            if (workspace === undefined) {
              let parent = current;
              while (inside(path, root, parent)) {
                const cargo = yield* readSource(root, path.join(parent, "Cargo.toml"), true);
                if (cargo !== undefined && CARGO_WORKSPACE.test(cargo)) {
                  workspace = parent;
                  break;
                }
                if (parent === root) break;
                parent = path.dirname(parent);
              }
              cargoRoots.set(current, workspace ?? current);
            }
            owner = { compiler, directory: current, outputBase: workspace ?? current, packageName };
            break;
          }
        }
        if (current === root) break;
        current = path.dirname(current);
      }
      for (const key of visited) owners.set(key, owner);
      return owner;
    });

    const addTarget = (target: DiagnosticTarget | undefined) => {
      if (
        target === undefined ||
        targets.some(
          (entry) => entry.compiler === target.compiler && entry.directory === target.directory,
        )
      )
        return false;
      if (targets.length === MAX_DIAGNOSTIC_PACKAGES) return true;
      targets.push(target);
      return false;
    };

    if (matchedFiles === undefined && !targetIsFile) {
      for (const compiler of ["effect-tsgo", "cargo"] as const) {
        addTarget(yield* findOwner(path.join(root, relative), compiler));
      }
    }
    for (const file of matchedFiles ?? sourceFiles) {
      const compiler = /\.rs$/.test(file)
        ? "cargo"
        : /\.[cm]?tsx?$/.test(file)
          ? "effect-tsgo"
          : undefined;
      if (
        compiler !== undefined &&
        addTarget(yield* findOwner(path.dirname(path.join(root, file)), compiler))
      ) {
        statuses.push(`Only the first ${MAX_DIAGNOSTIC_PACKAGES} owning packages were checked.`);
        break;
      }
    }

    const trustedTsgo = Effect.fn("WorkspaceSymbols.trustedTsgo")(function* () {
      const basename = path.sep === "\\" ? "effect-tsgo.cmd" : "effect-tsgo";
      let current = yield* path.fromFileUrl(new URL(".", import.meta.url));
      while (true) {
        const bin = path.join(current, "node_modules", ".bin", basename);
        if (yield* fs.exists(bin).pipe(Effect.orElseSucceed(() => false))) return bin;
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
      return "effect-tsgo";
    });

    const localTsgo = Effect.fn("WorkspaceSymbols.localTsgo")(function* (directory: string) {
      const basename = path.sep === "\\" ? "effect-tsgo.cmd" : "effect-tsgo";
      let current = directory;
      while (inside(path, root, current)) {
        const bin = path.join(current, "node_modules", ".bin", basename);
        // Package-manager shims may be symlinks into the configured dependency store.
        if (yield* fs.exists(bin).pipe(Effect.orElseSucceed(() => false))) return bin;
        if (current === root) break;
        current = path.dirname(current);
      }
      return "effect-tsgo";
    });

    const entries = new Map<string, CompilerDiagnostic>();
    const matching = matchedFiles === undefined ? undefined : new Set(matchedFiles);
    let outputTruncated = false;
    if (targets.length === 0)
      statuses.push("No owning tsconfig.json or Cargo package found in scope.");
    for (const target of targets) {
      const { compiler, directory, outputBase } = target;
      const packageLabel = path.relative(root, directory).split(path.sep).join("/") || ".";
      // Cargo can execute build scripts and proc-macros even when artifacts go into a temp directory.
      if (compiler === "cargo" && readOnlyCaller) {
        statuses.push(`${packageLabel}: Cargo diagnostics are unavailable for read-only callers.`);
        continue;
      }
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const temp = yield* fs.makeTempDirectoryScoped({ prefix: "ec-ws-diagnostics-" });
          const command =
            compiler === "cargo"
              ? "cargo"
              : readOnlyCaller
                ? yield* trustedTsgo()
                : yield* localTsgo(directory);
          const spawnCwd = compiler === "effect-tsgo" && readOnlyCaller ? temp : undefined;
          const args =
            target.compiler === "cargo"
              ? [
                  "check",
                  "--message-format=json",
                  "--frozen",
                  `--package=${target.packageName}`,
                  "--jobs",
                  "2",
                  "--target-dir",
                  temp,
                ]
              : [
                  "tsrs",
                  ...(readOnlyCaller ? ["-p", path.join(directory, "tsconfig.json")] : []),
                  "--noEmit",
                  "--pretty",
                  "false",
                  "--incremental",
                  "--tsBuildInfoFile",
                  path.join(temp, "diagnostics.tsbuildinfo"),
                ];
          const output = yield* vcs.run({
            operation: "WorkspaceSymbols.diagnostics",
            command,
            args,
            cwd: directory,
            ...(spawnCwd === undefined ? {} : { spawnCwd }),
            env: {
              ...withUtf8ProcessEnv(),
              NoDefaultCurrentDirectoryInExePath: "1",
            },
            allowNonZeroExit: true,
            timeoutMs: DIAGNOSTIC_TIMEOUT_MS,
            maxOutputBytes: MAX_DIAGNOSTIC_OUTPUT,
            concurrency: { key: `workspace-diagnostics:${directory}`, limit: 1 },
          });
          return { kind: "output", output, spawnCwd } as const;
        }),
      ).pipe(
        Effect.catchTags({
          VcsProcessTimeoutError: () => Effect.succeed({ kind: "timeout" } as const),
        }),
        Effect.orElseSucceed(() => ({ kind: "unavailable" }) as const),
        diagnosticProcesses.withPermits(1),
        Effect.timeoutOrElse({
          duration: DIAGNOSTIC_TIMEOUT_MS,
          orElse: () => Effect.succeed({ kind: "timeout" } as const),
        }),
      );
      if (result.kind !== "output") {
        statuses.push(
          `${packageLabel}: ${compiler} ${result.kind === "timeout" ? "timed out." : "unavailable."}`,
        );
        continue;
      }
      const { output, spawnCwd } = result;
      const parser = compiler === "cargo" ? parseCargoDiagnostics : parseTypeScriptDiagnostics;
      const completeOutput = (text: string, truncated: boolean) =>
        truncated ? text.slice(0, Math.max(0, text.lastIndexOf("\n"))) : text;
      const diagnostics = [
        ...parser(completeOutput(output.stdout, output.stdoutTruncated)),
        ...parser(completeOutput(output.stderr, output.stderrTruncated)),
      ];
      if (output.stdoutTruncated || output.stderrTruncated) {
        outputTruncated = true;
        statuses.push(`${packageLabel}: ${compiler} output truncated; total is a lower bound.`);
      } else if (output.exitCode !== 0 && diagnostics.length === 0) {
        statuses.push(
          `${packageLabel}: ${compiler} exited with code ${output.exitCode} without file diagnostics.`,
        );
      }
      for (const item of diagnostics) {
        const normalizedFile = item.file.replaceAll("\\", "/");
        const fromSpawn =
          spawnCwd === undefined ? undefined : path.resolve(spawnCwd, normalizedFile);
        const absolute =
          fromSpawn !== undefined && inside(path, root, fromSpawn)
            ? fromSpawn
            : path.resolve(outputBase, normalizedFile);
        if (!inside(path, root, absolute)) continue;
        const file = path.relative(root, absolute).split(path.sep).join("/");
        if (
          relative !== "" &&
          file !== relative &&
          (targetIsFile || !file.startsWith(`${relative}/`))
        )
          continue;
        if (matching !== undefined && !matching.has(file)) continue;
        const entry = { ...item, file };
        const key = [file, item.line, item.column, item.severity, item.code, item.message].join(
          "\0",
        );
        entries.set(key, entry);
      }
    }
    const sorted = [...entries.values()].sort(
      (left, right) =>
        left.file.localeCompare(right.file) ||
        left.line - right.line ||
        left.column - right.column ||
        (left.code ?? left.severity).localeCompare(right.code ?? right.severity) ||
        left.message.localeCompare(right.message),
    );
    return {
      entries: sorted.slice(0, MAX_DIAGNOSTICS),
      total: sorted.length,
      truncated: outputTruncated || sorted.length > MAX_DIAGNOSTICS,
      statuses,
    } satisfies WorkspaceDiagnostics;
  },
);
