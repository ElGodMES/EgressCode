import {
  EC_PROJECT_FILE_NAME,
  type EnvironmentId,
  type EcProjectFile,
  type EcProjectFileScript,
} from "@egresscode/contracts";
import { parseEcProjectFile } from "@egresscode/shared/ecProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<EcProjectFileScript> = [];

export interface EcProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: EcProjectFile | null;
  scripts: ReadonlyArray<EcProjectFileScript>;
}

export function useEcProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): EcProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", EC_PROJECT_FILE_NAME, cwd !== null);
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
    } as const;
  }
  const file = parseEcProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS } as const;
}

export function useEcProjectFileScripts(
  environmentId: EnvironmentId,
  cwd: string | null,
): ReadonlyArray<EcProjectFileScript> {
  return useEcProjectFileState(environmentId, cwd).scripts;
}
