const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { open, readFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");

function scalar(raw) {
  if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(raw)) throw new Error("invalid single-quoted scalar");
    const value = raw.slice(1, -1).replaceAll("''", "'");
    if (value.trim()) return value;
  } else if (
    raw.trim() &&
    !/["'{[\]}#,]/.test(raw) &&
    !/^(?:[&*!>|%@\x60]|- |[?:] )|:\s/.test(raw) &&
    !/^(?:true|false|null|~|[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:e[+-]?[\d_]+)?|[+-]?\.(?:inf|nan)|[+-]?0(?:x[\da-f]+|o[0-7]+|b[01]+))$/i.test(
      raw,
    )
  ) {
    return raw;
  }
  throw new Error("invalid string scalar");
}

function digest(raw) {
  const value = scalar(raw);
  if (!/^[A-Za-z0-9+/]{86}==$/.test(value)) throw new Error("invalid SHA-512 digest");
  return value;
}

function parseManifest(source) {
  const top = new Map();
  const files = [];
  let inFiles = false;
  for (const line of source.split(/\r?\n/)) {
    const text = line.trimEnd();
    if (!text) continue;
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw new Error("invalid control character");
    const start = /^  - url:[ \t]+([^ \t].*)$/.exec(text);
    const field = /^    (sha512|size):[ \t]+([^ \t].*)$/.exec(text);
    if (inFiles && start) {
      files.push({ url: scalar(start[1]) });
    } else if (inFiles && field) {
      const file = files.at(-1);
      const [, key, raw] = field;
      if (!file || Object.hasOwn(file, key)) throw new Error("unexpected or duplicate file field");
      if (key === "sha512") {
        file.sha512 = digest(raw);
      } else {
        const size = Number(raw);
        if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(size)) {
          throw new Error("invalid installer size");
        }
        file.size = size;
      }
    } else if (text === "files:") {
      if (top.has("files")) throw new Error("duplicate files sequence");
      top.set("files", files);
      inFiles = true;
    } else {
      inFiles = false;
      const property = /^([A-Za-z][A-Za-z0-9]*):[ \t]+([^ \t].*)$/.exec(text);
      if (!property) throw new Error("invalid manifest line");
      const [, key, raw] = property;
      if (key === "files" || top.has(key)) throw new Error("unexpected or duplicate property");
      top.set(key, key === "sha512" ? digest(raw) : scalar(raw));
    }
  }
  if (!top.has("files") || !top.has("version") || !top.has("releaseDate")) {
    throw new Error("missing required manifest property");
  }
  return { top, files };
}

async function verifyWindowsUpdater(manifestPath, version, target) {
  try {
    if (
      !["x64", "arm64", "both"].includes(target) ||
      typeof version !== "string" ||
      !/^[\w.+-]+$/.test(version)
    ) {
      throw new Error("expected a release version and x64, arm64, or both");
    }
    const { top, files } = parseManifest(await readFile(manifestPath, "utf8"));
    const expected = new Set(
      (target === "both" ? ["x64", "arm64"] : [target]).map(
        (arch) => "EgressCode-" + version + "-" + arch + ".exe",
      ),
    );
    if (top.get("version") !== version || files.length !== expected.size) {
      throw new Error("unexpected version or installer count");
    }
    for (const file of files) {
      if (!expected.delete(file.url) || file.sha512 === undefined || file.size === undefined) {
        throw new Error("unexpected, duplicate, or incomplete installer entry");
      }
    }
    const first = files[0];
    for (const [key, value] of [
      ["path", first.url],
      ["sha512", first.sha512],
    ]) {
      if (top.has(key) && (target === "both" || top.get(key) !== value)) {
        throw new Error("invalid top-level " + key);
      }
    }
    for (const file of files) {
      const installer = await open(join(dirname(manifestPath), file.url), "r");
      try {
        const stat = await installer.stat();
        if (!stat.isFile() || stat.size !== file.size) {
          throw new Error("installer size mismatch: " + file.url);
        }
        const hash = createHash("sha512");
        for await (const chunk of createReadStream("", { fd: installer.fd, autoClose: false })) {
          hash.update(chunk);
        }
        if (hash.digest("base64") !== file.sha512) {
          throw new Error("installer SHA-512 mismatch: " + file.url);
        }
      } finally {
        await installer.close();
      }
    }
  } catch (error) {
    throw new Error("Invalid Windows updater manifest " + manifestPath + ": " + error.message, {
      cause: error,
    });
  }
}

module.exports = { verifyWindowsUpdater };

if (require.main === module) {
  verifyWindowsUpdater(...process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
