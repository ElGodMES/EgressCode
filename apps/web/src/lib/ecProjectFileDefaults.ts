import {
  EC_PROJECT_FILE_NAME,
  type EnvironmentId,
  type EcProjectFile,
} from "@egresscode/contracts";
import { parseEcProjectFile } from "@egresscode/shared/ecProjectFile";
import { executeAtomQuery } from "@egresscode/client-runtime/state/runtime";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export async function readEcProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<EcProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, EC_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false },
  );
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    EC_PROJECT_FILE_NAME,
    result._tag === "Success" ? result.value : null,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseEcProjectFile(data.contents);
}
