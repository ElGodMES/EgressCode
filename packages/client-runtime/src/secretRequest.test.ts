import {
  SecretProviderId,
  SecretProviderKind,
  SecretRequestError,
  ThreadId,
  TurnItemId,
} from "@egresscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  detectPastedSecret,
  detectPastedSecrets,
  pastedSecretReference,
  pastedSecretReferenceFiles,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestSources,
} from "./secretRequest.ts";

describe("secretRequestDisplay", () => {
  it("never offers the form for a request inherited from another thread", () => {
    expect(secretRequestDisplay({ secretStatus: "pending" }, "inherited")).toEqual({
      kind: "pending-elsewhere",
      label: "Waiting for an answer in the original thread",
    });
    expect(secretRequestDisplay({ secretStatus: "saved" }, "inherited")).toMatchObject({
      outcome: "saved",
    });
  });
});

describe("secretRequestPrivacyNote", () => {
  it("does not promise to hide a value that the agent's commands can read", () => {
    expect(secretRequestPrivacyNote({})).toBe("Stored securely, never shown to the agent");
    expect(secretRequestPrivacyNote({ delivery: "file" })).not.toContain("never shown");
  });
});

describe("secretRequestLink", () => {
  it.each([
    [
      "Open this link and sign in: https://a.dev/x?s=1. Then paste the code.",
      "https://a.dev/x?s=1",
    ],
    ["Open [https://a.dev/x?s=1](https://a.dev/x?s=1) and sign in.", "https://a.dev/x?s=1"],
    ["Sign in [here](https://a.dev/login?state=abc(def)).", "https://a.dev/login?state=abc(def)"],
    ["Sign in at https://a.dev/login?state=abc(def).", "https://a.dev/login?state=abc(def)"],
    ["(Sign in at https://a.dev/login.)", "https://a.dev/login"],
    ["Open **https://a.dev/x?s=1** and sign in.", "https://a.dev/x?s=1"],
    ["Open https://a.dev/x?state=u7o_ and sign in.", "https://a.dev/x?state=u7o_"],
    ["**Sign in at https://a.dev/device**", "https://a.dev/device"],
    ["_Open https://a.dev/device_.", "https://a.dev/device"],
    ["_https://a.dev/x?state=u7o_&client_id=cli_", "https://a.dev/x?state=u7o_&client_id=cli"],
    ["Use client_id acme at https://a.dev/x?state=u7o_", "https://a.dev/x?state=u7o_"],
    ["_Sign in_ at https://a.dev/x?state=u7o_", "https://a.dev/x?state=u7o_"],
    ["_Required_: Open https://a.dev/x?state=u7o_", "https://a.dev/x?state=u7o_"],
    ["(**https://a.dev/login**)", "https://a.dev/login"],
    ["Open ***https://a.dev/device***", "https://a.dev/device"],
    ["Open **_https://a.dev/device_**", "https://a.dev/device"],
    [
      "Open [https://a.dev/x?s=u7o_](https://a.dev/x?s=u7o_) and sign in.",
      "https://a.dev/x?s=u7o_",
    ],
    ["Open `https://a.dev/x?s=1.` and sign in.", "https://a.dev/x?s=1."],
    ["Open https://a.dev/x?s=1, then if needed https://a.dev/x?s=1 again.", "https://a.dev/x?s=1"],
    ["Open https://a.dev or https://b.dev.", undefined],
    ["Open https://a.dev (also written https://a.dev/).", "https://a.dev/"],
    ["Paste the code the CLI printed.", undefined],
  ])("finds the one link in a reason: %s", (reason, href) => {
    expect(secretRequestLink({ reason })?.href).toBe(href);
  });

  it("prefers the agent's url over a link in the reason", () => {
    expect(
      secretRequestLink({ url: "https://auth.acme.dev/a", reason: "See https://docs.acme.dev" })
        ?.host,
    ).toBe("auth.acme.dev");
  });
});

describe("secretRequestFailureMessage", () => {
  it("passes through server errors but hides anything that could echo the payload", () => {
    expect(
      secretRequestFailureMessage(new SecretRequestError({ reason: "already_answered" })),
    ).toBe("This secret request was already answered.");
    expect(secretRequestFailureMessage(new Error('Expected string, got "whsec_1"'))).toBe(
      "Could not answer the request. Try again.",
    );
    expect(secretRequestFailureMessage(undefined)).toBe("Could not answer the request. Try again.");
  });
});

describe("secretRequestSources", () => {
  const onePassword = SecretProviderId.make("1password");
  const providers = {
    [onePassword]: {
      kind: SecretProviderKind.make("one_password"),
      label: "1Password",
      config: { account: "my" },
    },
    [SecretProviderId.make("later")]: {
      kind: SecretProviderKind.make("from_a_newer_build"),
      label: "Later",
      config: {},
    },
  };

  it("offers configured providers only when the server accepts reference answers", () => {
    expect(secretRequestSources({ secretRequestReferences: true }, providers)).toMatchObject([
      { id: onePassword, label: "1Password" },
    ]);
    expect(secretRequestSources({}, providers)).toEqual([]);
    expect(secretRequestSources({ secretRequestReferences: true }, {})).toEqual([]);
  });

  it("answers with a reference only in the provider's syntax", () => {
    const [source] = secretRequestSources({ secretRequestReferences: true }, providers);
    if (source === undefined) throw new Error("expected a source");
    const item = { id: TurnItemId.make("item-1"), threadId: ThreadId.make("thread-1") };
    expect(
      secretRequestAnswerInput(item, {
        type: "reference",
        source,
        reference: " op://vault/item/field ",
      })?.answer,
    ).toEqual({
      type: "reference",
      reference: { provider: onePassword, reference: "op://vault/item/field" },
    });
    expect(
      secretRequestAnswerInput(item, { type: "reference", source, reference: "vault/item" }),
    ).toBeNull();
  });
});

describe("detectPastedSecret", () => {
  const hex = (length: number) => "0123456789abcdef".repeat(8).slice(0, length);
  const base62 = (length: number) => "aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zA".repeat(8).slice(0, length);
  const aiza = `AIza${base62(35)}`;

  it("names a known key shape", () => {
    const key = `sk-or-v1-${hex(64)}`;
    expect(detectPastedSecret(`${key}\n`)).toEqual({
      value: key,
      name: "OPENROUTER_API_KEY",
    });
    expect(detectPastedSecret(`ghp_${base62(36)}`)?.name).toBe("GITHUB_TOKEN");
    expect(detectPastedSecret(`sk-ant-api03-${base62(93)}AA`)?.name).toBe("ANTHROPIC_API_KEY");
    expect(detectPastedSecret(`sk-proj-${base62(74)}T3BlbkFJ${base62(74)}`)?.name).toBe(
      "OPENAI_API_KEY",
    );
    expect(detectPastedSecret(`hf_${"aBCdefGH".repeat(5).slice(0, 34)}`)?.name).toBe("HF_TOKEN");
    expect(detectPastedSecret(aiza)?.name).toBe("GOOGLE_API_KEY");
  });

  it("keeps the name of a single NAME=value line", () => {
    const key = `gsk_${base62(52)}`;
    expect(detectPastedSecret(`MY_GROQ="${key}"`)).toMatchObject({ value: key, name: "MY_GROQ" });
    expect(detectPastedSecret(`GOOGLE_API_KEY=${aiza}`)?.name).toBe("GOOGLE_API_KEY");
  });

  it("keeps duplicate keys in order and removes only detected lines from a mixed paste", () => {
    const key = `ghp_${base62(36)}`;
    const assignment = `export GITHUB_TOKEN = "${key}" # primary`;
    const second = `ghp_9${base62(35)}`;
    const publicLine = `VITE_KEY=${aiza}`;
    expect(
      detectPastedSecrets(`# config\r\n${assignment}\r\n${publicLine}\r\n${second}\r\nPORT=3000`),
    ).toEqual({
      secrets: [
        { name: "GITHUB_TOKEN", value: key, text: assignment },
        { name: "GITHUB_TOKEN", value: second, text: second },
      ],
      text: `# config\r\n${publicLine}\r\nPORT=3000`,
    });
  });

  it("leaves a NAME=value line alone when a build tool publishes that name", () => {
    for (const name of [
      "NEXT_PUBLIC_FIREBASE_API_KEY",
      "VITE_GOOGLE_MAPS_KEY",
      "EXPO_PUBLIC_KEY",
    ]) {
      expect(detectPastedSecret(`${name}=${aiza}`), name).toBeNull();
    }
  });

  it("preserves formatted thread links when stripping detected key lines", () => {
    const key = `ghp_${base62(36)}`;
    const plain = `See My Thread\n${key}\nDone`;
    const formatted = `See [My Thread](ec-thread://v2/env/thread-1)\n${key}\nDone`;
    expect(detectPastedSecrets(plain, formatted)).toEqual({
      secrets: [{ name: "GITHUB_TOKEN", value: key, text: key }],
      text: "See [My Thread](ec-thread://v2/env/thread-1)\nDone",
    });
  });

  it("round-trips saved pasted secret references", () => {
    const file = `/state/secrets/files/${"a".repeat(32)}`;
    const prompt = `Use ${pastedSecretReference("API_KEY", file)} and ${pastedSecretReference("OTHER", "/etc/hosts")}`;
    expect(pastedSecretReferenceFiles(prompt)).toEqual([
      {
        name: "API_KEY",
        file,
        start: 4,
        end: 4 + pastedSecretReference("API_KEY", file).length,
      },
    ]);
  });

  it("leaves prose, hashes, ids, links, code and unknown shapes alone", () => {
    for (const text of [
      "a7f3c9e1b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2",
      "3f2b8c1e-9d4a-4b7e-8f6c-2a1d0e9b7c5f",
      "https://openrouter.ai/keys",
      "Here is my key: sk-or-v1-" + hex(64),
      `sk-or-v1-${hex(64)} sk-or-v1-${hex(64)}`,
      "const key = process.env.OPENROUTER_API_KEY;",
      "sk-proj-this-is-the-name-of-a-very-long-project-slug",
      "sk-proj-My-Project-2024-backend-service-deployment-config",
      `sk-ant-api03-${"My-Readable-Project-Name-2024-".repeat(4).slice(0, 93)}AA`,
      "sk_test_RunIntegrationSuiteV2Final",
      "hf_DownloadPretrainedWeightsV2Local12",
      `ghp_${"a".repeat(36)}`,
      `API_KEY=${hex(40)}`,
      base62(48),
    ]) {
      expect(detectPastedSecret(text), text).toBeNull();
    }
  });
});
