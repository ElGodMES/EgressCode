import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  normalizeUtf8ProcessOutput,
  resolveSpawnCommand,
  withUtf8ProcessEnv,
} from "@egresscode/shared/shell";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class ScenarioError extends Schema.TaggedError<ScenarioError>()("ScenarioError", {
  message: Schema.String,
}) {}

interface RunOptions {
  readonly cwd?: string;
  /** Replaces the inherited environment when given. */
  readonly env?: NodeJS.ProcessEnv;
  /** Exit codes that are answers, not failures. Defaults to 0 only. */
  readonly allowExit?: ReadonlyArray<number>;
  /** Prints the command's output to stderr as it arrives, keeping stdout for results. */
  readonly echo?: boolean;
  readonly timeoutMs?: number;
}

function concatBytes(chunks: Iterable<Uint8Array>): Uint8Array {
  const list = Array.from(chunks);
  if (list.length === 0) return new Uint8Array(0);
  if (list.length === 1) return list[0]!;
  let total = 0;
  for (const chunk of list) {
    total += chunk.byteLength;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of list) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

const commandName = (program: string) => program.split(/[\\/]/).at(-1);

function diagnostic(output: string) {
  return output
    .replace(/https?:\/\/[^\s"'<>]+/gi, "<url>")
    .replace(
      /\b(?:bearer|[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*\s*[:=])\s*\S+/gi,
      "<credential>",
    )
    .slice(-600);
}

// Called within scenario.run's span.
const collect = Effect.fnUntraced(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  echo: boolean,
) {
  if (!echo) {
    const chunks = yield* Stream.runCollect(stream);
    return normalizeUtf8ProcessOutput(concatBytes(chunks));
  }
  const chunks: Array<Uint8Array> = [];
  yield* stream.pipe(
    Stream.tap((chunk) =>
      Effect.sync(() => {
        chunks.push(chunk);
      }),
    ),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => Console.error(diagnostic(normalizeUtf8ProcessOutput(line)))),
  );
  return normalizeUtf8ProcessOutput(concatBytes(chunks));
});

/** Runs a command to its end and returns what it printed. */
export const run = Effect.fn("scenario.run")(
  function* (program: string, args: ReadonlyArray<string>, options: RunOptions = {}) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const effectiveEnv = withUtf8ProcessEnv(options.env ?? (yield* HostProcess.Environment));
    const spawnCommand = yield* resolveSpawnCommand(program, args, {
      cwd: options.cwd,
      env: effectiveEnv,
      extendEnv: false,
    });
    const child = yield* spawner.spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: effectiveEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collect(child.stdout, options.echo === true),
        collect(child.stderr, options.echo === true),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (!(options.allowExit ?? [0]).includes(exitCode)) {
      return yield* new ScenarioError({
        message: `${commandName(program)} exited with ${exitCode}: ${diagnostic(stderr.trim())}`,
      });
    }
    return { stdout, stderr, exitCode: Number(exitCode) };
  },
  (effect, program, _args, options?: RunOptions) => {
    const scoped = Effect.scoped(effect);
    const timeoutMs = options?.timeoutMs;
    return timeoutMs === undefined
      ? scoped
      : scoped.pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              new ScenarioError({
                message: `${commandName(program)} timed out after ${timeoutMs} ms`,
              }),
          }),
        );
  },
  Effect.mapError((error) =>
    error._tag === "ScenarioError"
      ? error
      : new ScenarioError({ message: diagnostic(String(error)) }),
  ),
);
