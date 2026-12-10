import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromYaml } from "@egresscode/shared/schemaYaml";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const repoPath = (file: string) =>
  Effect.flatMap(Path.Path, (path) => path.fromFileUrl(new URL(`../${file}`, import.meta.url)));
const read = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return (yield* fs.readFileString(yield* repoPath(file))).replaceAll("\r\n", "\n");
  });
const workflow = (name: string) => read(`.github/workflows/${name}.yml`);
const step = Schema.Struct({
  name: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const steps = Schema.Struct({ steps: Schema.Array(step) });
const decodeLocalBuild = Schema.decodeEffect(fromYaml(Schema.Struct({ runs: steps })));
const decodeForkPreview = Schema.decodeEffect(
  fromYaml(Schema.Struct({ jobs: Schema.Struct({ "ios-build": steps }) })),
);

it.layer(NodeServices.layer)("iPhone delivery workflows", (it) => {
  it.effect.each([
    ["mobile-dev-client", /ensure ios --prepare/],
    ["mobile-eas-preview", /eas update .*--platform ios/],
    ["mobile-eas-preview-fork", /eas upload --platform ios/],
    ["mobile-eas-production", /eas submit --platform ios/],
    ["mobile-fingerprint-check", /fingerprint:generate --platform ios/],
    ["mobile-fingerprint-label", /fingerprint-result/],
    ["mobile-showcase-screenshots", /screenshots:mobile --platform ios/],
    ["release", /files: \$\{\{ steps\.release_files\.outputs\.files \}\}/],
  ] as const)("%s keeps its delivery step without selecting Android", ([name, delivery]) =>
    Effect.gen(function* () {
      const source = yield* workflow(name);
      expect(source).toMatch(delivery);
      expect(source).not.toMatch(/android|\.apk\b|\.aab\b|inputs\.abi/i);
    }),
  );

  it.effect("runs the composite EAS build only for iOS", () =>
    Effect.gen(function* () {
      const source = yield* read(".github/actions/eas-local-build/action.yml");
      const { runs } = yield* decodeLocalBuild(source);
      const buildCommands = runs.steps.flatMap(({ run }) =>
        (run ?? "")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => /^eas build\s/.test(line)),
      );
      expect(buildCommands).toHaveLength(1);
      expect(buildCommands[0]).toMatch(/\s--platform ios(?:\s|$)/);
      expect(source).not.toMatch(/android|\.apk\b|\.aab\b|inputs\.abi/i);
    }),
  );

  it.effect("keeps only Apple build and submit profiles", () =>
    Effect.gen(function* () {
      const source = yield* read("apps/mobile/eas.json");
      expect(source).toMatch(/"simulator": true/);
      expect(source).toMatch(/"ascAppId":/);
      expect(source).not.toMatch(/"android":/);
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(yield* repoPath(".github/workflows/mobile-android-apk.yml"))).toBe(
        false,
      );
    }),
  );

  it.effect("pins the maintainer-reviewed fork commit and keeps its build isolated", () =>
    Effect.gen(function* () {
      const source = yield* workflow("mobile-eas-preview-fork");
      expect(source).toMatch(/pull_request_target:\s+types: \[labeled\]/);
      expect(source).toMatch(
        /github\.event\.pull_request\.head\.repo\.full_name != github\.repository/,
      );
      expect(source).toMatch(/steps\.consume\.outputs\.consumed == 'true'/);
      expect(source).toMatch(/ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
      expect(source).toMatch(/uses: \.\/\.trusted\/\.github\/actions\/drop-checkout-credentials/);
      expect(source).not.toMatch(/secrets\.EXPO_TOKEN|git push/);
      const { jobs } = yield* decodeForkPreview(source);
      const build = jobs["ios-build"].steps.find(({ name }) => name === "Build");
      expect(build?.uses).toBe("./.trusted/.github/actions/eas-local-build");
      expect(build?.with).toMatchObject({
        "expo-token": "${{ secrets.EXPO_PREVIEW_TOKEN }}",
        cache: "false",
      });
    }),
  );
});
