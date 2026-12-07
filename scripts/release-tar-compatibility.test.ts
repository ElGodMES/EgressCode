// @effect-diagnostics nodeBuiltinImport:off - Exercises real Node archive, HTTP fixture, and node-gyp subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { expect, it } from "vite-plus/test";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const desktop = NodeModule.createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const builder = NodeModule.createRequire(desktop.resolve("electron-builder/package.json"));
const appBuilder = NodeModule.createRequire(builder.resolve("app-builder-lib/package.json"));
const rebuild = NodeModule.createRequire(appBuilder.resolve("@electron/rebuild"));
const nodeGyp = NodeModule.createRequire(rebuild.resolve("node-gyp/package.json"));
const tar: {
  create(options: { cwd: string; file: string; gzip: boolean }, files: string[]): Promise<void>;
  list(options: { file: string; onentry: (entry: { path: string }) => void }): Promise<void>;
  extract(options: { cwd: string; file: string }): Promise<void>;
} = appBuilder("tar");
const version = "24.1.0";
const archiveName = `node-v${version}-headers.tar.gz`;
const header = "#define FIXTURE 1\n";
const digest = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

async function withArchive(run: (root: string, archive: string) => Promise<void>, headers = true) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-tar-"));
  try {
    const input = NodePath.join(root, `node-v${version}`);
    await NodeFSP.mkdir(NodePath.join(input, "include", "node"), { recursive: true });
    if (headers) {
      await NodeFSP.writeFile(NodePath.join(input, "include", "node", "node.h"), header);
      await NodeFSP.writeFile(NodePath.join(input, "include", "node", "config.gypi"), "{}");
    }
    await NodeFSP.writeFile(NodePath.join(input, "README.txt"), "fixture");
    const archive = NodePath.join(root, archiveName);
    await tar.create({ cwd: root, file: archive, gzip: true }, [NodePath.basename(input)]);
    await run(root, archive);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

it("round-trips a release archive through app-builder-lib's tar dependency", async () => {
  await withArchive(async (root, archive) => {
    const entries: string[] = [];
    await tar.list({ file: archive, onentry: (entry) => entries.push(entry.path) });
    const headerPath = `node-v${version}/include/node/node.h`;
    expect(entries).toContain(headerPath);
    const output = NodePath.join(root, "output");
    await NodeFSP.mkdir(output);
    await tar.extract({ cwd: output, file: archive });
    expect(await NodeFSP.readFile(NodePath.join(output, headerPath), "utf8")).toBe(header);
  });
});

it("downloads and extracts an ordinary builder toolset", async () => {
  await withArchive(async (root, archive) => {
    const content = await NodeFSP.readFile(archive);
    const server = NodeHttp.createServer((req, res) => {
      if (req.url === `/${archiveName}`) res.end(content);
      else res.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture port");
      const getModule = NodePath.join(
        NodePath.dirname(appBuilder.resolve("app-builder-lib/package.json")),
        "out",
        "util",
        "electronGet.js",
      );
      const { stdout } = await exec(
        process.execPath,
        [
          "-e",
          `const [modulePath, url, filename, checksum] = process.argv.slice(1);
          require(modulePath).downloadBuilderToolset({
            releaseName: "fixture", filenameWithExt: filename,
            overrideUrl: url, checksums: { [filename]: checksum },
          }).then((output) => process.stdout.write(output));`,
          getModule,
          `http://127.0.0.1:${address.port}`,
          archiveName,
          digest(content),
        ],
        {
          env: {
            ...process.env,
            ELECTRON_BUILDER_CACHE: NodePath.join(root, "cache"),
            NO_PROXY: "127.0.0.1",
          },
        },
      );
      expect(await NodeFSP.readFile(NodePath.join(stdout, "include/node/node.h"), "utf8")).toBe(
        header,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it.each(["local", "download", "bad checksum", "empty headers", "missing archive"] as const)(
  "installs or rolls back node-gyp headers (%s)",
  async (mode) => {
    await withArchive(async (root, archive) => {
      const content = await NodeFSP.readFile(archive);
      const nodeLib = Buffer.from("fixture library");
      const checksums = [
        `${digest(mode === "bad checksum" ? Buffer.from("different") : content)}  ${archiveName}`,
        `${digest(nodeLib)}  win-x64/node.lib`,
      ].join("\n");
      const server = NodeHttp.createServer((req, res) => {
        if (req.url === `/v${version}/${archiveName}` && mode !== "missing archive") {
          res.end(content);
        } else if (req.url === `/v${version}/SHASUMS256.txt`) {
          res.end(checksums);
        } else if (req.url === `/v${version}/win-x64/node.lib`) {
          res.end(nodeLib);
        } else {
          res.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing fixture port");
        const devdir = NodePath.join(root, "dev");
        const temp = NodePath.join(root, "temp");
        await NodeFSP.mkdir(temp);
        const installing = exec(
          process.execPath,
          [
            nodeGyp.resolve("node-gyp/bin/node-gyp.js"),
            "install",
            version,
            "--arch=x64",
            `--devdir=${devdir}`,
            `--dist-url=http://127.0.0.1:${address.port}`,
            ...(mode === "local" ? [`--tarball=${archive}`] : []),
          ],
          { env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, NO_PROXY: "127.0.0.1" } },
        );
        const installed = NodePath.join(devdir, version);
        if (mode === "local" || mode === "download") {
          await installing;
          expect(
            await NodeFSP.readFile(NodePath.join(installed, "include/node/node.h"), "utf8"),
          ).toBe(header);
          expect(
            await NodeFSP.readFile(NodePath.join(installed, "include/node/config.gypi"), "utf8"),
          ).toBe("{}");
          const installedFiles = await NodeFSP.readdir(installed);
          expect(installedFiles).not.toContain("README.txt");
          expect(installedFiles).not.toContain("headers.tar.gz");
        } else {
          const failure =
            mode === "bad checksum"
              ? /local checksum .* not match remote/
              : mode === "empty headers"
                ? /fatal problem while downloading\/extracting the tarball/
                : /404 response downloading/;
          await expect(installing).rejects.toThrow(failure);
          await expect(NodeFSP.readdir(installed)).rejects.toHaveProperty("code", "ENOENT");
        }
        expect(await NodeFSP.readdir(temp)).toEqual([]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }, mode !== "empty headers");
  },
);
