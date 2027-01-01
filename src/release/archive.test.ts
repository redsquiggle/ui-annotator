import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { deflateSync } from "node:zlib";

import { Effect } from "effect";

import {
  compareChromeVersions,
  computeNormalizedBundleSha256,
  createDeterministicZip,
  deriveChromeVersion,
  injectManifestVersion,
  isAllowedArchivePath,
  isExcludedArchivePath,
  packageDistDirectory,
  parseChromeVersion,
  readZipEntries,
  validateArchive,
} from "./archive.ts";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TRUNCATED_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
const encoder = new TextEncoder();

const pngCrc32 = (data: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c ^= data[i]!;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
};

const makePngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, pngCrc32(chunk.subarray(4, 8 + data.length)), false);
  return chunk;
};

const makeValidPng = (size: number): Uint8Array => {
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, size, false);
  ihdrView.setUint32(4, size, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawScanlines = new Uint8Array(size * (1 + size * 3));
  const idat = new Uint8Array(deflateSync(rawScanlines));
  const chunks = [PNG_SIGNATURE, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", idat), makePngChunk("IEND", new Uint8Array(0))];
  const output = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
};

const makeManifest = (version = "0.2.0.29", overrides: Record<string, unknown> = {}) =>
  JSON.stringify(
    {
      manifest_version: 3,
      name: "UI Annotator",
      version,
      icons: {
        "16": "icons/icon-16.png",
        "32": "icons/icon-32.png",
        "48": "icons/icon-48.png",
        "128": "icons/icon-128.png",
      },
      background: { service_worker: "background.js", type: "module" },
      side_panel: { default_path: "src/popup/popup.html" },
      ...overrides,
    },
    null,
    2,
  );

const makeValidEntries = (version = "0.2.0.29") => [
  { path: "manifest.json", data: encoder.encode(makeManifest(version)) },
  { path: "background.js", data: encoder.encode("console.log('bg');") },
  { path: "content.js", data: encoder.encode("console.log('content');") },
  { path: "src/popup/popup.html", data: encoder.encode("<!doctype html><html></html>") },
  { path: "src/offscreen/offscreen.html", data: encoder.encode("<!doctype html><html></html>") },
  { path: "icons/icon-16.png", data: makeValidPng(16) },
  { path: "icons/icon-32.png", data: makeValidPng(32) },
  { path: "icons/icon-48.png", data: makeValidPng(48) },
  { path: "icons/icon-128.png", data: makeValidPng(128) },
];

const withTempDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "ui-annotator-release-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const writeFiles = async (root: string, files: ReadonlyArray<{ readonly path: string; readonly data: Uint8Array }>) => {
  for (const file of files) {
    const fullPath = join(root, file.path);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, file.data);
  }
};

test("parseChromeVersion validates bounds and segment rules", async () => {
  expect(await Effect.runPromise(parseChromeVersion("0.2.0"))).toEqual([0, 2, 0, 0]);
  expect(await Effect.runPromise(parseChromeVersion("0.2.0.29"))).toEqual([0, 2, 0, 29]);
  expect(await Effect.runPromise(parseChromeVersion("65535.0.0.1"))).toEqual([65535, 0, 0, 1]);

  for (const invalid of ["", "0.0.0.0", "1.2.3.4.5", "01.2.3", "1.65536.0", "1.-1.0", "1.2.beta"]) {
    const exit = await Effect.runPromiseExit(parseChromeVersion(invalid));
    expect(exit._tag).toBe("Failure");
  }
});

test("compareChromeVersions compares numerically with 4-segment zero padding", async () => {
  expect(await Effect.runPromise(compareChromeVersions("0.2.0", "0.2.0.0"))).toBe(0);
  expect(await Effect.runPromise(compareChromeVersions("0.2.0.29", "0.2.0"))).toBe(1);
  expect(await Effect.runPromise(compareChromeVersions("0.2.0.9", "0.2.0.10"))).toBe(-1);
  expect(await Effect.runPromise(compareChromeVersions("0.2.1.0", "0.2.0.9999"))).toBe(1);
});

test("deriveChromeVersion fails closed on shallow clones unless --version is explicit", async () => {
  expect(
    await Effect.runPromise(deriveChromeVersion({ baseVersion: "0.2.0", commitCount: 29, isShallow: false })),
  ).toBe("0.2.0.29");
  expect(
    await Effect.runPromise(deriveChromeVersion({ baseVersion: "0.2.0.12", commitCount: 30, isShallow: false })),
  ).toBe("0.2.0.30");
  expect(
    await Effect.runPromise(
      deriveChromeVersion({ baseVersion: "0.2.0", isShallow: true, explicitVersion: "0.2.0.9999" }),
    ),
  ).toBe("0.2.0.9999");

  const shallowExit = await Effect.runPromiseExit(
    deriveChromeVersion({ baseVersion: "0.2.0", commitCount: 1, isShallow: true }),
  );
  expect(shallowExit._tag).toBe("Failure");

  const badCountExit = await Effect.runPromiseExit(
    deriveChromeVersion({ baseVersion: "0.2.0", commitCount: 0, isShallow: false }),
  );
  expect(badCountExit._tag).toBe("Failure");
});

test("isExcludedArchivePath filters icon.svg, env files, sourcemaps, and secrets", () => {
  expect(isExcludedArchivePath("icons/icon.svg")).toBe(true);
  expect(isExcludedArchivePath(".env")).toBe(true);
  expect(isExcludedArchivePath("nested/.env.production")).toBe(true);
  expect(isExcludedArchivePath("production.env")).toBe(true);
  expect(isExcludedArchivePath("foo.env")).toBe(true);
  expect(isExcludedArchivePath("content.js.map")).toBe(true);
  expect(isExcludedArchivePath("keys/private.pem")).toBe(true);
  expect(isExcludedArchivePath("service.key")).toBe(true);
  expect(isExcludedArchivePath("credentials.json")).toBe(true);
  expect(isExcludedArchivePath("client_secret.json")).toBe(true);
  expect(isExcludedArchivePath("client_secret_123.json")).toBe(true);
  expect(isExcludedArchivePath("secrets.json")).toBe(true);
  expect(isExcludedArchivePath("id_rsa")).toBe(true);
  expect(isExcludedArchivePath("icons/icon-128.png")).toBe(false);
  expect(isExcludedArchivePath("background.js")).toBe(false);
});

test("isAllowedArchivePath restricts entries to expected build outputs and approved assets", () => {
  for (const allowed of [
    "manifest.json",
    "background.js",
    "content.js",
    "popup.js",
    "offscreen.js",
    "src/popup/popup.html",
    "src/offscreen/offscreen.html",
    "chunks/popup.sites-DAnljjre.js",
    "assets/popup-f0dUPG9F.css",
    "icons/icon-16.png",
    "icons/icon-32.png",
    "icons/icon-48.png",
    "icons/icon-128.png",
  ]) {
    expect(isAllowedArchivePath(allowed)).toBe(true);
  }

  for (const disallowed of [
    "icons/icon.svg",
    "production.env",
    "client_secret.json",
    "unexpected.txt",
    "chunks/nested/chunk.js",
    "assets/extra.png",
    "notes.md",
  ]) {
    expect(isAllowedArchivePath(disallowed)).toBe(false);
  }
});

test("createDeterministicZip produces identical bytes independent of input order", async () => {
  const entries = makeValidEntries("0.2.0.29");
  const reversed = [...entries].reverse();

  const zipA = await Effect.runPromise(createDeterministicZip(entries));
  const zipB = await Effect.runPromise(createDeterministicZip(reversed));
  expect(Buffer.from(zipA).equals(Buffer.from(zipB))).toBe(true);

  const parsed = await Effect.runPromise(readZipEntries(zipA));
  expect(parsed.map((entry) => entry.path)).toEqual(
    entries.map((entry) => entry.path).sort((a, b) => (a < b ? -1 : 1)),
  );
});

test("computeNormalizedBundleSha256 ignores manifest version only", async () => {
  const v1 = await Effect.runPromise(computeNormalizedBundleSha256(makeValidEntries("0.2.0.29")));
  const v2 = await Effect.runPromise(computeNormalizedBundleSha256(makeValidEntries("0.2.0.99")));
  expect(v1).toBe(v2);

  const modifiedEntries = makeValidEntries("0.2.0.99").map((entry) =>
    entry.path === "background.js" ? { ...entry, data: encoder.encode("console.log('changed');") } : entry,
  );
  const v3 = await Effect.runPromise(computeNormalizedBundleSha256(modifiedEntries));
  expect(v3).not.toBe(v1);

  const reorderedManifest = makeValidEntries("0.2.0.99").map((entry) =>
    entry.path === "manifest.json"
      ? {
          ...entry,
          data: encoder.encode(
            JSON.stringify({
              version: "0.2.0.100",
              side_panel: { default_path: "src/popup/popup.html" },
              background: { type: "module", service_worker: "background.js" },
              icons: {
                "128": "icons/icon-128.png",
                "48": "icons/icon-48.png",
                "32": "icons/icon-32.png",
                "16": "icons/icon-16.png",
              },
              name: "UI Annotator",
              manifest_version: 3,
            }),
          ),
        }
      : entry,
  );
  const v4 = await Effect.runPromise(computeNormalizedBundleSha256(reorderedManifest));
  expect(v4).toBe(v1);
});

test("packageDistDirectory excludes forbidden files and injectManifestVersion leaves source untouched", async () => {
  await withTempDir(async (dir) => {
    const distDir = join(dir, "dist");
    const outputA = join(dir, "out-a.zip");
    const outputB = join(dir, "out-b.zip");
    await writeFiles(distDir, [
      ...makeValidEntries("0.2.0"),
      { path: "icons/icon.svg", data: encoder.encode("<svg/>") },
      { path: ".env", data: encoder.encode("SECRET=abc") },
      { path: "production.env", data: encoder.encode("TOKEN=xyz") },
      { path: "client_secret.json", data: encoder.encode("{}") },
      { path: "unexpected.txt", data: encoder.encode("stray file") },
      { path: "content.js.map", data: encoder.encode("{}") },
      { path: "private.key", data: encoder.encode("key") },
    ]);

    await Effect.runPromise(injectManifestVersion(distDir, "0.2.0.42"));
    const metaA = await Effect.runPromise(
      packageDistDirectory({ distDir, outputPath: outputA, expectedVersion: "0.2.0.42" }),
    );
    const metaB = await Effect.runPromise(
      packageDistDirectory({ distDir, outputPath: outputB, expectedVersion: "0.2.0.42" }),
    );

    expect(metaA.sha256).toBe(metaB.sha256);
    expect(metaA.normalizedBundleSha256).toBe(metaB.normalizedBundleSha256);
    expect(metaA.version).toBe("0.2.0.42");

    const zipBytes = new Uint8Array(await readFile(outputA));
    const entries = await Effect.runPromise(readZipEntries(zipBytes));
    const paths = entries.map((entry) => entry.path);
    expect(paths).not.toContain("icons/icon.svg");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("production.env");
    expect(paths).not.toContain("client_secret.json");
    expect(paths).not.toContain("unexpected.txt");
    expect(paths).not.toContain("content.js.map");
    expect(paths).not.toContain("private.key");
  });
});

test("validateArchive rejects invalid manifest, icons, entrypoints, and forbidden entries", async () => {
  const validZip = await Effect.runPromise(createDeterministicZip(makeValidEntries("0.2.0.29")));
  const validated = await Effect.runPromise(validateArchive(validZip, "0.2.0.29"));
  expect(validated.version).toBe("0.2.0.29");

  const versionMismatch = await Effect.runPromiseExit(validateArchive(validZip, "0.2.0.30"));
  expect(versionMismatch._tag).toBe("Failure");

  const mv2Zip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "manifest.json"
          ? { ...entry, data: encoder.encode(makeManifest("0.2.0.29", { manifest_version: 2 })) }
          : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(mv2Zip)))._tag).toBe("Failure");

  const badPngZip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "icons/icon-128.png" ? { ...entry, data: encoder.encode("not a png") } : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(badPngZip)))._tag).toBe("Failure");

  const missingEntryZip = await Effect.runPromise(
    createDeterministicZip(makeValidEntries("0.2.0.29").filter((entry) => entry.path !== "content.js")),
  );
  expect((await Effect.runPromiseExit(validateArchive(missingEntryZip)))._tag).toBe("Failure");

  const forbiddenZip = await Effect.runPromise(
    createDeterministicZip([...makeValidEntries("0.2.0.29"), { path: "icons/icon.svg", data: encoder.encode("<svg/>") }]),
  );
  expect((await Effect.runPromiseExit(validateArchive(forbiddenZip)))._tag).toBe("Failure");

  for (const extraPath of ["production.env", "client_secret.json", "unexpected.txt"]) {
    const extraZip = await Effect.runPromise(
      createDeterministicZip([...makeValidEntries("0.2.0.29"), { path: extraPath, data: encoder.encode("bad") }]),
    );
    expect((await Effect.runPromiseExit(validateArchive(extraZip)))._tag).toBe("Failure");
  }

  const truncatedPngZip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "icons/icon-128.png" ? { ...entry, data: TRUNCATED_PNG } : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(truncatedPngZip)))._tag).toBe("Failure");

  const wrongSizePngZip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "icons/icon-128.png" ? { ...entry, data: makeValidPng(16) } : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(wrongSizePngZip)))._tag).toBe("Failure");

  const badCrcPng = makeValidPng(16).slice();
  badCrcPng[badCrcPng.length - 1] = badCrcPng[badCrcPng.length - 1]! ^ 0xff;
  const badCrcZip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "icons/icon-16.png" ? { ...entry, data: badCrcPng } : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(badCrcZip)))._tag).toBe("Failure");

  const badIdatPng = [
    PNG_SIGNATURE,
    makePngChunk(
      "IHDR",
      (() => {
        const ihdr = new Uint8Array(13);
        const view = new DataView(ihdr.buffer);
        view.setUint32(0, 16, false);
        view.setUint32(4, 16, false);
        ihdr[8] = 8;
        ihdr[9] = 2;
        return ihdr;
      })(),
    ),
    makePngChunk("IDAT", new Uint8Array([0x00, 0x01, 0x02, 0x03])),
    makePngChunk("IEND", new Uint8Array(0)),
  ];
  const badIdatBytes = new Uint8Array(badIdatPng.reduce((sum, chunk) => sum + chunk.length, 0));
  let badIdatOffset = 0;
  for (const chunk of badIdatPng) {
    badIdatBytes.set(chunk, badIdatOffset);
    badIdatOffset += chunk.length;
  }
  const badIdatZip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "icons/icon-16.png" ? { ...entry, data: badIdatBytes } : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(badIdatZip)))._tag).toBe("Failure");

  const trailingGarbage = new Uint8Array(makeValidPng(16).length + 4);
  trailingGarbage.set(makeValidPng(16), 0);
  const trailingZip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "icons/icon-16.png" ? { ...entry, data: trailingGarbage } : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(trailingZip)))._tag).toBe("Failure");

  const missingIendPng = makeValidPng(16).slice(0, -12);
  const missingIendZip = await Effect.runPromise(
    createDeterministicZip(
      makeValidEntries("0.2.0.29").map((entry) =>
        entry.path === "icons/icon-16.png" ? { ...entry, data: missingIendPng } : entry,
      ),
    ),
  );
  expect((await Effect.runPromiseExit(validateArchive(missingIendZip)))._tag).toBe("Failure");
});
