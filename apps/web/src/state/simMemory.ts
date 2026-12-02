import {
  createSimMemoryEnvironmentAtoms,
  type SimMemoryListTarget,
} from "@egresscode/client-runtime/state/sim-memory";

import { connectionAtomRuntime } from "../connection/runtime";

export type { SimMemoryListTarget };

export const simMemoryEnvironment = createSimMemoryEnvironmentAtoms(connectionAtomRuntime);
