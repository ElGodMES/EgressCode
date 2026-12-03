export interface ReferenceRepo {
  readonly id: string;
  readonly prefix: string;
  readonly repository: string;
  readonly pinnedVersion: string;
  readonly commit: string;
  readonly versionSourcePath: string;
  readonly packageVersionPath: ReadonlyArray<string>;
  readonly versionTagPrefix: string;
}

export const referenceRepos: ReadonlyArray<ReferenceRepo> = [
  {
    id: "effect",
    prefix: ".repos/effect",
    repository: "https://github.com/Effect-TS/effect.git",
    pinnedVersion: "4.1.5",
    commit: "e3aca1f1484e623cee09b7f3fa18d6ff5d66c0e8",
    versionSourcePath: "pnpm-workspace.yaml",
    packageVersionPath: ["catalog", "effect"],
    versionTagPrefix: "effect@",
  },
  {
    id: "alchemy-effect",
    prefix: ".repos/alchemy-effect",
    repository: "https://github.com/alchemy-run/alchemy-effect.git",
    pinnedVersion: "2.0.0-beta.85",
    commit: "d0b4a3326718309793459160e94b35abee517b23",
    versionSourcePath: "pnpm-workspace.yaml",
    packageVersionPath: ["catalog", "alchemy"],
    versionTagPrefix: "v",
  },
];
