import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { Effect, Redacted } from "effect";

import {
  ArchiveError,
  deriveChromeVersion,
  injectManifestVersion,
  packageDistDirectory,
  readManifestVersion,
} from "./archive.ts";
import {
  credentialsFromEnv,
  makeDefaultChromeWebStoreLayer,
  redactSecrets,
  ReleaseError,
  type ReleaseSummary,
  runDryRunRelease,
  runLiveRelease,
  shouldPersistDigest,
} from "./release.ts";

export interface CliOptions {
  readonly dryRun: boolean;
  readonly explicitVersion?: string | undefined;
  readonly previousDigest?: string | undefined;
  readonly digestFile?: string | undefined;
  readonly outputPath: string;
  readonly distDir: string;
  readonly manifestPath: string;
}

export const parseCliArgs = (argv: ReadonlyArray<string>, cwd = process.cwd()): Effect.Effect<CliOptions, ReleaseError> => {
  let dryRun = false;
  let explicitVersion: string | undefined;
  let previousDigest: string | undefined;
  let digestFile: string | undefined;
  let outputPath = resolve(cwd, "ui-annotator.zip");
  let distDir = resolve(cwd, "dist");
  const manifestPath = resolve(cwd, "public/manifest.json");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--version") {
      const value = argv[++i];
      if (!value) return Effect.fail(new ReleaseError({ message: "Missing value for --version" }));
      explicitVersion = value;
    } else if (arg === "--previous-digest") {
      const value = argv[++i];
      if (!value) return Effect.fail(new ReleaseError({ message: "Missing value for --previous-digest" }));
      previousDigest = value;
    } else if (arg === "--digest-file") {
      const value = argv[++i];
      if (!value) return Effect.fail(new ReleaseError({ message: "Missing value for --digest-file" }));
      digestFile = resolve(cwd, value);
    } else if (arg === "--output") {
      const value = argv[++i];
      if (!value) return Effect.fail(new ReleaseError({ message: "Missing value for --output" }));
      outputPath = resolve(cwd, value);
    } else if (arg === "--dist") {
      const value = argv[++i];
      if (!value) return Effect.fail(new ReleaseError({ message: "Missing value for --dist" }));
      distDir = resolve(cwd, value);
    } else {
      return Effect.fail(new ReleaseError({ message: `Unknown argument "${arg}"` }));
    }
  }

  return Effect.succeed({
    dryRun,
    explicitVersion,
    previousDigest,
    digestFile,
    outputPath,
    distDir,
    manifestPath,
  });
};

const readGitVersionContext = (cwd: string): Effect.Effect<{ readonly isShallow: boolean; readonly commitCount: number }, ArchiveError> =>
  Effect.try({
    try: () => {
      const shallowRaw = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
        cwd,
        encoding: "utf8",
      }).trim();
      const isShallow = shallowRaw === "true";
      const countRaw = execFileSync("git", ["rev-list", "--count", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).trim();
      const commitCount = Number(countRaw);
      return { isShallow, commitCount };
    },
    catch: (cause) =>
      new ArchiveError({
        message: `Failed to inspect git history: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

const runExtensionBuild = (cwd: string): Effect.Effect<void, ReleaseError> =>
  Effect.try({
    try: () => {
      execFileSync("bun", ["run", "build"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    },
    catch: (cause) =>
      new ReleaseError({
        message: `Extension build failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

const readOptionalDigestFile = (path: string | undefined): Effect.Effect<string | undefined, ReleaseError> => {
  if (!path) return Effect.succeed(undefined);
  return Effect.tryPromise({
    try: async () => {
      try {
        const text = (await readFile(path, "utf8")).trim();
        return text.length > 0 ? text : undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    catch: (cause) =>
      new ReleaseError({
        message: `Failed to read digest file "${path}": ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
};

const writeDigestFile = (path: string, digest: string): Effect.Effect<void, ReleaseError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${digest}\n`, "utf8");
    },
    catch: (cause) =>
      new ReleaseError({
        message: `Failed to write digest file "${path}": ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

export const runReleaseCommand = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd = process.cwd(),
): Effect.Effect<ReleaseSummary, ReleaseError> =>
  Effect.gen(function* () {
    const options = yield* parseCliArgs(argv, cwd);

    const baseVersion = yield* readManifestVersion(options.manifestPath).pipe(
      Effect.mapError((error) => new ReleaseError({ message: error.message })),
    );
    const gitContext =
      options.explicitVersion === undefined ? yield* readGitVersionContext(cwd).pipe(
        Effect.mapError((error) => new ReleaseError({ message: error.message })),
      ) : undefined;
    const targetVersion = yield* deriveChromeVersion({
      baseVersion,
      ...(gitContext !== undefined
        ? { commitCount: gitContext.commitCount, isShallow: gitContext.isShallow }
        : {}),
      ...(options.explicitVersion !== undefined ? { explicitVersion: options.explicitVersion } : {}),
    }).pipe(Effect.mapError((error) => new ReleaseError({ message: error.message })));

    yield* runExtensionBuild(cwd);
    yield* injectManifestVersion(options.distDir, targetVersion).pipe(
      Effect.mapError((error) => new ReleaseError({ message: error.message })),
    );
    const archive = yield* packageDistDirectory({
      distDir: options.distDir,
      outputPath: options.outputPath,
      expectedVersion: targetVersion,
    }).pipe(Effect.mapError((error) => new ReleaseError({ message: error.message })));

    if (options.dryRun) {
      return yield* runDryRunRelease(archive);
    }

    const credentials = yield* credentialsFromEnv(env);
    const zipBytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await readFile(archive.path)),
      catch: (cause) =>
        new ReleaseError({
          message: `Failed to read packaged archive "${archive.path}": ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    const fileDigest = yield* readOptionalDigestFile(options.digestFile);
    const previousDigest = options.previousDigest ?? fileDigest;

    const summary = yield* runLiveRelease({
      archive,
      zipBytes,
      previousDigest,
    }).pipe(Effect.provide(makeDefaultChromeWebStoreLayer(credentials)));

    if (options.digestFile && shouldPersistDigest(summary.outcome)) {
      yield* writeDigestFile(options.digestFile, summary.archive.normalizedBundleSha256);
    }

    return summary;
  });

if (import.meta.main) {
  const knownSecrets: Array<Redacted.Redacted<string>> = [
    Redacted.make(process.env["CHROME_WEB_STORE_CLIENT_ID"] ?? ""),
    Redacted.make(process.env["CHROME_WEB_STORE_CLIENT_SECRET"] ?? ""),
    Redacted.make(process.env["CHROME_WEB_STORE_REFRESH_TOKEN"] ?? ""),
  ];
  Effect.runPromise(runReleaseCommand(process.argv.slice(2)))
    .then((summary) => {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${redactSecrets(message, knownSecrets)}\n`);
      process.exit(1);
    });
}
