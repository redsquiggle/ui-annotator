import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { deflateRawSync, inflateRawSync, inflateSync } from "node:zlib";

import { Effect, Schema } from "effect";

export const REQUIRED_ICON_SIZES = ["16", "32", "48", "128"] as const;
export const REQUIRED_ENTRYPOINTS = [
  "background.js",
  "content.js",
  "src/popup/popup.html",
  "src/offscreen/offscreen.html",
] as const;

const MAX_CHROME_VERSION_SEGMENT = 65_535;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Fixed DOS timestamp: 1980-01-01 00:00:00 (earliest representable in ZIP format)
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_VERSION_MADE_BY_UNIX = 0x0314;
const ZIP_VERSION_NEEDED = 20;
const ZIP_REGULAR_FILE_ATTRS = (0o100644 << 16) >>> 0;
const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_HEADER_SIG = 0x02014b50;
const ZIP_END_RECORD_SIG = 0x06054b50;

export class ArchiveError extends Schema.TaggedError<ArchiveError>()("ArchiveError", {
  message: Schema.String,
}) {}

export type ChromeVersion = readonly [number, number, number, number];

export interface ZipEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

export interface ArchiveMetadata {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly normalizedBundleSha256: string;
  readonly version: string;
  readonly entryCount: number;
}

export const parseChromeVersion = (input: string): Effect.Effect<ChromeVersion, ArchiveError> => {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return Effect.fail(new ArchiveError({ message: "Chrome extension version must not be empty" }));
  }
  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4) {
    return Effect.fail(
      new ArchiveError({ message: `Chrome extension version must have 1 to 4 segments, got "${trimmed}"` }),
    );
  }
  const segments: Array<number> = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d*)$/.test(part)) {
      return Effect.fail(
        new ArchiveError({
          message: `Invalid Chrome extension version segment "${part}" in "${trimmed}" (must be an integer without leading zeros)`,
        }),
      );
    }
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CHROME_VERSION_SEGMENT) {
      return Effect.fail(
        new ArchiveError({
          message: `Chrome extension version segment "${part}" in "${trimmed}" must be between 0 and ${MAX_CHROME_VERSION_SEGMENT}`,
        }),
      );
    }
    segments.push(value);
  }
  while (segments.length < 4) segments.push(0);
  if (segments[0] === 0 && segments[1] === 0 && segments[2] === 0 && segments[3] === 0) {
    return Effect.fail(new ArchiveError({ message: `Chrome extension version "${trimmed}" cannot be all zeros` }));
  }
  return Effect.succeed([segments[0]!, segments[1]!, segments[2]!, segments[3]!] as const);
};

export const compareChromeVersions = (left: string, right: string): Effect.Effect<number, ArchiveError> =>
  Effect.gen(function* () {
    const a = yield* parseChromeVersion(left);
    const b = yield* parseChromeVersion(right);
    for (let i = 0; i < 4; i += 1) {
      if (a[i]! < b[i]!) return -1;
      if (a[i]! > b[i]!) return 1;
    }
    return 0;
  });

export const deriveChromeVersion = (options: {
  readonly baseVersion: string;
  readonly commitCount?: number;
  readonly isShallow?: boolean;
  readonly explicitVersion?: string;
}): Effect.Effect<string, ArchiveError> =>
  Effect.gen(function* () {
    if (options.explicitVersion !== undefined) {
      const explicit = options.explicitVersion.trim();
      yield* parseChromeVersion(explicit);
      return explicit;
    }
    if (options.isShallow) {
      return yield* new ArchiveError({
        message:
          "Cannot derive release version from a shallow git clone; fetch full history or pass --version explicitly",
      });
    }
    if (options.commitCount === undefined || !Number.isInteger(options.commitCount) || options.commitCount <= 0) {
      return yield* new ArchiveError({
        message: `Git commit count must be a positive integer, got ${String(options.commitCount)}`,
      });
    }
    const base = yield* parseChromeVersion(options.baseVersion);
    const candidate = `${base[0]}.${base[1]}.${base[2]}.${options.commitCount}`;
    yield* parseChromeVersion(candidate);
    return candidate;
  });

const normalizeEntryPath = (rawPath: string): string => rawPath.split(sep).join("/").replace(/^\.\//, "");

const ALLOWED_EXACT_ARCHIVE_PATHS = new Set<string>([
  "manifest.json",
  "background.js",
  "content.js",
  "popup.js",
  "offscreen.js",
  "src/popup/popup.html",
  "src/offscreen/offscreen.html",
  ...REQUIRED_ICON_SIZES.map((size) => `icons/icon-${size}.png`),
]);

const ALLOWED_ARCHIVE_PATTERNS: ReadonlyArray<RegExp> = [
  /^chunks\/[^/]+\.js$/,
  /^assets\/[^/]+\.css$/,
];

const isEnvFilename = (lower: string): boolean =>
  lower === ".env" || lower.startsWith(".env.") || lower.endsWith(".env");

const isUnsafeArchivePath = (rawPath: string): boolean => {
  if (rawPath.length === 0) return true;
  if (rawPath.startsWith("/") || rawPath.includes("\\") || rawPath.includes("\0")) return true;
  if (posix.isAbsolute(rawPath)) return true;
  const segments = rawPath.split("/");
  return segments.some((seg) => seg === "" || seg === "." || seg === "..");
};

/** Returns true for files that must never ship in the Chrome Web Store archive. */
export const isExcludedArchivePath = (rawPath: string): boolean => {
  const normalized = normalizeEntryPath(rawPath);
  if (normalized === "icons/icon.svg") return true;
  const parts = normalized.split("/");
  if (parts.some((part) => isEnvFilename(part.toLowerCase()))) return true;
  const base = parts[parts.length - 1] ?? "";
  const lower = base.toLowerCase();
  if (lower === ".ds_store" || lower === "thumbs.db") return true;
  if (lower.endsWith(".map")) return true;
  if (lower.includes("client_secret")) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(lower)) return true;
  if (
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx") ||
    lower.endsWith(".crt") ||
    lower.endsWith(".csr") ||
    lower.endsWith(".jks") ||
    lower.endsWith(".keystore") ||
    lower.endsWith(".secret") ||
    lower.endsWith(".secrets") ||
    lower === "credentials.json" ||
    lower === "secrets.json" ||
    lower === "secret.json" ||
    lower === "token.json"
  ) {
    return true;
  }
  return false;
};

/** Returns true only for expected build outputs and approved public assets. */
export const isAllowedArchivePath = (rawPath: string): boolean => {
  const normalized = normalizeEntryPath(rawPath);
  if (isUnsafeArchivePath(normalized) || isExcludedArchivePath(normalized)) return false;
  if (ALLOWED_EXACT_ARCHIVE_PATHS.has(normalized)) return true;
  return ALLOWED_ARCHIVE_PATTERNS.some((pattern) => pattern.test(normalized));
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (data: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const sortEntries = (entries: ReadonlyArray<ZipEntry>): Array<ZipEntry> =>
  [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** Builds a byte-for-byte deterministic ZIP archive without external zip binaries. */
export const createDeterministicZip = (entries: ReadonlyArray<ZipEntry>): Effect.Effect<Uint8Array, ArchiveError> =>
  Effect.gen(function* () {
    const sorted = sortEntries(entries);
    const seen = new Set<string>();
    const localChunks: Array<Uint8Array> = [];
    const centralChunks: Array<Uint8Array> = [];
    let offset = 0;

    for (const entry of sorted) {
      if (isUnsafeArchivePath(entry.path)) {
        return yield* new ArchiveError({ message: `Refusing unsafe archive path "${entry.path}"` });
      }
      if (seen.has(entry.path)) {
        return yield* new ArchiveError({ message: `Duplicate archive entry "${entry.path}"` });
      }
      seen.add(entry.path);

      const nameBytes = textEncoder.encode(entry.path);
      const checksum = crc32(entry.data);
      const compressed = entry.data.length === 0 ? entry.data : new Uint8Array(deflateRawSync(entry.data, { level: 9 }));
      const method = entry.data.length > 0 && compressed.length < entry.data.length ? 8 : 0;
      const payload = method === 8 ? compressed : entry.data;

      const localHeader = new Uint8Array(30 + nameBytes.length);
      const localView = new DataView(localHeader.buffer);
      localView.setUint32(0, ZIP_LOCAL_HEADER_SIG, true);
      localView.setUint16(4, ZIP_VERSION_NEEDED, true);
      localView.setUint16(6, ZIP_UTF8_FLAG, true);
      localView.setUint16(8, method, true);
      localView.setUint16(10, FIXED_DOS_TIME, true);
      localView.setUint16(12, FIXED_DOS_DATE, true);
      localView.setUint32(14, checksum, true);
      localView.setUint32(18, payload.length, true);
      localView.setUint32(22, entry.data.length, true);
      localView.setUint16(26, nameBytes.length, true);
      localView.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const centralView = new DataView(centralHeader.buffer);
      centralView.setUint32(0, ZIP_CENTRAL_HEADER_SIG, true);
      centralView.setUint16(4, ZIP_VERSION_MADE_BY_UNIX, true);
      centralView.setUint16(6, ZIP_VERSION_NEEDED, true);
      centralView.setUint16(8, ZIP_UTF8_FLAG, true);
      centralView.setUint16(10, method, true);
      centralView.setUint16(12, FIXED_DOS_TIME, true);
      centralView.setUint16(14, FIXED_DOS_DATE, true);
      centralView.setUint32(16, checksum, true);
      centralView.setUint32(20, payload.length, true);
      centralView.setUint32(24, entry.data.length, true);
      centralView.setUint16(28, nameBytes.length, true);
      centralView.setUint16(30, 0, true);
      centralView.setUint16(32, 0, true);
      centralView.setUint16(34, 0, true);
      centralView.setUint16(36, 0, true);
      centralView.setUint32(38, ZIP_REGULAR_FILE_ATTRS, true);
      centralView.setUint32(42, offset, true);
      centralHeader.set(nameBytes, 46);

      localChunks.push(localHeader, payload);
      centralChunks.push(centralHeader);
      offset += localHeader.length + payload.length;
    }

    const centralOffset = offset;
    let centralSize = 0;
    for (const chunk of centralChunks) centralSize += chunk.length;

    const endRecord = new Uint8Array(22);
    const endView = new DataView(endRecord.buffer);
    endView.setUint32(0, ZIP_END_RECORD_SIG, true);
    endView.setUint16(4, 0, true);
    endView.setUint16(6, 0, true);
    endView.setUint16(8, sorted.length, true);
    endView.setUint16(10, sorted.length, true);
    endView.setUint32(12, centralSize, true);
    endView.setUint32(16, centralOffset, true);
    endView.setUint16(20, 0, true);

    const totalSize = centralOffset + centralSize + endRecord.length;
    const output = new Uint8Array(totalSize);
    let cursor = 0;
    for (const chunk of localChunks) {
      output.set(chunk, cursor);
      cursor += chunk.length;
    }
    for (const chunk of centralChunks) {
      output.set(chunk, cursor);
      cursor += chunk.length;
    }
    output.set(endRecord, cursor);
    return output;
  });

/** Parses and CRC-verifies all entries from a ZIP archive. */
export const readZipEntries = (zipBytes: Uint8Array): Effect.Effect<Array<ZipEntry>, ArchiveError> =>
  Effect.gen(function* () {
    if (zipBytes.length < 22) {
      return yield* new ArchiveError({ message: "Archive is too small to be a valid ZIP file" });
    }
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    let eocdOffset = -1;
    const minOffset = Math.max(0, zipBytes.length - 22 - 0xffff);
    for (let i = zipBytes.length - 22; i >= minOffset; i -= 1) {
      if (view.getUint32(i, true) === ZIP_END_RECORD_SIG) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      return yield* new ArchiveError({ message: "Archive is missing ZIP end-of-central-directory record" });
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const centralSize = view.getUint32(eocdOffset + 12, true);
    const centralOffset = view.getUint32(eocdOffset + 16, true);
    if (centralOffset + centralSize > eocdOffset) {
      return yield* new ArchiveError({ message: "ZIP central directory bounds exceed archive size" });
    }

    const entries: Array<ZipEntry> = [];
    let cursor = centralOffset;
    for (let i = 0; i < totalEntries; i += 1) {
      if (cursor + 46 > centralOffset + centralSize || view.getUint32(cursor, true) !== ZIP_CENTRAL_HEADER_SIG) {
        return yield* new ArchiveError({ message: "Corrupted ZIP central directory entry" });
      }
      const method = view.getUint16(cursor + 10, true);
      const expectedCrc = view.getUint32(cursor + 16, true);
      const compressedSize = view.getUint32(cursor + 20, true);
      const uncompressedSize = view.getUint32(cursor + 24, true);
      const nameLength = view.getUint16(cursor + 28, true);
      const extraLength = view.getUint16(cursor + 30, true);
      const commentLength = view.getUint16(cursor + 32, true);
      const localOffset = view.getUint32(cursor + 42, true);
      const nameBytes = zipBytes.subarray(cursor + 46, cursor + 46 + nameLength);
      const path = textDecoder.decode(nameBytes);
      cursor += 46 + nameLength + extraLength + commentLength;

      if (localOffset + 30 > centralOffset || view.getUint32(localOffset, true) !== ZIP_LOCAL_HEADER_SIG) {
        return yield* new ArchiveError({ message: `Corrupted ZIP local header for "${path}"` });
      }
      const localNameLength = view.getUint16(localOffset + 26, true);
      const localExtraLength = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > centralOffset) {
        return yield* new ArchiveError({ message: `ZIP entry "${path}" exceeds archive bounds` });
      }
      const rawData = zipBytes.subarray(dataStart, dataEnd);
      let data: Uint8Array;
      if (method === 0) {
        data = rawData.slice();
      } else if (method === 8) {
        data = yield* Effect.try({
          try: () => new Uint8Array(inflateRawSync(rawData)),
          catch: (cause) =>
            new ArchiveError({
              message: `Failed to inflate ZIP entry "${path}": ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });
      } else {
        return yield* new ArchiveError({ message: `Unsupported ZIP compression method ${method} for "${path}"` });
      }
      if (data.length !== uncompressedSize) {
        return yield* new ArchiveError({ message: `ZIP entry "${path}" size mismatch` });
      }
      if (crc32(data) !== expectedCrc) {
        return yield* new ArchiveError({ message: `ZIP entry "${path}" CRC-32 mismatch` });
      }
      entries.push({ path, data });
    }
    return entries;
  });

const canonicalizeJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
};

/**
 * Computes a SHA-256 digest of the normalized bundle contents, ignoring only
 * `manifest.json`'s `version` field so builds with identical payloads match across
 * commit-count version bumps.
 */
export const computeNormalizedBundleSha256 = (
  entries: ReadonlyArray<ZipEntry>,
): Effect.Effect<string, ArchiveError> =>
  Effect.gen(function* () {
    const hash = createHash("sha256");
    for (const entry of sortEntries(entries)) {
      let contentBytes = entry.data;
      if (entry.path === "manifest.json") {
        const parsed = yield* Effect.try({
          try: () => JSON.parse(textDecoder.decode(entry.data)) as Record<string, unknown>,
          catch: (cause) =>
            new ArchiveError({
              message: `Failed to parse manifest.json while hashing bundle: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return yield* new ArchiveError({ message: "manifest.json must be a JSON object" });
        }
        const { version: _ignoredVersion, ...withoutVersion } = parsed;
        contentBytes = textEncoder.encode(JSON.stringify(canonicalizeJson(withoutVersion)));
      }
      hash.update(entry.path);
      hash.update("\0");
      hash.update(String(contentBytes.length));
      hash.update("\0");
      hash.update(contentBytes);
      hash.update("\n");
    }
    return hash.digest("hex");
  });

const VALID_PNG_BIT_DEPTHS: Readonly<Record<number, ReadonlySet<number>>> = {
  0: new Set([1, 2, 4, 8, 16]),
  2: new Set([8, 16]),
  3: new Set([1, 2, 4, 8]),
  4: new Set([8, 16]),
  6: new Set([8, 16]),
};

const PNG_CHANNELS: Readonly<Record<number, number>> = {
  0: 1,
  2: 3,
  3: 1,
  4: 2,
  6: 4,
};

const ADAM7_X_START = [0, 4, 0, 2, 0, 1, 0] as const;
const ADAM7_X_STEP = [8, 8, 4, 4, 2, 2, 1] as const;
const ADAM7_Y_START = [0, 0, 4, 0, 2, 0, 1] as const;
const ADAM7_Y_STEP = [8, 8, 8, 4, 4, 2, 2] as const;

const expectedPngImageDataLength = (
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
): number => {
  const channels = PNG_CHANNELS[colorType]!;
  const bitsPerPixel = channels * bitDepth;
  if (interlace === 0) {
    return height * (1 + Math.ceil((width * bitsPerPixel) / 8));
  }
  let total = 0;
  for (let pass = 0; pass < 7; pass += 1) {
    const passWidth = Math.ceil((width - ADAM7_X_START[pass]!) / ADAM7_X_STEP[pass]!);
    const passHeight = Math.ceil((height - ADAM7_Y_START[pass]!) / ADAM7_Y_STEP[pass]!);
    if (passWidth > 0 && passHeight > 0) {
      total += passHeight * (1 + Math.ceil((passWidth * bitsPerPixel) / 8));
    }
  }
  return total;
};

const isAsciiLetter = (byte: number): boolean =>
  (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);

const validatePngIcon = (
  data: Uint8Array,
  expectedSize: number,
  iconPath: string,
): Effect.Effect<void, ArchiveError> =>
  Effect.gen(function* () {
    if (data.length < PNG_MAGIC.length + 12 || !PNG_MAGIC.every((byte, index) => data[index] === byte)) {
      return yield* new ArchiveError({ message: `Icon "${iconPath}" is not a valid PNG file` });
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let offset = PNG_MAGIC.length;
    let sawIhdr = false;
    let sawIend = false;
    let ihdr:
      | {
          readonly width: number;
          readonly height: number;
          readonly bitDepth: number;
          readonly colorType: number;
          readonly interlace: number;
        }
      | undefined;
    const idatChunks: Array<Uint8Array> = [];

    while (offset < data.length) {
      if (offset + 12 > data.length) {
        return yield* new ArchiveError({ message: `Icon "${iconPath}" has a truncated PNG chunk header` });
      }
      const chunkLength = view.getUint32(offset, false);
      const chunkEnd = offset + 12 + chunkLength;
      if (chunkLength > 0x7fffffff || chunkEnd > data.length) {
        return yield* new ArchiveError({ message: `Icon "${iconPath}" has a truncated PNG chunk payload` });
      }
      const typeBytes = data.subarray(offset + 4, offset + 8);
      if (!typeBytes.every(isAsciiLetter)) {
        return yield* new ArchiveError({ message: `Icon "${iconPath}" has an invalid PNG chunk type` });
      }
      const chunkType = String.fromCharCode(typeBytes[0]!, typeBytes[1]!, typeBytes[2]!, typeBytes[3]!);
      const chunkDataStart = offset + 8;
      const chunkDataEnd = chunkDataStart + chunkLength;
      const expectedCrc = view.getUint32(chunkDataEnd, false);
      const actualCrc = crc32(data.subarray(offset + 4, chunkDataEnd));
      if (actualCrc !== expectedCrc) {
        return yield* new ArchiveError({
          message: `Icon "${iconPath}" has a corrupted CRC-32 checksum in PNG chunk "${chunkType}"`,
        });
      }

      if (!sawIhdr) {
        if (chunkType !== "IHDR" || chunkLength !== 13) {
          return yield* new ArchiveError({ message: `Icon "${iconPath}" is missing a valid leading PNG IHDR chunk` });
        }
        const width = view.getUint32(chunkDataStart, false);
        const height = view.getUint32(chunkDataStart + 4, false);
        const bitDepth = data[chunkDataStart + 8]!;
        const colorType = data[chunkDataStart + 9]!;
        const compression = data[chunkDataStart + 10]!;
        const filter = data[chunkDataStart + 11]!;
        const interlace = data[chunkDataStart + 12]!;

        if (width === 0 || height === 0) {
          return yield* new ArchiveError({ message: `Icon "${iconPath}" has invalid zero PNG dimensions` });
        }
        if (width !== expectedSize || height !== expectedSize) {
          return yield* new ArchiveError({
            message: `Icon "${iconPath}" dimensions ${width}x${height} do not match manifest size ${expectedSize}x${expectedSize}`,
          });
        }
        const allowedBitDepths = VALID_PNG_BIT_DEPTHS[colorType];
        if (!allowedBitDepths || !allowedBitDepths.has(bitDepth)) {
          return yield* new ArchiveError({
            message: `Icon "${iconPath}" has invalid PNG colorType/bitDepth (${colorType}/${bitDepth})`,
          });
        }
        if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
          return yield* new ArchiveError({
            message: `Icon "${iconPath}" has unsupported PNG compression/filter/interlace settings`,
          });
        }
        sawIhdr = true;
        ihdr = { width, height, bitDepth, colorType, interlace };
      } else if (chunkType === "IHDR") {
        return yield* new ArchiveError({ message: `Icon "${iconPath}" contains duplicate PNG IHDR chunks` });
      } else if (chunkType === "IDAT") {
        idatChunks.push(data.subarray(chunkDataStart, chunkDataEnd));
      } else if (chunkType === "IEND") {
        if (chunkLength !== 0) {
          return yield* new ArchiveError({ message: `Icon "${iconPath}" has a non-empty PNG IEND chunk` });
        }
        if (chunkEnd !== data.length) {
          return yield* new ArchiveError({ message: `Icon "${iconPath}" has trailing data after PNG IEND chunk` });
        }
        sawIend = true;
        break;
      }

      offset = chunkEnd;
    }

    if (!sawIhdr || !ihdr) {
      return yield* new ArchiveError({ message: `Icon "${iconPath}" is missing a PNG IHDR chunk` });
    }
    if (!sawIend) {
      return yield* new ArchiveError({ message: `Icon "${iconPath}" is missing a PNG IEND terminator chunk` });
    }
    if (idatChunks.length === 0) {
      return yield* new ArchiveError({ message: `Icon "${iconPath}" is missing PNG IDAT image data` });
    }

    const totalIdatLength = idatChunks.reduce((sum, chunk) => sum + chunk.length, 0);
    if (totalIdatLength === 0) {
      return yield* new ArchiveError({ message: `Icon "${iconPath}" has empty PNG IDAT image data` });
    }
    const idat = new Uint8Array(totalIdatLength);
    let cursor = 0;
    for (const chunk of idatChunks) {
      idat.set(chunk, cursor);
      cursor += chunk.length;
    }

    const expectedBytes = expectedPngImageDataLength(
      ihdr.width,
      ihdr.height,
      ihdr.bitDepth,
      ihdr.colorType,
      ihdr.interlace,
    );
    const inflated = yield* Effect.try({
      try: () => new Uint8Array(inflateSync(idat, { maxOutputLength: expectedBytes })),
      catch: (cause) =>
        new ArchiveError({
          message: `Icon "${iconPath}" has corrupted PNG IDAT data: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    if (inflated.length !== expectedBytes) {
      return yield* new ArchiveError({
        message: `Icon "${iconPath}" decoded PNG image length ${inflated.length} does not match expected ${expectedBytes}`,
      });
    }
  });

const parseJsonObject = (bytes: Uint8Array, label: string): Effect.Effect<Record<string, unknown>, ArchiveError> =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: () => JSON.parse(textDecoder.decode(bytes)) as unknown,
      catch: (cause) =>
        new ArchiveError({
          message: `Failed to parse ${label}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return yield* new ArchiveError({ message: `${label} must be a JSON object` });
    }
    return parsed as Record<string, unknown>;
  });

/** Validates a built release ZIP against Chrome Web Store MV3 and security requirements. */
export const validateArchive = (
  zipBytes: Uint8Array,
  expectedVersion?: string,
): Effect.Effect<{ readonly entries: ReadonlyArray<ZipEntry>; readonly version: string; readonly normalizedBundleSha256: string }, ArchiveError> =>
  Effect.gen(function* () {
    const entries = yield* readZipEntries(zipBytes);
    const entryMap = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (isUnsafeArchivePath(entry.path)) {
        return yield* new ArchiveError({ message: `Archive contains unsafe path "${entry.path}"` });
      }
      if (isExcludedArchivePath(entry.path)) {
        return yield* new ArchiveError({ message: `Archive contains forbidden file "${entry.path}"` });
      }
      if (!isAllowedArchivePath(entry.path)) {
        return yield* new ArchiveError({ message: `Archive contains unexpected file "${entry.path}"` });
      }
      if (entryMap.has(entry.path)) {
        return yield* new ArchiveError({ message: `Archive contains duplicate entry "${entry.path}"` });
      }
      entryMap.set(entry.path, entry.data);
    }

    const manifestBytes = entryMap.get("manifest.json");
    if (!manifestBytes) {
      return yield* new ArchiveError({ message: "Archive is missing root manifest.json" });
    }
    const manifest = yield* parseJsonObject(manifestBytes, "manifest.json");
    if (manifest["manifest_version"] !== 3) {
      return yield* new ArchiveError({
        message: `Expected manifest_version 3, got ${String(manifest["manifest_version"])}`,
      });
    }
    const version = manifest["version"];
    if (typeof version !== "string") {
      return yield* new ArchiveError({ message: "manifest.json is missing a string version" });
    }
    yield* parseChromeVersion(version);
    if (expectedVersion !== undefined && version !== expectedVersion) {
      return yield* new ArchiveError({
        message: `Archive manifest version "${version}" does not match expected version "${expectedVersion}"`,
      });
    }

    const icons = manifest["icons"];
    if (icons === null || typeof icons !== "object" || Array.isArray(icons)) {
      return yield* new ArchiveError({ message: "manifest.json is missing icons mapping" });
    }
    const iconRecord = icons as Record<string, unknown>;
    for (const size of REQUIRED_ICON_SIZES) {
      const iconPath = iconRecord[size];
      if (typeof iconPath !== "string" || iconPath.length === 0) {
        return yield* new ArchiveError({ message: `manifest.json is missing icon size "${size}"` });
      }
      const iconBytes = entryMap.get(iconPath);
      if (!iconBytes || iconBytes.length === 0) {
        return yield* new ArchiveError({ message: `Archive is missing icon file "${iconPath}"` });
      }
      if (!iconPath.toLowerCase().endsWith(".png")) {
        return yield* new ArchiveError({ message: `Icon "${iconPath}" is not a valid PNG file` });
      }
      yield* validatePngIcon(iconBytes, Number(size), iconPath);
    }

    for (const entrypoint of REQUIRED_ENTRYPOINTS) {
      const bytes = entryMap.get(entrypoint);
      if (!bytes || bytes.length === 0) {
        return yield* new ArchiveError({ message: `Archive is missing required entrypoint "${entrypoint}"` });
      }
    }

    const background = manifest["background"];
    if (background && typeof background === "object" && !Array.isArray(background)) {
      const serviceWorker = (background as Record<string, unknown>)["service_worker"];
      if (typeof serviceWorker === "string" && !entryMap.has(serviceWorker)) {
        return yield* new ArchiveError({ message: `Archive is missing background service worker "${serviceWorker}"` });
      }
    }
    const sidePanel = manifest["side_panel"];
    if (sidePanel && typeof sidePanel === "object" && !Array.isArray(sidePanel)) {
      const defaultPath = (sidePanel as Record<string, unknown>)["default_path"];
      if (typeof defaultPath === "string" && !entryMap.has(defaultPath)) {
        return yield* new ArchiveError({ message: `Archive is missing side_panel default_path "${defaultPath}"` });
      }
    }

    const normalizedBundleSha256 = yield* computeNormalizedBundleSha256(entries);
    return { entries, version, normalizedBundleSha256 };
  });

const collectFiles = async (rootDir: string, currentDir: string): Promise<Array<string>> => {
  const dirents = await readdir(currentDir, { withFileTypes: true });
  const results: Array<string> = [];
  for (const dirent of dirents) {
    const fullPath = resolve(currentDir, dirent.name);
    if (dirent.isDirectory()) {
      results.push(...(await collectFiles(rootDir, fullPath)));
    } else if (dirent.isFile()) {
      results.push(normalizeEntryPath(relative(rootDir, fullPath)));
    }
  }
  return results;
};

/** Reads the base version from `public/manifest.json` without mutating it. */
export const readManifestVersion = (manifestPath: string): Effect.Effect<string, ArchiveError> =>
  Effect.gen(function* () {
    const raw = yield* Effect.tryPromise({
      try: () => readFile(manifestPath),
      catch: (cause) =>
        new ArchiveError({
          message: `Failed to read manifest at "${manifestPath}": ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    const manifest = yield* parseJsonObject(new Uint8Array(raw), manifestPath);
    const version = manifest["version"];
    if (typeof version !== "string") {
      return yield* new ArchiveError({ message: `Manifest at "${manifestPath}" is missing a string version` });
    }
    yield* parseChromeVersion(version);
    return version;
  });

/** Updates `dist/manifest.json` with the derived release version without touching tracked source files. */
export const injectManifestVersion = (distDir: string, version: string): Effect.Effect<void, ArchiveError> =>
  Effect.gen(function* () {
    yield* parseChromeVersion(version);
    const distManifestPath = resolve(distDir, "manifest.json");
    const raw = yield* Effect.tryPromise({
      try: () => readFile(distManifestPath),
      catch: (cause) =>
        new ArchiveError({
          message: `Failed to read built manifest at "${distManifestPath}": ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    const manifest = yield* parseJsonObject(new Uint8Array(raw), distManifestPath);
    const updated = { ...manifest, version };
    yield* Effect.tryPromise({
      try: () => writeFile(distManifestPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8"),
      catch: (cause) =>
        new ArchiveError({
          message: `Failed to write built manifest at "${distManifestPath}": ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
  });

/** Packages `distDir` into a deterministic, validated ZIP archive at `outputPath`. */
export const packageDistDirectory = (options: {
  readonly distDir: string;
  readonly outputPath: string;
  readonly expectedVersion?: string;
}): Effect.Effect<ArchiveMetadata, ArchiveError> =>
  Effect.gen(function* () {
    const filePaths = yield* Effect.tryPromise({
      try: () => collectFiles(options.distDir, options.distDir),
      catch: (cause) =>
        new ArchiveError({
          message: `Failed to list files in "${options.distDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    const includedPaths = filePaths.filter((entryPath) => isAllowedArchivePath(entryPath)).sort();
    const entries: Array<ZipEntry> = [];
    for (const entryPath of includedPaths) {
      const data = yield* Effect.tryPromise({
        try: () => readFile(resolve(options.distDir, entryPath)),
        catch: (cause) =>
          new ArchiveError({
            message: `Failed to read "${entryPath}" from "${options.distDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
      entries.push({ path: entryPath, data: new Uint8Array(data) });
    }
    const zipBytes = yield* createDeterministicZip(entries);
    const validated = yield* validateArchive(zipBytes, options.expectedVersion);

    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(options.outputPath), { recursive: true });
        await writeFile(options.outputPath, zipBytes);
      },
      catch: (cause) =>
        new ArchiveError({
          message: `Failed to write archive to "${options.outputPath}": ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });

    return {
      path: options.outputPath,
      bytes: zipBytes.length,
      sha256: sha256Hex(zipBytes),
      normalizedBundleSha256: validated.normalizedBundleSha256,
      version: validated.version,
      entryCount: validated.entries.length,
    };
  });
