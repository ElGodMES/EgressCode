import { MessageId, ThreadId } from "@egresscode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../config.ts";
import { formatBotEtIso } from "./botThreadApi.ts";

export const BotPostAuditLine = Schema.Struct({
  botName: Schema.String,
  recordedAt: Schema.String,
  threadId: ThreadId,
  messageId: MessageId,
  textLength: Schema.Number,
});
export type BotPostAuditLine = typeof BotPostAuditLine.Type;

export class BotPostAudit extends Context.Service<
  BotPostAudit,
  {
    readonly append: (input: {
      readonly botName: string;
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly textLength: number;
    }) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly readLines: () => Effect.Effect<ReadonlyArray<BotPostAuditLine>>;
    readonly reload: () => Effect.Effect<void, PlatformError.PlatformError | Schema.SchemaError>;
  }
>()("ec/auth/BotPostAudit") {}

const decodeLine = Schema.decodeUnknownSync(BotPostAuditLine);
const decodeStoredLine = Schema.decodeUnknownEffect(Schema.fromJsonString(BotPostAuditLine));

const serializeLine = (line: BotPostAuditLine) =>
  JSON.stringify({
    botName: line.botName,
    recordedAt: line.recordedAt,
    threadId: line.threadId,
    messageId: line.messageId,
    textLength: line.textLength,
  });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const storePath = path.join(config.stateDir, "bot-post-audit.jsonl");
  const linesRef = yield* SynchronizedRef.make<ReadonlyArray<BotPostAuditLine>>([]);

  const load = Effect.fn("BotPostAudit.load")(function* () {
    const exists = yield* fileSystem.exists(storePath);
    if (!exists) {
      yield* SynchronizedRef.set(linesRef, []);
      return;
    }
    const contents = yield* fileSystem.readFileString(storePath);
    const lines = yield* Effect.forEach(
      contents
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
      (line) => decodeStoredLine(line),
    );
    yield* SynchronizedRef.set(linesRef, lines);
  });

  yield* load();

  const append = Effect.fn("BotPostAudit.append")(function* (input: {
    readonly botName: string;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly textLength: number;
  }) {
    const now = yield* DateTime.now;
    const recordedAt = formatBotEtIso(DateTime.toUtc(now));
    const line = decodeLine({
      botName: input.botName,
      recordedAt,
      threadId: input.threadId,
      messageId: input.messageId,
      textLength: input.textLength,
    });
    yield* fileSystem.writeFileString(storePath, `${serializeLine(line)}\n`, { flag: "a" });
    yield* SynchronizedRef.update(linesRef, (existing) => [...existing, line]);
  });

  const readLines = Effect.fn("BotPostAudit.readLines")(function* () {
    return yield* SynchronizedRef.get(linesRef);
  });

  return BotPostAudit.of({
    append,
    readLines,
    reload: load,
  });
});

export const layer = Layer.effect(BotPostAudit, make);
