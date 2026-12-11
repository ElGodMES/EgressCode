import { createSurfaceViewEnvironmentAtoms } from "@egresscode/client-runtime/state/surfaceView";

import { connectionAtomRuntime } from "../connection/runtime";

export const surfaceViewEnvironment = createSurfaceViewEnvironmentAtoms(connectionAtomRuntime);
