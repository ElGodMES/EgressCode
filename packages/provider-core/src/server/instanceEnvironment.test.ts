import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as HostProcess from "@egresscode/shared/HostProcess";

import {
  mergeProviderInstanceEnvironment,
  mergeSourceControlAgentEnvironment,
} from "./instanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([
    { value: "~/.account", tail: ".account" },
    { value: "~\\.account\\work", tail: ".account\\work" },
  ])("expands configured provider homes set to $value", ({ value, tail }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseEnv = {
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      };
      const environment = yield* mergeProviderInstanceEnvironment(
        [
          { name: "CODEX_HOME", value, sensitive: false },
          { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
          { name: "GROK_HOME", value, sensitive: false },
          { name: "CUSTOM_VALUE", value, sensitive: false },
        ],
        baseEnv,
      );

      expect(environment).toEqual({
        CODEX_HOME: path.join("/home/ada", tail),
        CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
        GROK_HOME: path.join("/home/ada", tail),
        CUSTOM_VALUE: value,
      });
      expect(baseEnv).toEqual({
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("leaves inherited provider homes unchanged", () =>
    Effect.gen(function* () {
      const baseEnv = { CODEX_HOME: "~/.codex", CLAUDE_CONFIG_DIR: "~\\.claude" };

      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "CUSTOM_VALUE", value: "~/.custom", sensitive: false }],
          baseEnv,
        ),
      ).toEqual({ ...baseEnv, CUSTOM_VALUE: "~/.custom" });
    }),
  );

  it.effect("overrides inherited environment values and preserves empty strings", () =>
    Effect.gen(function* () {
      expect(
        yield* mergeProviderInstanceEnvironment(
          [
            { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
            { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
            {
              name: "OPENAI_API_KEY",
              value: {
                provider: SecretProviderId.make("personal"),
                reference: "op://Private/OpenAI/credential",
              },
              sensitive: true,
            },
          ],
          { ANTHROPIC_API_KEY: "inherited", OPENAI_API_KEY: "inherited", PATH: "/bin" },
        ),
      ).toMatchObject({
        OPENROUTER_API_KEY: "sk-or-test",
        ANTHROPIC_API_KEY: "",
        OPENAI_API_KEY: "inherited",
        PATH: "/bin",
      });
    }),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          [
            { name: "Https_Proxy", value: "http://gateway", sensitive: false },
            { name: "APPDATA", value: "C:\\Users\\Work\\AppData\\Roaming", sensitive: false },
          ],
          {
            HTTPS_PROXY: "http://mine",
            AppData: "C:\\Users\\Host\\AppData\\Roaming",
            PATH: "/bin",
          },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ CODEX_HOME: path.join("/home/ada", "corp") });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({
        HTTPS_PROXY: "http://gateway",
        APPDATA: "C:\\Users\\Work\\AppData\\Roaming",
        PATH: "/bin",
      });
      expect(yield* merge("linux")).toEqual({
        HTTPS_PROXY: "http://mine",
        Https_Proxy: "http://gateway",
        AppData: "C:\\Users\\Host\\AppData\\Roaming",
        APPDATA: "C:\\Users\\Work\\AppData\\Roaming",
        PATH: "/bin",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("mergeSourceControlAgentEnvironment", () => {
  it("returns baseEnv untouched when empty or undefined", () => {
    const baseEnv = { PATH: "/bin" };
    expect(mergeSourceControlAgentEnvironment(baseEnv, undefined, "linux")).toBe(baseEnv);
    expect(mergeSourceControlAgentEnvironment(baseEnv, {}, "linux")).toBe(baseEnv);
  });

  it("injects redacted values into a cloned env without mutating baseEnv", () => {
    const secret = "synthetic-gh-token";
    const baseEnv = { PATH: "/bin" };
    const merged = mergeSourceControlAgentEnvironment(
      baseEnv,
      { GH_TOKEN: Redacted.make(secret) },
      "linux",
    );
    expect(merged).toEqual({ PATH: "/bin", GH_TOKEN: secret });
    expect(baseEnv).toEqual({ PATH: "/bin" });
  });

  it("preserves host or provider GH_TOKEN and GITHUB_TOKEN without shadowing", () => {
    const withGhToken = { GH_TOKEN: "provider-gh-token", PATH: "/bin" };
    expect(
      mergeSourceControlAgentEnvironment(
        withGhToken,
        { GH_TOKEN: Redacted.make("chosen-login-token") },
        "linux",
      ),
    ).toBe(withGhToken);

    const withGithubToken = { GITHUB_TOKEN: "provider-github-token", PATH: "/bin" };
    expect(
      mergeSourceControlAgentEnvironment(
        withGithubToken,
        { GH_TOKEN: Redacted.make("chosen-login-token") },
        "linux",
      ),
    ).toBe(withGithubToken);
  });

  it("checks token precedence case-insensitively on Windows only", () => {
    const winLowerGh = { gh_token: "host-win-token", PATH: "C:\\bin" };
    expect(
      mergeSourceControlAgentEnvironment(
        winLowerGh,
        { GH_TOKEN: Redacted.make("chosen-login-token") },
        "win32",
      ),
    ).toBe(winLowerGh);

    const winMixedGithub = { GitHub_Token: "host-win-github-token", PATH: "C:\\bin" };
    expect(
      mergeSourceControlAgentEnvironment(
        winMixedGithub,
        { GH_TOKEN: Redacted.make("chosen-login-token") },
        "win32",
      ),
    ).toBe(winMixedGithub);

    const posixLowerGh = { gh_token: "unrelated-lower", PATH: "/bin" };
    expect(
      mergeSourceControlAgentEnvironment(
        posixLowerGh,
        { GH_TOKEN: Redacted.make("chosen-login-token") },
        "linux",
      ),
    ).toEqual({ gh_token: "unrelated-lower", PATH: "/bin", GH_TOKEN: "chosen-login-token" });
  });

  it("skips blank redacted values and existing non-token keys", () => {
    const baseEnv = { PATH: "/bin", GH_HOST: "github.example.com" };
    expect(
      mergeSourceControlAgentEnvironment(
        baseEnv,
        {
          GH_TOKEN: Redacted.make("   "),
          GH_HOST: Redacted.make("github.com"),
        },
        "linux",
      ),
    ).toBe(baseEnv);
  });
});
