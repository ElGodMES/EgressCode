import { createMcpServersEnvironmentAtoms } from "@egresscode/client-runtime/state/mcp-servers";

import { connectionAtomRuntime } from "../connection/runtime";

export const mcpServersEnvironment = createMcpServersEnvironmentAtoms(connectionAtomRuntime);
