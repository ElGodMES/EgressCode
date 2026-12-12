const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join, posix } = require("node:path");
const { test } = require("node:test");
const { spawnWorkflowBash } = require("./workflow-test-bash.cjs");

const release = readFileSync(join(__dirname, "../workflows/release.yml"), "utf8");
const marketing = readFileSync(join(__dirname, "../workflows/marketing.yml"), "utf8");
const preview = readFileSync(join(__dirname, "../workflows/web-preview.yml"), "utf8");
const stepPattern =
  /        name: (?:Build staged deployment|Deploy preview)\n        shell: bash\n(?:        env:\n(?:          .*\n)+)?        run: \|\n((?:          .*\n|\n)+)/g;
const steps = [
  ...Array.from(release.matchAll(stepPattern), (match) => ["hosted web", match[1]]),
  ...Array.from(marketing.matchAll(stepPattern), (match) => ["marketing", match[1]]),
  ...Array.from(preview.matchAll(stepPattern), (match) => ["web preview", match[1]]),
];
assert.equal(steps.length, 3, "Expected one hosted web, marketing, and web preview deploy step");

const url = "https://eccode-fixture-pinglabs.vercel.app";
const warning = 'Error while parsing config file: "/runner/eccode/pnpm-lock.yaml"';

function runStep(script, stdout, exitCode = 0, requiresJq = false) {
  const directory = mkdtempSync(join(tmpdir(), "ec-vercel-output-"));
  const outputFile = join(directory, "output");
  try {
    const result = spawnWorkflowBash(
      [
        "-c",
        'vp() { printf "%s\\n" "$FIXTURE_STDOUT"; return "$FIXTURE_EXIT"; }\n' +
          'curl() { printf \'{"id":"fixture-project"}\\n\'; }\n' +
          script.replace(/^          /gm, "").replace(/\$\{\{.*?\}\}/g, "fixture"),
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          VERCEL_TOKEN: "fixture-token",
          VERCEL_ORG_ID: "fixture-org",
          VERCEL_PROJECT_ID: "fixture-project",
          GITHUB_OUTPUT: outputFile,
          GITHUB_SHA: "fixture-sha",
          FIXTURE_STDOUT: stdout,
          FIXTURE_EXIT: String(exitCode),
        },
      },
      { requiresJq },
    );
    assert.ifError(result.error);
    return {
      ...result,
      output: existsSync(outputFile) ? readFileSync(outputFile, "utf8") : "",
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const [name, script] of steps) {
  for (const [label, stdout] of [
    ["plain URL", url],
    ["lockfile warning", `${warning}\n${url}`],
    ["trailing diagnostic", `${url}\nDone`],
  ]) {
    test(`${name}: saves one deployment URL after ${label}`, () => {
      const result = runStep(script, stdout, 0, name === "marketing");
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        result.output.split("\n").filter((line) => !line.startsWith("project_id=")),
        [`deployment_url=${url}`, ""],
      );
    });
  }

  for (const [label, stdout, exitCode] of [
    ["missing URL", warning, 0],
    ["invalid URL", "https://example.invalid/deployment", 0],
    ["multiple URLs", `${url}\nhttps://other.vercel.app`, 0],
    ["failed deployment", url, 1],
  ]) {
    test(`${name}: rejects ${label} without saving output`, () => {
      const result = runStep(script, stdout, exitCode, name === "marketing");
      assert.notEqual(result.status, 0);
      assert.equal(result.output, "");
    });
  }
}

test("release preflight verifies Windows-only desktop updater support", () => {
  const preflight = release.split("\n  preflight:\n")[1]?.split(/\n  \w+:\n/, 1)[0];
  assert.ok(preflight, "Missing release preflight job");
  const cutover = preflight.split("\n      - name: Verify Windows-only desktop cutover\n")[1];
  assert.ok(cutover, "Missing Verify Windows-only desktop cutover step in release preflight");
  assert.match(
    cutover,
    /^        if: steps\.release_meta\.outputs\.release_channel != 'preview'\n/,
  );
  const script = cutover.match(/        run: \|\n((?:          .*\n|\n)+)/)?.[1];
  assert.ok(script, "Missing Windows-only desktop cutover script");

  const tempDir = mkdtempSync(join(tmpdir(), "ec-release-preflight-"));
  const ref = "b".repeat(40);
  function run(channel, cwd) {
    const result = spawnWorkflowBash(["-c", script.replace(/^          /gm, "")], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        RELEASE_CHANNEL: channel,
        RELEASE_REF: ref,
        RUNNER_TEMP: tempDir.replace(/\\/g, "/"),
      },
    });
    assert.ifError(result.error);
    assert.ok(!readdirSync(tempDir).some((entry) => entry.startsWith("ec-cutover-probe-")));
    return result;
  }

  try {
    for (const channel of ["stable", "nightly"]) {
      const result = run(channel, join(__dirname, "../.."));
      assert.equal(result.status, 0, result.stderr);
    }

    mkdirSync(join(tempDir, "scripts"));
    writeFileSync(join(tempDir, "package.json"), '{"type":"module"}');
    writeFileSync(
      join(tempDir, "scripts/merge-release-update-manifests.ts"),
      [
        'import { readdirSync } from "node:fs";',
        String.raw`if (!readdirSync(process.argv[2]).some((file) => /-mac(?:-x64)?\.yml$/.test(file))) {`,
        '  throw new Error("Incomplete macOS updater manifests: no architecture manifests found.");',
        "}",
      ].join("\n"),
    );

    const result = run("stable", tempDir);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Incomplete macOS updater manifests: no architecture manifests found\./,
    );
    assert.match(result.stderr, /predates the Windows-only desktop cutover/);
    assert.match(
      result.stderr,
      /Publish the first Windows-only nightly release first, then re-run the stable release\./,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

const desktopRelease = readFileSync(join(__dirname, "../workflows/release-desktop.yml"), "utf8");

test("the Windows installer verifier uses the target architecture of the repo's Node version", () => {
  const [, build, verify] = desktopRelease.split(/^  (?:build|verify):$/m);
  assert.ok(build && verify);
  assert.match(
    build,
    /outputs:\n      node-version: \$\{\{ steps\.verify_inputs\.outputs\.node-version \}\}/,
  );
  const stageInputs = build
    .split("      - name: Stage verification inputs\n")[1]
    ?.split("      - name: ")[0];
  assert.ok(stageInputs);
  assert.match(stageInputs, /^        id: verify_inputs$/m);
  assert.ok(
    stageInputs.includes(
      `echo "node-version=$(node -p 'require("./package.json").engines.node')" >> "$GITHUB_OUTPUT"`,
    ),
  );
  const verificationSetup = verify.split("      - name: Verify packaged installer\n")[0];
  assert.match(
    verificationSetup,
    /uses: actions\/setup-node@[^\n]+\n        with:\n          node-version: \$\{\{ needs\.build\.outputs\.node-version \}\}\n          token: ""\n          architecture: \$\{\{ inputs\.arch \}\}/,
  );
});

function runWindowsReleaseStep(workflow, step, channel, files, setup = () => "") {
  const source =
    workflow.split(`        name: ${step}\n`)[1] ?? workflow.split(`      - name: ${step}\n`)[1];
  const script = source?.match(/        run: \|\n((?:          .*\n|\n)+)/)?.[1];
  assert.ok(script, `Missing ${step} script`);
  const cwd = mkdtempSync(join(tmpdir(), "ec-windows-release-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(cwd, posix.dirname(path)), { recursive: true });
      writeFileSync(join(cwd, path), content);
    }
    mkdirSync(join(cwd, ".github/scripts"), { recursive: true });
    copyFileSync(
      join(__dirname, "verify-windows-updater.cjs"),
      join(cwd, ".github/scripts/verify-windows-updater.cjs"),
    );
    const prefix = channel === "nightly" ? "nightly" : "latest";
    const result = spawnWorkflowBash(
      [
        "-c",
        setup(cwd) +
          "\n" +
          script
            .replace(/^          /gm, "")
            .replace(/\$\{\{ [^\n]*release_channel == [^\n]*? \}\}/g, prefix)
            .replace(/\$\{\{ [\w.]+\.release_channel \}\}/g, channel)
            .replaceAll("${{ inputs.arch }}", "x64"),
      ],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          RELEASE_VERSION: "1.2.3",
          RELEASE_CHANNEL: channel,
          RELEASE_ARCH: "x64",
          UNPACKED_DIR: "win-unpacked",
          GITHUB_OUTPUT: "output",
        },
      },
    );
    assert.ifError(result.error);
    return {
      ...result,
      published: existsSync(join(cwd, "release-publish"))
        ? readdirSync(join(cwd, "release-publish")).sort()
        : [],
      output: existsSync(join(cwd, "output")) ? readFileSync(join(cwd, "output"), "utf8") : "",
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const installer = "EgressCode-1.2.3-x64.exe";
const armInstaller = "EgressCode-1.2.3-arm64.exe";
const staleInstaller = "EgressCode-1.2.2-x64.exe";
const installerBytes = {
  [installer]: "Distinct installer for x64",
  [armInstaller]: "Distinct installer for ARM",
  [staleInstaller]: "Stale installer",
};
const checksum = (name) => createHash("sha512").update(installerBytes[name]).digest("base64");
const sampleSha512 = checksum(installer);
const updaterManifest = (...names) =>
  [
    "version: '1.2.3'",
    "files:",
    ...names.map(
      (name) =>
        `  - url: ${name}
    sha512: ${checksum(name)}
    size: ${Buffer.byteLength(installerBytes[name])}`,
    ),
    "releaseDate: '2026-01-01T00:00:00.000Z'",
    "",
  ].join("\n");

for (const channel of ["stable", "nightly", "preview"]) {
  const prefix = channel === "nightly" ? "nightly" : "latest";
  const collect = (files) =>
    runWindowsReleaseStep(desktopRelease, "Collect release assets", channel, files);
  const resolve = (files) =>
    runWindowsReleaseStep(release, "Resolve release asset list", channel, files);
  const archManifest = `${prefix}-win-x64.yml`;
  const collected = {
    [`release/${installer}`]: installerBytes[installer],
    [`release/${installer}.blockmap`]: "",
    [`release/${prefix}.yml`]: updaterManifest(installer),
    "release/builder-debug.yml": "",
  };
  const releaseFiles = {
    [`release-assets/${installer}`]: installerBytes[installer],
    [`release-assets/${armInstaller}`]: installerBytes[armInstaller],
    ...(channel === "preview"
      ? {}
      : {
          [`release-assets/${installer}.blockmap`]: "",
          [`release-assets/${armInstaller}.blockmap`]: "",
          [`release-assets/${prefix}.yml`]: updaterManifest(installer, armInstaller),
        }),
  };
  const candidate = {
    [`release-desktop/${installer}`]: installerBytes[installer],
    ...(channel === "preview"
      ? {}
      : {
          [`release-desktop/${installer}.blockmap`]: "",
          [`release-desktop/${archManifest}`]: updaterManifest(installer),
        }),
  };
  const verify = (files) =>
    runWindowsReleaseStep(desktopRelease, "Verify packaged installer", channel, files, (cwd) => {
      mkdirSync(join(cwd, "verify"));
      copyFileSync(
        join(__dirname, "verify-windows-updater.cjs"),
        join(cwd, "verify/verify-windows-updater.cjs"),
      );
      writeFileSync(
        join(cwd, "verify/verify-windows-desktop-artifact.mjs"),
        String.raw`for (const arg of process.argv.slice(1)) console.log(arg.replaceAll("\\", "/"));`,
      );
      writeFileSync(
        join(cwd, "verify/7za.exe"),
        `#!/usr/bin/env bash
[[ "$1 $2 $3" == "x -t7z -y" && -f "$5" ]] || exit 2
touch "\${4#-o}/EgressCode.exe"\n`,
        { mode: 0o755 },
      );
      return `cygpath() { printf "%s\\n" "$2"; }
`;
    });

  for (const [name, run, files, missing, manifest, wrong] of [
    [
      "collects",
      collect,
      collected,
      `release/${installer}`,
      `release/${prefix}.yml`,
      updaterManifest(armInstaller),
    ],
    [
      "publishes",
      resolve,
      releaseFiles,
      `release-assets/${armInstaller}`,
      `release-assets/${prefix}.yml`,
      updaterManifest(installer),
    ],
    [
      "verifies",
      verify,
      candidate,
      `release-desktop/${installer}`,
      `release-desktop/${archManifest}`,
      updaterManifest(armInstaller),
    ],
  ]) {
    const required = [
      missing,
      ...Object.keys(files).filter(
        (file) => channel !== "preview" && (file.endsWith(".blockmap") || file === manifest),
      ),
    ];
    for (const file of required) {
      test(`${channel} ${name} no Windows release when ${file} is missing`, () => {
        const fixture = { ...files };
        delete fixture[file];
        const result = run(fixture);
        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes(posix.basename(file)), result.stderr);
        assert.equal(result.output, "");
      });
    }
    if (channel !== "preview") {
      const expected = name === "publishes" ? [installer, armInstaller] : [installer];
      const valid = updaterManifest(...expected);
      for (const [reason, bytes] of [
        ["altered installer bytes", installerBytes[installer].replace("Distinct", "Modified")],
        ["truncated installer bytes", installerBytes[installer].slice(1)],
        ["swapped installer bytes", installerBytes[armInstaller]],
      ]) {
        test(`${channel} ${name} no Windows release with ${reason}`, () => {
          const path = Object.keys(files).find((file) => file.endsWith("/" + installer));
          assert.equal(installerBytes[installer].length, installerBytes[armInstaller].length);
          const result = run({ ...files, [path]: bytes });
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, /installer (size|SHA-512) mismatch/);
          assert.equal(result.output, "");
          assert.deepEqual(result.published, []);
        });
      }
      const invalidManifests = [
        ["a mismatched installer", wrong],
        ["a stale installer listed first", updaterManifest(staleInstaller, ...expected)],
        ["a duplicate installer", updaterManifest(...expected, installer)],
        [
          "a stale installer with url as a non-first key",
          valid.replace(
            "files:\n",
            `files:\n  - sha512: abc123\n    url: ${staleInstaller}\n    size: 100\n`,
          ),
        ],
        [
          "an extra inline YAML mapping",
          valid.replace(
            "releaseDate:",
            `  - { url: ${staleInstaller}, sha512: abc123, size: 100 }\nreleaseDate:`,
          ),
        ],
        [
          "an inline files sequence",
          `version: '1.2.3'\nfiles: [{ url: ${expected[0]}, sha512: abc123, size: 100 }]\nreleaseDate: '2026-01-01T00:00:00.000Z'\n`,
        ],
        ["an incomplete file entry", valid.replace(/^    size: \d+\n/m, "")],
        ["a boolean releaseDate", valid.replace(/^releaseDate:.*$/m, "releaseDate: false")],
        ["a numeric releaseDate", valid.replace(/^releaseDate:.*$/m, "releaseDate: 1e3")],
        ["a null releaseDate", valid.replace(/^releaseDate:.*$/m, "releaseDate: null")],
        ["a double-quoted releaseDate", valid.replace(/^releaseDate:.*$/m, 'releaseDate: "date"')],
        [
          "a malformed quoted releaseDate",
          valid.replace(/^releaseDate:.*$/m, "releaseDate: 'bad'quote'"),
        ],
        ["a whitespace-only releaseDate", valid.replace(/^releaseDate:.*$/m, "releaseDate: '  '")],
        ["a trailing comment", valid.replace(/^releaseDate:.*$/m, "releaseDate: date # comment")],
        ["a duplicate top-level key", valid + "version: 1.2.3\n"],
        ["an unsafe size", valid.replace(/size: \d+/, "size: 9007199254740992")],
        ["whitespace in an unquoted URL", valid.replace(installer, installer + " extra")],
        ["brackets in an unquoted URL", valid.replace(installer, "[" + installer + "]")],

        ["an empty releaseDate", valid.replace(/^releaseDate:.*$/m, "releaseDate: ''")],
        ["a YAML sequence sha512", valid.replace(sampleSha512, "[]")],
        ["a non-digest sha512", valid.replace(sampleSha512, "abc123")],
        ["a zero file size", valid.replace(/size: \d+/, "size: 0")],
        ["a mismatched version", valid.replace("version: '1.2.3'", "version: '1.2.2'")],
        [
          "an invalid top-level path",
          valid.replace(
            "releaseDate:",
            `path: ${name === "publishes" ? installer : staleInstaller}\nreleaseDate:`,
          ),
        ],
      ];
      if (name !== "publishes") {
        test(`${channel} ${name} with an electron-builder manifest`, () => {
          const electronBuilderManifest = valid
            .replace("version: '1.2.3'", "version: 1.2.3")
            .replace("releaseDate:", `path: ${installer}\nsha512: ${sampleSha512}\nreleaseDate:`);
          const result = run({ ...files, [manifest]: electronBuilderManifest });
          assert.equal(result.status, 0, result.stderr);
        });
      }
      for (const [reason, content] of invalidManifests) {
        test(`${channel} ${name} no Windows release with ${reason} in ${manifest}`, () => {
          const result = run({ ...files, [manifest]: content });
          assert.equal(result.status, 1, result.stderr);
          assert.ok(result.stderr.includes(posix.basename(manifest)), result.stderr);
          assert.equal(result.output, "");
        });
      }
    }
  }

  test(`${channel} collects only the expected Windows assets`, () => {
    const result = collect(collected);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.published,
      channel === "preview" ? [installer] : [installer, `${installer}.blockmap`, archManifest],
    );
  });
  test(`${channel} publishes explicit Windows installer filenames`, () => {
    const result = resolve(releaseFiles);
    assert.equal(result.status, 0, result.stderr);
    const paths = result.output.trim().split(/\r?\n/).slice(1, -1);
    assert.deepEqual(
      paths.sort(),
      [
        ...Object.keys(releaseFiles),
        "release-assets/ec-*.zip",
        "release-assets/ec-*.tar.gz",
        "release-assets/SHA256SUMS",
      ].sort(),
    );
  });
  if (channel !== "preview") {
    test(`${channel} publishes Windows installers when the manifest lists arm64 before x64`, () => {
      const result = resolve({
        ...releaseFiles,
        [`release-assets/${prefix}.yml`]: updaterManifest(armInstaller, installer),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.output.includes(`release-assets/${installer}`));
      assert.ok(result.output.includes(`release-assets/${armInstaller}`));
    });
  }
  test(`${channel} verifies the extracted Windows candidate installer with the WSL payload check`, () => {
    const result = verify(candidate);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /verify\/verify-windows-desktop-artifact\.mjs\r?\n--app-dir\r?\n[^\r\n]+\/verify\/win-unpacked\r?\n--arch\r?\nx64\r?\n--build-version\r?\n1\.2\.3\r?\n--expect-wsl-runtime\r?\n/,
    );
  });
}

test("the native verification job downloads the candidate and stages a pinned extractor", () => {
  const verifyJob = desktopRelease.split("\n  verify:\n")[1];
  assert.match(
    verifyJob,
    /name: desktop-\$\{\{ inputs.platform \}\}-\$\{\{ inputs.arch \}\}\n          path: release-desktop/,
  );
  assert.doesNotMatch(desktopRelease, /unpacked\.tar|--keep-stage/);
  assert.match(desktopRelease, /electron-builder-binaries\/releases\/download\/7zip@1\.0\.0\//);
  assert.match(desktopRelease, /sha256sum -c/);
  assert.match(desktopRelease, /cp "\$tool_dir\/bin\/7za\.exe" verify\/7za\.exe/);
});

const promoteMarketing = marketing
  .split("      - name: Promote marketing site\n")[1]
  ?.match(/        run: \|\n((?:          .*\n|\n)+)/)?.[1];
assert.ok(promoteMarketing, "Missing marketing promote script");

test("marketing skips a stale push retry without rolling production back", () => {
  const deploy = steps.find(([name]) => name === "marketing")?.[1];
  const promote = promoteMarketing;
  assert.ok(deploy, "Missing marketing deploy script");

  const directory = mkdtempSync(join(tmpdir(), "ec-marketing-promotion-"));
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const shaC = "c".repeat(40);
  const shaD = "d".repeat(40);
  const commands = `
vp() {
  [[ "$1 $2" == "dlx vercel@53.1.1" ]] || return 2
  local action="$3"
  shift 3
  case "$action" in
    deploy)
      local meta=""
      while (( $# )); do
        if [[ "$1" == --meta ]]; then
          meta="$2"
          shift
        fi
        shift
      done
      printf '%s\\n' "$meta" > "$FIXTURE_RUN.meta"
      # Vercel can infer Git metadata on the workflow before the explicit --meta is added.
      printf '%s\\n' "\${meta#githubCommitSha=}" > "$FIXTURE_RUN.sha"
      if [[ -z "$meta" ]]; then
        printf '%s\\n' "$GITHUB_SHA" > "$FIXTURE_RUN.sha"
      fi
      printf 'https://%s.vercel.app\\n' "$FIXTURE_RUN"
      ;;
    promote)
      local candidate="\${1#https://}"
      cat "\${candidate%.vercel.app}.sha" > production
      printf '%s\\n' "$FIXTURE_RUN" >> promotions
      ;;
    *) return 2 ;;
  esac
}

curl() {
  case "\${!#}" in
    'https://api.vercel.com/v9/projects/eccode-marketing?teamId=fixture-org')
      if [[ -f production ]]; then
        printf '{"id":"fixture-project","targets":{"production":{"id":"dpl_prod","meta":{"githubCommitSha":"%s"}}}}\\n' "$(cat production)"
      else
        printf '{"id":"fixture-project","targets":{"production":null}}\\n'
      fi
      ;;
    'https://api.github.com/repos/fixture/repo/compare/${shaA}...${shaB}')
      printf '{"status":"ahead"}\\n'
      ;;
    'https://api.github.com/repos/fixture/repo/compare/${shaC}...${shaB}')
      printf '{"status":"behind"}\\n'
      ;;
    'https://api.github.com/repos/fixture/repo/compare/${shaD}...${shaC}')
      printf '{"status":"diverged"}\\n'
      ;;
    *) return 22 ;;
  esac
}
`;

  function read(name) {
    const file = join(directory, name);
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  }

  function run(script, name, sha, event = "push", candidate = "") {
    const result = spawnWorkflowBash(
      ["-c", commands + script.replace(/^          /gm, "")],
      {
        cwd: directory,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: event,
          GITHUB_OUTPUT: name + ".output",
          GITHUB_REPOSITORY: "fixture/repo",
          GITHUB_SHA: sha,
          GITHUB_TOKEN: "fixture-github-token",
          VERCEL_ORG_ID: "fixture-org",
          VERCEL_TOKEN: "fixture-token",
          DEPLOYMENT_URL: candidate,
          FIXTURE_RUN: name,
        },
      },
      { requiresJq: true },
    );
    assert.ifError(result.error);
    return result;
  }

  function stage(name, sha, event) {
    const result = run(deploy, name, sha, event);
    assert.equal(result.status, 0, result.stderr);
    const candidate = `https://${name}.vercel.app`;
    assert.equal(read(name + ".output"), "deployment_url=" + candidate);
    return candidate;
  }

  try {
    stage("push-a", shaA);
    // Push A fails smoke testing and never reaches the promotion step.
    assert.equal(read("production"), "");

    const candidateB = stage("push-b", shaB);
    const pushB = run(promote, "push-b", shaB, "push", candidateB);
    assert.equal(pushB.status, 0, pushB.stderr);
    assert.equal(read("production"), shaB);

    const retryCandidate = stage("retry-a", shaA);
    const retry = run(promote, "retry-a", shaA, "push", retryCandidate);
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(read("production"), shaB, "retrying A must not replace production B");
    assert.equal(read("promotions"), "push-b");
    assert.equal(
      retry.stdout,
      `Skipping promotion of ${shaA} because newer commit ${shaB} is already promoted.\n`,
    );

    const candidateC = stage("push-c", shaC);
    const pushC = run(promote, "push-c", shaC, "push", candidateC);
    assert.equal(pushC.status, 0, pushC.stderr);
    assert.equal(read("production"), shaC);
    assert.equal(read("promotions"), "push-b\npush-c");

    const candidateD = stage("push-d", shaD);
    const pushD = run(promote, "push-d", shaD, "push", candidateD);
    assert.notEqual(pushD.status, 0);
    assert.match(pushD.stderr, new RegExp(`production commit ${shaC} has status 'diverged'`));
    assert.equal(read("production"), shaC);
    assert.equal(read("promotions"), "push-b\npush-c");

    const manualCandidate = stage("manual-a", shaA, "workflow_dispatch");
    const manual = run(promote, "manual-a", shaA, "workflow_dispatch", manualCandidate);
    assert.equal(manual.status, 0, manual.stderr);
    assert.equal(read("production"), shaA);
    assert.equal(read("promotions"), "push-b\npush-c\nmanual-a");

    for (const [name, sha] of [
      ["push-a", shaA],
      ["push-b", shaB],
      ["retry-a", shaA],
      ["push-c", shaC],
      ["push-d", shaD],
      ["manual-a", shaA],
    ]) {
      assert.equal(read(name + ".meta"), "githubCommitSha=" + sha);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("marketing allows bootstrap but requires an override for unverified production", async (t) => {
  const project = (production) =>
    JSON.stringify({ id: "fixture-project", targets: { production } });
  const deployment = (githubCommitSha) => ({ id: "dpl_legacy", meta: { githubCommitSha } });
  const legacy = deployment(undefined);
  for (const [name, projectJson, event, shouldPromote] of [
    ["first deployment", project(null), "push", true],
    ["missing SHA key", project(legacy), "push", false],
    ["empty SHA", project(deployment("")), "push", false],
    ["missing meta object", project({ id: "dpl_legacy" }), "push", false],
    ["branch name as SHA", project(deployment("main")), "push", false],
    ["abbreviated hash as SHA", project(deployment("beef")), "push", false],
    ["truncated project JSON", '{"id":', "push", false],
    ["project object missing id", '{"targets":{"production":null}}', "push", false],
    ["manual override", project(legacy), "workflow_dispatch", true],
  ]) {
    await t.test(name, () => {
      const result = spawnWorkflowBash(
        [
          "-c",
          "exec 3>&1\n" +
            'curl() { case "${!#}" in https://api.github.com/repos/*/compare/*) printf "MOCK compare\\n" >&3; printf \'{"status":"identical"}\\n\';; *) printf "%s\\n" "$FIXTURE_PROJECT_JSON";; esac; }\n' +
            'vp() { [[ "$1 $2 $3 $4" == "dlx vercel@53.1.1 promote $DEPLOYMENT_URL" ]] || return 2; printf "MOCK promote\\n"; }\n' +
            promoteMarketing.replace(/^          /gm, ""),
        ],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            DEPLOYMENT_URL: url,
            GITHUB_EVENT_NAME: event,
            GITHUB_SHA: "f".repeat(40),
            GITHUB_REPOSITORY: "fixture/repo",
            GITHUB_TOKEN: "fixture-github-token",
            VERCEL_ORG_ID: "fixture-org",
            VERCEL_TOKEN: "fixture-token",
            FIXTURE_PROJECT_JSON: projectJson,
          },
        },
        { requiresJq: true },
      );
      assert.ifError(result.error);
      if (shouldPromote) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "MOCK promote\n");
      } else {
        assert.notEqual(
          result.status,
          0,
          "Unexpected success with stdout: " + result.stdout.trim(),
        );
        assert.match(
          result.stderr,
          /workflow_dispatch with promote=true/,
          `Exit ${result.status}: ${result.stderr}`,
        );
        assert.doesNotMatch(result.stdout, /MOCK compare|MOCK promote/);
      }
    });
  }
});

test("the shell installer directs Intel Macs to the source-install guide", () => {
  const home = mkdtempSync(join(tmpdir(), "ec-intel-install-"));
  try {
    const result = spawnWorkflowBash(
      [
        "-c",
        'uname() { case "$1" in -s) printf "Darwin\\n";; -m) printf "x86_64\\n";; esac; }\n' +
          "source scripts/install.sh",
      ],
      {
        cwd: join(__dirname, "../.."),
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: home },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Intel Macs/);
    assert.doesNotMatch(result.stderr, /desktop app|\/releases/i);
    assert.match(result.stderr, /docs\/user\/install\.md#intel-macs/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("marketing deploys when runtime inputs to the project schema change", () => {
  const pushPaths = marketing.match(
    /^  push:\n(?:    .*\n)*?    paths:\n((?:      - .*\n)+)/m,
  )?.[1];
  assert.ok(pushPaths, "Missing marketing push paths");
  const declared = Array.from(pushPaths.matchAll(/^      - "([^"]+)"$/gm), (match) => match[1]);
  const workspace = join(__dirname, "../..");
  const packages = new Map(
    ["packages/shared", "packages/contracts"].map((dir) => {
      const manifest = JSON.parse(readFileSync(join(workspace, dir, "package.json"), "utf8"));
      return [manifest.name, { dir, exports: manifest.exports }];
    }),
  );
  const visited = new Set();
  function visit(file) {
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSync(join(workspace, file), "utf8");
    const dependencies = source.matchAll(
      /^(?:import|export)[ \t]+(?!type\b)(?:(?:[^;]*?\bfrom\s+)?["']([^"']+)["'])/gm,
    );
    for (const [, dependency] of dependencies) {
      if (dependency.startsWith(".")) {
        visit(posix.join(posix.dirname(file), dependency));
      } else if (dependency.startsWith("@egresscode/")) {
        const [, packageName, subpath] = dependency.match(/^(@egresscode\/[^/]+)(?:\/(.+))?$/);
        const pkg = packages.get(packageName);
        const entry = pkg?.exports[subpath ? "./" + subpath : "."];
        const target = typeof entry === "string" ? entry : entry?.import;
        assert.ok(target, "Missing workspace export for " + dependency + " from " + file);
        visit(posix.join(pkg.dir, target));
      }
    }
  }
  visit("apps/marketing/src/pages/schema/ec.json.ts");

  assert.ok(visited.size >= 80, "Expected the runtime workspace graph, got " + visited.size);
  assert.ok(visited.has("packages/contracts/src/sourceControl.ts"));
  assert.ok(visited.has("packages/contracts/src/modelSelection.ts"));
  const required = [
    ...visited,
    ...Array.from(packages.values(), ({ dir }) => dir + "/package.json"),
  ];
  const missing = required.filter(
    (file) => !declared.some((glob) => posix.matchesGlob(file, glob)),
  );
  assert.deepEqual(missing, [], "Missing marketing push paths");
});

test("marketing queues promotions separately from smoke-only runs and scopes the Vercel token", () => {
  const concurrency = marketing.match(/^concurrency:\n((?:  .*\n)+)/m)?.[1] ?? "";
  assert.match(concurrency, /^  queue: max$/m);
  assert.match(concurrency, /^  cancel-in-progress: false$/m);
  assert.ok(
    concurrency.includes(
      "group: marketing-${{ (github.event_name == 'push' || inputs.promote) && 'promote' || format('smoke-{0}', github.run_id) }}",
    ),
  );

  const stepsStart = marketing.indexOf("    steps:\n");
  assert.notEqual(stepsStart, -1);
  assert.doesNotMatch(marketing.slice(0, stepsStart), /^\s*(?:VERCEL_TOKEN|GITHUB_TOKEN):/m);
  const stepsWithToken = marketing
    .slice(stepsStart)
    .split(/^      - /m)
    .filter((step) => /^\s*VERCEL_TOKEN:/m.test(step));
  assert.deepEqual(
    stepsWithToken.map((step) => step.match(/^\s*name: (.*)$/m)?.[1]),
    ["Build staged deployment", "Promote marketing site"],
  );
  for (const step of stepsWithToken) {
    assert.match(
      step,
      /^        env:\n(?:          .*\n)*          VERCEL_TOKEN: \$\{\{ secrets\.VERCEL_TOKEN \}\}$/m,
    );
  }
});

test("product release checks exclude marketing without re-running root typecheck", () => {
  const quality = release.match(/^  quality:\n((?:    .*\n|\n)+)/m)?.[1] ?? "";
  const testJob = release.match(/^  test:\n((?:    .*\n|\n)+)/m)?.[1] ?? "";
  const setupSteps = release
    .split(/^      - /m)
    .filter((step) => /^(?:        )?uses: \.\/\.github\/actions\/setup-ci-deps$/m.test(step));
  assert.ok(setupSteps.length >= 5);
  for (const step of setupSteps) {
    if (/^          install: (?:false|"false"|'false')$/m.test(step)) continue;
    const args = step.match(/^          install-args: (.+)$/m)?.[1] ?? "";
    const filters = args.split(/\s+/).filter((arg) => arg.startsWith("--filter="));
    assert.ok(filters.includes("--filter=!@egresscode/marketing"), step);
    assert.ok(!filters.some((filter) => filter.startsWith("--filter=@egresscode/marketing")), step);
  }

  const directInstalls = Array.from(
    release.matchAll(/^\s*(?:run:\s*)?(vp install\b.*)$/gm),
    (m) => m[1],
  );
  assert.equal(directInstalls.length, 2);
  const installsWithoutMarketingExclusion = directInstalls.filter((command) => {
    const filters = command.split(/\s+/).filter((arg) => arg.startsWith("--filter="));
    return (
      !filters.includes("--filter=!@egresscode/marketing") ||
      filters.includes("--filter=@egresscode/marketing")
    );
  });
  assert.deepEqual(installsWithoutMarketingExclusion, []);

  const check = quality.match(
    /^      - name: Check\n        shell: bash\n        run: \|\n((?:          .*\n)+)/m,
  )?.[1];
  assert.ok(check, "Missing product Check script");
  assert.ok(check.includes("':!apps/marketing/**'"));
  assert.ok(check.includes("':!.github/workflows/marketing.yml'"));
  const invocation = /^vp check --no-error-on-unmatched-pattern "\$\{check_paths\[@\]\}"$/m;
  const script = check.replace(/^          /gm, "");
  assert.match(script, invocation);
  const result = spawnWorkflowBash(["-e", "-s"], {
    cwd: join(__dirname, "../.."),
    encoding: "utf8",
    input: script.replace(invocation, () => 'printf "%s\\n" "${check_paths[@]}"'),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const paths = new Set(result.stdout.trim().split(/\r?\n/));
  for (const file of [
    "apps/marketing",
    ".github",
    ".github/workflows",
    ".github/workflows/marketing.yml",
  ]) {
    assert.ok(!paths.has(file), "Unexpected product check path: " + file);
  }
  for (const file of [
    ".github/workflows/release.yml",
    ".github/scripts",
    "apps/desktop",
    "apps/web",
  ]) {
    assert.ok(paths.has(file), "Missing product check path: " + file);
  }
  const typecheck = quality.match(/^        run: (vp run .* typecheck)$/m)?.[1] ?? "";
  assert.match(typecheck, /--filter '!@egresscode\/monorepo'/);
  assert.match(typecheck, /--filter '!@egresscode\/marketing'/);
  assert.doesNotMatch(typecheck, /(?:^|\s)(?:-r|--recursive)(?:\s|$)/);
  const tests = testJob.match(/^        run: (vp run .* test)$/m)?.[1] ?? "";
  assert.match(tests, /--filter '!@egresscode\/marketing'/);
});

function runCandidateSmoke(workflow, name, curl, fixtureMode, requiresJq = false) {
  const step = workflow
    .split(`      - name: ${name}\n`)[1]
    .match(/        run: \|\n((?:          .*\n|\n)+)/)[1]
    .replace(/^          /gm, "");
  const directory = mkdtempSync(join(tmpdir(), "ec-vercel-smoke-"));
  try {
    const result = spawnWorkflowBash(
      ["-c", curl + "\n" + step],
      {
        cwd: join(__dirname, "../.."),
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: directory,
          DEPLOYMENT_URL: url,
          VERCEL_BYPASS: "",
          FIXTURE_MODE: fixtureMode,
        },
      },
      { requiresJq },
    );
    assert.ifError(result.error);
    const endpointsFile = join(directory, "requested-endpoints.txt");
    return {
      ...result,
      endpoints: existsSync(endpointsFile)
        ? [...new Set(readFileSync(endpointsFile, "utf8").trim().split(/\r?\n/))].sort()
        : [],
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("marketing candidate requires matching installer bytes and all legal pages", () => {
  const curl = `curl() {
    local endpoint="" output=""
    while (( $# )); do
      case "$1" in
        https://*) endpoint=$(basename "$1") ;;
        -o) output="$2"; shift ;;
      esac
      shift
    done
    printf '%s\\n' "$endpoint" >> "$RUNNER_TEMP/requested-endpoints.txt"
    case "$endpoint" in
      install.ps1|install.sh)
        if [[ "$FIXTURE_MODE" == wrong-bytes ]]; then
          echo 'wrong file' > "$output"
        else
          cp "scripts/$endpoint" "$output"
        fi ;;
      legal|privacy-policy|terms-of-service|security-policy)
        if [[ "$FIXTURE_MODE/$endpoint" == redirect/security-policy ]]; then
          printf '307'
        else
          printf '200'
        fi ;;
      *) return 22 ;;
    esac
  }`;
  for (const [mode, status] of [
    ["ok", 0],
    ["wrong-bytes", 1],
    ["redirect", 1],
  ]) {
    const result = runCandidateSmoke(
      marketing,
      "Smoke-test candidate downloads and legal pages",
      curl,
      mode,
    );
    assert.equal(result.status, status, result.stderr);
    if (mode === "ok") {
      assert.deepEqual(result.endpoints, [
        "install.ps1",
        "install.sh",
        "legal",
        "privacy-policy",
        "security-policy",
        "terms-of-service",
      ]);
    }
  }
});

test("hosted web candidate requires the extensionless AASA with every app ID", () => {
  const curl = `curl() {
    local source="apps/web/public/.well-known/apple-app-site-association.json"
    local output=""
    while (( $# )); do
      case "$1" in
        https://*/.well-known/apple-app-site-association) ;;
        https://*) return 22 ;;
        -o) output="$2"; shift ;;
      esac
      shift
    done
    if [[ "$FIXTURE_MODE" == missing-id ]]; then
      jq 'del(.applinks.details[0].appIDs[2])' "$source" > "$output"
    else
      cp "$source" "$output"
    fi
    printf '200'
  }`;
  for (const [mode, status] of [
    ["ok", 0],
    ["missing-id", 1],
  ]) {
    const result = runCandidateSmoke(
      release,
      "Smoke-test candidate Apple universal links",
      curl,
      mode,
      true,
    );
    assert.equal(result.status, status, result.stderr);
  }
});

test("Windows release verification stages and runs the installed upgrade gate before publication", () => {
  const [, build, verify] = desktopRelease.split(/^  (?:build|verify):$/m);
  assert.match(build, /--external:playwright-core/);
  assert.match(build, /tar -czf verify\/windows-smoke-inputs\.tar\.gz/);
  assert.match(verify, /timeout-minutes: 30/);
  const orderedSteps = [
    "Validate native Windows release runner",
    "Verify packaged installer",
    "Resolve and download published Windows baseline",
    "Smoke-test installed Windows app and upgrade",
  ];
  let previous = -1;
  for (const step of orderedSteps) {
    const position = verify.indexOf(`- name: ${step}`);
    assert.ok(position > previous, `Missing or misplaced ${step}`);
    previous = position;
  }
  assert.match(verify, /gh api --paginate --slurp/);
  assert.match(
    verify,
    /verify-windows-updater\.cjs "verify\/baseline\/\$manifest" "\$version" both/,
  );
  const publication = release.split("\n  release:\n")[1];
  assert.match(publication, /needs\.desktop_win_x64\.result == 'success'/);
  assert.match(publication, /needs\.desktop_win_arm64\.result == 'success'/);
});
