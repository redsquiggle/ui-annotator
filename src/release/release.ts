import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  type ArchiveMetadata,
  compareChromeVersions,
  parseChromeVersion,
} from "./archive.ts";

export const PINNED_PUBLISHER_ID = "7622bfe5-20bd-4c0c-b493-789ff43c3a6d";
export const PINNED_ITEM_ID = "bempklmmfkhlohhncjhemgkbhkjnejfo";
export const CHROME_WEB_STORE_DASHBOARD_URL = `https://chrome.google.com/webstore/devconsole/${PINNED_PUBLISHER_ID}/${PINNED_ITEM_ID}/edit`;
export const CHROME_WEB_STORE_LISTING_URL = `https://chromewebstore.google.com/detail/ui-annotator/${PINNED_ITEM_ID}`;
export const CHROME_WEB_STORE_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const CHROME_WEB_STORE_API_BASE = "https://chromewebstore.googleapis.com";

const REDACTED_MARKER = "[REDACTED]";
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 30;

export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", {
  message: Schema.String,
}) {}

export interface ChromeWebStoreCredentials {
  readonly clientId: Redacted.Redacted<string>;
  readonly clientSecret: Redacted.Redacted<string>;
  readonly refreshToken: Redacted.Redacted<string>;
}

export type ReleaseOutcome =
  | "dry_run"
  | "unchanged"
  | "submitted"
  | "already_submitted"
  | "already_published";

export interface ReleaseSummary {
  readonly outcome: ReleaseOutcome;
  readonly version: string;
  readonly state: string;
  readonly publisherId: string;
  readonly itemId: string;
  readonly dashboardUrl: string;
  readonly archive: {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly normalizedBundleSha256: string;
  };
}

const DistributionChannelSchema = Schema.Struct({
  crxVersion: Schema.optional(Schema.String),
  deployPercentage: Schema.optional(Schema.Number),
});

const ItemRevisionStatusSchema = Schema.Struct({
  state: Schema.optional(Schema.String),
  distributionChannels: Schema.optional(Schema.Array(DistributionChannelSchema)),
});

export const FetchStatusResponseSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  itemId: Schema.optional(Schema.String),
  lastAsyncUploadState: Schema.optional(Schema.String),
  publishedItemRevisionStatus: Schema.optional(ItemRevisionStatusSchema),
  submittedItemRevisionStatus: Schema.optional(ItemRevisionStatusSchema),
});
export type FetchStatusResponse = typeof FetchStatusResponseSchema.Type;

export const UploadResponseSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  itemId: Schema.optional(Schema.String),
  crxVersion: Schema.optional(Schema.String),
  uploadState: Schema.optional(Schema.String),
});
export type UploadResponse = typeof UploadResponseSchema.Type;

export const PublishResponseSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  itemId: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
});
export type PublishResponse = typeof PublishResponseSchema.Type;

const TokenResponseSchema = Schema.Struct({
  access_token: Schema.NonEmptyString,
});

const decodeFetchStatus = Schema.decodeUnknownEffect(FetchStatusResponseSchema);
const decodeUploadResponse = Schema.decodeUnknownEffect(UploadResponseSchema);
const decodePublishResponse = Schema.decodeUnknownEffect(PublishResponseSchema);
const decodeTokenResponse = Schema.decodeUnknownEffect(TokenResponseSchema);

const replaceAllLiteral = (input: string, secret: string): string => {
  if (secret.length === 0) return input;
  let result = input.split(secret).join(REDACTED_MARKER);
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret && encoded.length > 0) {
    result = result.split(encoded).join(REDACTED_MARKER);
  }
  return result;
};

/** Scrubs known credential strings and common OAuth token patterns from logs and errors. */
export const redactSecrets = (
  input: string,
  secrets: ReadonlyArray<string | Redacted.Redacted<string>> = [],
): string => {
  let output = input;
  for (const secret of secrets) {
    const raw = Redacted.isRedacted(secret) ? Redacted.value(secret) : secret;
    output = replaceAllLiteral(output, raw);
  }
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED_MARKER}`);
  output = output.replace(
    /("(?:access_token|refresh_token|client_secret|id_token)"\s*:\s*")[^"]*(")/gi,
    `$1${REDACTED_MARKER}$2`,
  );
  output = output.replace(
    /((?:^|[&\s])(?:access_token|refresh_token|client_secret|id_token)=)[^&\s]+/gi,
    `$1${REDACTED_MARKER}`,
  );
  return output;
};

export const assertPinnedTarget = (target?: {
  readonly publisherId?: string;
  readonly itemId?: string;
}): Effect.Effect<{ readonly publisherId: string; readonly itemId: string }, ReleaseError> => {
  const publisherId = target?.publisherId ?? PINNED_PUBLISHER_ID;
  const itemId = target?.itemId ?? PINNED_ITEM_ID;
  if (publisherId !== PINNED_PUBLISHER_ID) {
    return Effect.fail(
      new ReleaseError({
        message: `Refusing release for unexpected publisher "${publisherId}" (pinned to "${PINNED_PUBLISHER_ID}")`,
      }),
    );
  }
  if (itemId !== PINNED_ITEM_ID) {
    return Effect.fail(
      new ReleaseError({
        message: `Refusing release for unexpected item "${itemId}" (pinned to "${PINNED_ITEM_ID}")`,
      }),
    );
  }
  return Effect.succeed({ publisherId, itemId });
};

const assertPinnedResource = (response: { readonly name?: string | undefined; readonly itemId?: string | undefined }, context: string) => {
  const expectedName = `publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}`;
  if (response.itemId !== undefined && response.itemId !== PINNED_ITEM_ID) {
    return Effect.fail(
      new ReleaseError({
        message: `${context} returned unexpected itemId "${response.itemId}" (expected "${PINNED_ITEM_ID}")`,
      }),
    );
  }
  if (response.name !== undefined && response.name !== expectedName) {
    return Effect.fail(
      new ReleaseError({
        message: `${context} returned unexpected resource name "${response.name}" (expected "${expectedName}")`,
      }),
    );
  }
  return Effect.void;
};

const readCredentialsFromValues = (
  credentials: ChromeWebStoreCredentials,
): Effect.Effect<{
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  readonly secretList: ReadonlyArray<Redacted.Redacted<string>>;
}, ReleaseError> => {
  const clientId = Redacted.value(credentials.clientId).trim();
  const clientSecret = Redacted.value(credentials.clientSecret).trim();
  const refreshToken = Redacted.value(credentials.refreshToken).trim();
  const missing: Array<string> = [];
  if (clientId.length === 0) missing.push("CHROME_WEB_STORE_CLIENT_ID");
  if (clientSecret.length === 0) missing.push("CHROME_WEB_STORE_CLIENT_SECRET");
  if (refreshToken.length === 0) missing.push("CHROME_WEB_STORE_REFRESH_TOKEN");
  if (missing.length > 0) {
    return Effect.fail(
      new ReleaseError({
        message: `Missing required Chrome Web Store OAuth credentials: ${missing.join(", ")}`,
      }),
    );
  }
  return Effect.succeed({
    clientId,
    clientSecret,
    refreshToken,
    secretList: [credentials.clientId, credentials.clientSecret, credentials.refreshToken],
  });
};

export const credentialsFromEnv = (env: Readonly<Record<string, string | undefined>>): Effect.Effect<ChromeWebStoreCredentials, ReleaseError> => {
  const credentials: ChromeWebStoreCredentials = {
    clientId: Redacted.make(env["CHROME_WEB_STORE_CLIENT_ID"] ?? ""),
    clientSecret: Redacted.make(env["CHROME_WEB_STORE_CLIENT_SECRET"] ?? ""),
    refreshToken: Redacted.make(env["CHROME_WEB_STORE_REFRESH_TOKEN"] ?? ""),
  };
  return readCredentialsFromValues(credentials).pipe(Effect.as(credentials));
};

export class ChromeWebStoreClient extends Context.Service<
  ChromeWebStoreClient,
  {
    readonly fetchStatus: () => Effect.Effect<FetchStatusResponse, ReleaseError>;
    readonly uploadPackage: (zipBytes: Uint8Array) => Effect.Effect<UploadResponse, ReleaseError>;
    readonly submitForReview: () => Effect.Effect<PublishResponse, ReleaseError>;
  }
>()("ui-annotator/ChromeWebStoreClient") {}

const formatErrorCause = (cause: unknown, secrets: ReadonlyArray<string | Redacted.Redacted<string>>): string =>
  redactSecrets(cause instanceof Error ? cause.message : String(cause), secrets);

const resourcePath = `/v2/publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}`;

const executeAndDecodeJson = <A>(options: {
  readonly httpClient: HttpClient.HttpClient;
  readonly request: HttpClientRequest.HttpClientRequest;
  readonly operation: string;
  readonly secrets: ReadonlyArray<string | Redacted.Redacted<string>>;
  readonly decode: (input: unknown) => Effect.Effect<A, unknown>;
}): Effect.Effect<A, ReleaseError> =>
  Effect.gen(function* () {
    const response = yield* options.httpClient
      .execute(options.request)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({
              message: `${options.operation} failed: ${formatErrorCause(cause, options.secrets)}`,
            }),
        ),
      );
    const bodyText = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            message: `${options.operation} response read failed: ${formatErrorCause(cause, options.secrets)}`,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      const safeBody = redactSecrets(bodyText, options.secrets).slice(0, 500);
      return yield* new ReleaseError({
        message: `${options.operation} returned HTTP ${response.status}${safeBody.length > 0 ? `: ${safeBody}` : ""}`,
      });
    }
    const json = yield* Effect.try({
      try: () => JSON.parse(bodyText) as unknown,
      catch: (cause) =>
        new ReleaseError({
          message: `${options.operation} returned invalid JSON: ${formatErrorCause(cause, options.secrets)}`,
        }),
    });
    return yield* options.decode(json).pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            message: `${options.operation} returned unexpected payload: ${formatErrorCause(cause, options.secrets)}`,
          }),
      ),
    );
  });

/** Builds a Layer implementing `ChromeWebStoreClient` over an Effect `HttpClient`. */
export const makeChromeWebStoreLayer = (options: {
  readonly credentials: ChromeWebStoreCredentials;
  readonly publisherId?: string;
  readonly itemId?: string;
  readonly tokenUrl?: string;
  readonly apiBaseUrl?: string;
}): Layer.Layer<ChromeWebStoreClient, ReleaseError, HttpClient.HttpClient> =>
  Layer.effect(
    ChromeWebStoreClient,
    Effect.gen(function* () {
      yield* assertPinnedTarget({
        ...(options.publisherId !== undefined ? { publisherId: options.publisherId } : {}),
        ...(options.itemId !== undefined ? { itemId: options.itemId } : {}),
      });
      const creds = yield* readCredentialsFromValues(options.credentials);
      const httpClient = yield* HttpClient.HttpClient;
      const tokenUrl = options.tokenUrl ?? GOOGLE_OAUTH_TOKEN_URL;
      const apiBaseUrl = (options.apiBaseUrl ?? CHROME_WEB_STORE_API_BASE).replace(/\/+$/, "");
      let cachedAccessToken: Redacted.Redacted<string> | undefined;

      const allSecrets = (): ReadonlyArray<Redacted.Redacted<string>> =>
        cachedAccessToken ? [...creds.secretList, cachedAccessToken] : creds.secretList;

      const getAccessToken = (): Effect.Effect<Redacted.Redacted<string>, ReleaseError> =>
        Effect.gen(function* () {
          if (cachedAccessToken) return cachedAccessToken;
          const request = HttpClientRequest.post(tokenUrl).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bodyUrlParams({
              client_id: creds.clientId,
              client_secret: creds.clientSecret,
              refresh_token: creds.refreshToken,
              grant_type: "refresh_token",
            }),
          );
          const token = yield* executeAndDecodeJson({
            httpClient,
            request,
            operation: "OAuth token exchange",
            secrets: creds.secretList,
            decode: decodeTokenResponse,
          });
          cachedAccessToken = Redacted.make(token.access_token);
          return cachedAccessToken;
        });

      const fetchStatus = Effect.fn("ChromeWebStoreClient.fetchStatus")(function* () {
        const token = yield* getAccessToken();
        const request = HttpClientRequest.get(`${apiBaseUrl}${resourcePath}:fetchStatus`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(token),
        );
        const status = yield* executeAndDecodeJson({
          httpClient,
          request,
          operation: "Chrome Web Store fetchStatus",
          secrets: allSecrets(),
          decode: decodeFetchStatus,
        });
        yield* assertPinnedResource(status, "fetchStatus");
        return status;
      });

      const uploadPackage = Effect.fn("ChromeWebStoreClient.uploadPackage")(function* (zipBytes: Uint8Array) {
        const token = yield* getAccessToken();
        const request = HttpClientRequest.post(`${apiBaseUrl}/upload${resourcePath}:upload`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyUint8Array(zipBytes, "application/zip"),
        );
        const uploaded = yield* executeAndDecodeJson({
          httpClient,
          request,
          operation: "Chrome Web Store upload",
          secrets: allSecrets(),
          decode: decodeUploadResponse,
        });
        yield* assertPinnedResource(uploaded, "upload");
        return uploaded;
      });

      const submitForReview = Effect.fn("ChromeWebStoreClient.submitForReview")(function* () {
        const token = yield* getAccessToken();
        const request = HttpClientRequest.post(`${apiBaseUrl}${resourcePath}:publish`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe({ publishType: "DEFAULT_PUBLISH" }),
        );
        const published = yield* executeAndDecodeJson({
          httpClient,
          request,
          operation: "Chrome Web Store publish",
          secrets: allSecrets(),
          decode: decodePublishResponse,
        });
        yield* assertPinnedResource(published, "publish");
        return published;
      });

      return ChromeWebStoreClient.of({ fetchStatus, uploadPackage, submitForReview });
    }),
  );

export const makeDefaultChromeWebStoreLayer = (credentials: ChromeWebStoreCredentials) =>
  makeChromeWebStoreLayer({ credentials }).pipe(Layer.provide(FetchHttpClient.layer));

const revisionVersions = (revision: typeof ItemRevisionStatusSchema.Type | undefined): ReadonlyArray<string> =>
  (revision?.distributionChannels ?? [])
    .map((channel) => channel.crxVersion)
    .filter((version): version is string => version !== undefined);

const highestVersion = (versions: ReadonlyArray<string>): Effect.Effect<string | undefined, ReleaseError> =>
  Effect.gen(function* () {
    let highest: string | undefined;
    for (const version of versions) {
      if (highest === undefined) {
        yield* parseChromeVersion(version).pipe(
          Effect.mapError((error) => new ReleaseError({ message: error.message })),
        );
        highest = version;
        continue;
      }
      const cmp = yield* compareChromeVersions(version, highest).pipe(
        Effect.mapError((error) => new ReleaseError({ message: error.message })),
      );
      if (cmp > 0) highest = version;
    }
    return highest;
  });

const containsVersion = (
  versions: ReadonlyArray<string>,
  candidate: string,
): Effect.Effect<boolean, ReleaseError> =>
  Effect.gen(function* () {
    for (const version of versions) {
      const cmp = yield* compareChromeVersions(candidate, version).pipe(
        Effect.mapError((error) => new ReleaseError({ message: error.message })),
      );
      if (cmp === 0) return true;
    }
    return false;
  });

const buildSummary = (
  outcome: ReleaseOutcome,
  state: string,
  archive: ArchiveMetadata,
): ReleaseSummary => ({
  outcome,
  version: archive.version,
  state,
  publisherId: PINNED_PUBLISHER_ID,
  itemId: PINNED_ITEM_ID,
  dashboardUrl: CHROME_WEB_STORE_DASHBOARD_URL,
  archive: {
    path: archive.path,
    bytes: archive.bytes,
    sha256: archive.sha256,
    normalizedBundleSha256: archive.normalizedBundleSha256,
  },
});

const normalizeDigest = (digest: string | undefined): string | undefined => {
  const trimmed = digest?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

/** Produces a preflight dry-run summary without credentials or network access. */
export const runDryRunRelease = (archive: ArchiveMetadata): Effect.Effect<ReleaseSummary, ReleaseError> =>
  Effect.gen(function* () {
    yield* parseChromeVersion(archive.version).pipe(
      Effect.mapError((error) => new ReleaseError({ message: error.message })),
    );
    return buildSummary("dry_run", "DRY_RUN", archive);
  });

const pollUntilUploadCompletes = (options: {
  readonly client: ChromeWebStoreClient["Service"];
  readonly pollIntervalMs: number;
  readonly maxPollAttempts: number;
}): Effect.Effect<void, ReleaseError> =>
  Effect.gen(function* () {
    for (let attempt = 1; attempt <= options.maxPollAttempts; attempt += 1) {
      if (options.pollIntervalMs > 0) {
        yield* Effect.sleep(`${options.pollIntervalMs} millis`);
      }
      const status = yield* options.client.fetchStatus();
      const asyncState = status.lastAsyncUploadState;
      if (asyncState === "SUCCEEDED") return;
      if (asyncState === "FAILED" || asyncState === "NOT_FOUND") {
        return yield* new ReleaseError({
          message: `Async upload processing failed with state "${asyncState}"`,
        });
      }
      if (asyncState !== undefined && asyncState !== "IN_PROGRESS") {
        return yield* new ReleaseError({
          message: `Async upload processing reported unexpected state "${asyncState}"`,
        });
      }
    }
    return yield* new ReleaseError({
      message: `Async upload did not finish after ${options.maxPollAttempts} poll attempts`,
    });
  });

/** Checks store state, guards version/review invariants, uploads if changed, and submits with DEFAULT_PUBLISH. */
export const runLiveRelease = (options: {
  readonly archive: ArchiveMetadata;
  readonly zipBytes: Uint8Array;
  readonly previousDigest?: string | undefined;
  readonly publisherId?: string;
  readonly itemId?: string;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}): Effect.Effect<ReleaseSummary, ReleaseError, ChromeWebStoreClient> =>
  Effect.gen(function* () {
    yield* assertPinnedTarget({
      ...(options.publisherId !== undefined ? { publisherId: options.publisherId } : {}),
      ...(options.itemId !== undefined ? { itemId: options.itemId } : {}),
    });
    yield* parseChromeVersion(options.archive.version).pipe(
      Effect.mapError((error) => new ReleaseError({ message: error.message })),
    );

    const client = yield* ChromeWebStoreClient;
    const status = yield* client.fetchStatus();
    const submittedState = status.submittedItemRevisionStatus?.state;
    const submittedVersions = revisionVersions(status.submittedItemRevisionStatus);
    const publishedState = status.publishedItemRevisionStatus?.state;
    const publishedVersions = revisionVersions(status.publishedItemRevisionStatus);

    const candidateVersion = options.archive.version;

    // Exact-version idempotency first so retries recover cleanly without re-uploading.
    if (
      (submittedState === "PENDING_REVIEW" || submittedState === "STAGED") &&
      (yield* containsVersion(submittedVersions, candidateVersion))
    ) {
      return buildSummary("already_submitted", submittedState, options.archive);
    }

    if (publishedState === "PUBLISHED" && (yield* containsVersion(publishedVersions, candidateVersion))) {
      return buildSummary("already_published", "PUBLISHED", options.archive);
    }

    // Skip unchanged bundles when the normalized digest matches the last deployed digest.
    const previousDigest = normalizeDigest(options.previousDigest);
    if (previousDigest !== undefined && previousDigest === options.archive.normalizedBundleSha256.toLowerCase()) {
      return buildSummary("unchanged", publishedState ?? submittedState ?? "UNCHANGED", options.archive);
    }

    // Refuse to overwrite an active review for a different version.
    if (submittedState === "PENDING_REVIEW") {
      const activeVersions = submittedVersions.length > 0 ? submittedVersions.join(", ") : "unknown";
      return yield* new ReleaseError({
        message: `Cannot submit version ${candidateVersion}: version ${activeVersions} is already PENDING_REVIEW`,
      });
    }

    // Enforce strictly increasing versions relative to all remote revisions and channels.
    const highestPublished = yield* highestVersion(publishedVersions);
    const highestSubmitted = yield* highestVersion(submittedVersions);
    for (const [label, remoteVersion] of [
      ["published", highestPublished],
      ["submitted", highestSubmitted],
    ] as const) {
      if (remoteVersion === undefined) continue;
      const cmp = yield* compareChromeVersions(candidateVersion, remoteVersion).pipe(
        Effect.mapError((error) => new ReleaseError({ message: error.message })),
      );
      if (cmp <= 0) {
        return yield* new ReleaseError({
          message: `Refusing non-increasing version ${candidateVersion}: ${label} version is ${remoteVersion}`,
        });
      }
    }

    const uploaded = yield* client.uploadPackage(options.zipBytes);
    if (uploaded.crxVersion !== undefined) {
      const cmp = yield* compareChromeVersions(uploaded.crxVersion, candidateVersion).pipe(
        Effect.mapError((error) => new ReleaseError({ message: error.message })),
      );
      if (cmp !== 0) {
        return yield* new ReleaseError({
          message: `Uploaded package version "${uploaded.crxVersion}" does not match expected "${candidateVersion}"`,
        });
      }
    }

    if (uploaded.uploadState === "FAILED") {
      return yield* new ReleaseError({
        message: `Package upload failed for version ${candidateVersion}`,
      });
    }
    if (uploaded.uploadState === "IN_PROGRESS") {
      yield* pollUntilUploadCompletes({
        client,
        pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        maxPollAttempts: options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS,
      });
    } else if (uploaded.uploadState !== undefined && uploaded.uploadState !== "SUCCEEDED") {
      return yield* new ReleaseError({
        message: `Package upload returned unexpected uploadState "${uploaded.uploadState}"`,
      });
    }

    const published = yield* client.submitForReview();
    return buildSummary("submitted", published.state ?? "PENDING_REVIEW", options.archive);
  });

export const shouldPersistDigest = (outcome: ReleaseOutcome): boolean =>
  outcome === "submitted" || outcome === "already_submitted" || outcome === "already_published";
