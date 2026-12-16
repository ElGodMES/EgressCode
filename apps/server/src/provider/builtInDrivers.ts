import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@egresscode/provider-acp-registry/server";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CursorDriver, type CursorDriverEnv } from "@egresscode/provider-cursor/server";
import { FxDriver, type FxDriverEnv } from "@egresscode/provider-fx/server";
import { GeminiDriver, type GeminiDriverEnv } from "./Drivers/GeminiDriver.ts";
import { GrokDriver, type GrokDriverEnv } from "@egresscode/provider-grok/server";
import { OpenAIDriver, type OpenAIDriverEnv } from "@egresscode/provider-openai/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@egresscode/provider-opencode/server";
import { MuseDriver, type MuseDriverEnv } from "@egresscode/provider-muse/server";
import { PiDriver, type PiDriverEnv } from "@egresscode/provider-pi/server";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@egresscode/provider-core/server/driver";
import { KiroDriver, type KiroDriverEnv } from "@egresscode/provider-kiro/server";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CursorDriverEnv
  | FxDriverEnv
  | GeminiDriverEnv
  | GrokDriverEnv
  | KiroDriverEnv
  | OpenAIDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  CursorDriver,
  GrokDriver,
  FxDriver,
  OpenAIDriver,
  GeminiDriver,
  OpenCodeDriver,
  AntigravityDriver,
  KiroDriver,
  PiDriver,
  MuseDriver,
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof GrokDriver>
  | ProviderUsageReaderEnv<typeof OpenAIDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>
  | ProviderUsageReaderEnv<typeof AcpRegistryDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  GrokDriver,
  OpenAIDriver,
  PiDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
  CursorDriver,
  AcpRegistryDriver,
];
