import { expect, test } from "bun:test";

import { Effect, Exit, Layer, Redacted } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

import type { ArchiveMetadata } from "./archive.ts";
import {
  assertPinnedTarget,
  CHROME_WEB_STORE_DASHBOARD_URL,
  ChromeWebStoreClient,
  type ChromeWebStoreCredentials,
  type FetchStatusResponse,
  GOOGLE_OAUTH_TOKEN_URL,
  makeChromeWebStoreLayer,
  PINNED_ITEM_ID,
  PINNED_PUBLISHER_ID,
  redactSecrets,
  runDryRunRelease,
  runLiveRelease,
  shouldPersistDigest,
} from "./release.ts";

const makeArchive = (overrides: Partial<ArchiveMetadata> = {}): ArchiveMetadata => ({
  path: "/tmp/ui-annotator.zip",
  bytes: 1234,
  sha256: "aaaa1111",
  normalizedBundleSha256: "bbbb2222",
  version: "0.2.0.30",
  entryCount: 9,
  ...overrides,
});

const TEST_CREDENTIALS: ChromeWebStoreCredentials = {
  clientId: Redacted.make("test-client-id-secret"),
  clientSecret: Redacted.make("test-client-secret-value/with+chars="),
  refreshToken: Redacted.make("test-refresh-token-value"),
};

type RecordedRequest = {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly body: unknown;
};

const readBody = (request: HttpClientRequest.HttpClientRequest): unknown => {
  if (request.body._tag === "Uint8Array") {
    const text = new TextDecoder().decode(request.body.body);
    if (request.body.contentType?.includes("application/json")) {
      return JSON.parse(text) as unknown;
    }
    if (request.body.contentType?.includes("application/x-www-form-urlencoded")) {
      return text;
    }
    return request.body.body;
  }
  return undefined;
};

const makeFakeHttpLayer = (
  handler: (req: RecordedRequest) => { readonly status: number; readonly body: unknown },
  recorded: Array<RecordedRequest>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const entry: RecordedRequest = {
        method: request.method,
        url: url.toString(),
        authorization: request.headers["authorization"],
        contentType: request.headers["content-type"],
        body: readBody(request),
      };
      recorded.push(entry);
      const reply = handler(entry);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), {
            status: reply.status,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }),
  );

const makeMockClientLayer = (handlers: {
  readonly statuses: ReadonlyArray<FetchStatusResponse>;
  readonly upload?: { readonly crxVersion?: string; readonly uploadState?: string };
  readonly publish?: { readonly state?: string };
  readonly calls?: Array<string>;
}) => {
  let statusIndex = 0;
  return Layer.succeed(
    ChromeWebStoreClient,
    ChromeWebStoreClient.of({
      fetchStatus: () => {
        handlers.calls?.push("fetchStatus");
        const next = handlers.statuses[Math.min(statusIndex, handlers.statuses.length - 1)]!;
        statusIndex += 1;
        return Effect.succeed(next);
      },
      uploadPackage: () => {
        handlers.calls?.push("upload");
        return Effect.succeed({
          itemId: PINNED_ITEM_ID,
          name: `publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}`,
          ...handlers.upload,
        });
      },
      submitForReview: () => {
        handlers.calls?.push("publish");
        return Effect.succeed({
          itemId: PINNED_ITEM_ID,
          name: `publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}`,
          state: "PENDING_REVIEW",
          ...handlers.publish,
        });
      },
    }),
  );
};

test("redactSecrets scrubs raw, encoded, bearer, and JSON/form secret values", () => {
  const input = [
    `client_secret=${encodeURIComponent(Redacted.value(TEST_CREDENTIALS.clientSecret))}`,
    `raw=${Redacted.value(TEST_CREDENTIALS.refreshToken)}`,
    `Authorization: Bearer ya29.super-secret-access-token`,
    `{"access_token":"tok123","refresh_token":"ref456","client_secret":"sec789"}`,
  ].join(" ");

  const redacted = redactSecrets(input, [TEST_CREDENTIALS.clientSecret, TEST_CREDENTIALS.refreshToken]);
  expect(redacted).not.toContain(Redacted.value(TEST_CREDENTIALS.clientSecret));
  expect(redacted).not.toContain(encodeURIComponent(Redacted.value(TEST_CREDENTIALS.clientSecret)));
  expect(redacted).not.toContain(Redacted.value(TEST_CREDENTIALS.refreshToken));
  expect(redacted).not.toContain("ya29.super-secret-access-token");
  expect(redacted).not.toContain("tok123");
  expect(redacted).not.toContain("ref456");
  expect(redacted).not.toContain("sec789");
  expect(redacted).toContain("[REDACTED]");
});

test("assertPinnedTarget rejects mismatched publisherId or itemId", async () => {
  expect(await Effect.runPromise(assertPinnedTarget())).toEqual({
    publisherId: PINNED_PUBLISHER_ID,
    itemId: PINNED_ITEM_ID,
  });
  expect((await Effect.runPromiseExit(assertPinnedTarget({ publisherId: "wrong-pub" })))._tag).toBe("Failure");
  expect((await Effect.runPromiseExit(assertPinnedTarget({ itemId: "wrong-item" })))._tag).toBe("Failure");
});

test("runDryRunRelease returns summary with no credentials or network calls", async () => {
  const archive = makeArchive();
  const summary = await Effect.runPromise(runDryRunRelease(archive));
  expect(summary).toEqual({
    outcome: "dry_run",
    version: "0.2.0.30",
    state: "DRY_RUN",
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
  expect(shouldPersistDigest("dry_run")).toBe(false);
});

test("makeChromeWebStoreLayer calls v2 endpoints with DEFAULT_PUBLISH and redacts HTTP errors", async () => {
  const recorded: Array<RecordedRequest> = [];
  const layer = makeChromeWebStoreLayer({ credentials: TEST_CREDENTIALS }).pipe(
    Layer.provide(
      makeFakeHttpLayer((req) => {
        if (req.url === GOOGLE_OAUTH_TOKEN_URL) {
          return { status: 200, body: { access_token: "access-token-secret-xyz" } };
        }
        if (req.url.endsWith(":fetchStatus")) {
          return {
            status: 200,
            body: {
              name: `publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}`,
              itemId: PINNED_ITEM_ID,
              publishedItemRevisionStatus: {
                state: "PUBLISHED",
                distributionChannels: [{ crxVersion: "0.2.0" }],
              },
            },
          };
        }
        if (req.url.endsWith(":upload")) {
          return {
            status: 200,
            body: {
              name: `publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}`,
              itemId: PINNED_ITEM_ID,
              crxVersion: "0.2.0.30",
              uploadState: "SUCCEEDED",
            },
          };
        }
        if (req.url.endsWith(":publish")) {
          return {
            status: 200,
            body: {
              name: `publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}`,
              itemId: PINNED_ITEM_ID,
              state: "PENDING_REVIEW",
            },
          };
        }
        return { status: 404, body: { error: "unexpected" } };
      }, recorded),
    ),
  );

  const summary = await Effect.runPromise(
    runLiveRelease({ archive: makeArchive(), zipBytes: new Uint8Array([1, 2, 3]) }).pipe(Effect.provide(layer)),
  );
  expect(summary.outcome).toBe("submitted");
  expect(summary.state).toBe("PENDING_REVIEW");
  expect(shouldPersistDigest(summary.outcome)).toBe(true);

  expect(recorded.map((req) => `${req.method} ${req.url}`)).toEqual([
    `POST ${GOOGLE_OAUTH_TOKEN_URL}`,
    `GET https://chromewebstore.googleapis.com/v2/publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}:fetchStatus`,
    `POST https://chromewebstore.googleapis.com/upload/v2/publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}:upload`,
    `POST https://chromewebstore.googleapis.com/v2/publishers/${PINNED_PUBLISHER_ID}/items/${PINNED_ITEM_ID}:publish`,
  ]);
  expect(recorded[3]?.body).toEqual({ publishType: "DEFAULT_PUBLISH" });
  expect(recorded[1]?.authorization).toBe("Bearer access-token-secret-xyz");

  // OAuth failure body must never leak credentials.
  const failingRecorded: Array<RecordedRequest> = [];
  const failingLayer = makeChromeWebStoreLayer({ credentials: TEST_CREDENTIALS }).pipe(
    Layer.provide(
      makeFakeHttpLayer(
        () => ({
          status: 401,
          body: `invalid client_secret=${Redacted.value(TEST_CREDENTIALS.clientSecret)} refresh=${Redacted.value(TEST_CREDENTIALS.refreshToken)}`,
        }),
        failingRecorded,
      ),
    ),
  );
  const exit = await Effect.runPromiseExit(
    runLiveRelease({ archive: makeArchive(), zipBytes: new Uint8Array([1]) }).pipe(Effect.provide(failingLayer)),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const text = String(exit.cause);
    expect(text).not.toContain(Redacted.value(TEST_CREDENTIALS.clientSecret));
    expect(text).not.toContain(Redacted.value(TEST_CREDENTIALS.refreshToken));
    expect(text).toContain("[REDACTED]");
  }
});

test("makeChromeWebStoreLayer rejects mismatched resource itemId returned by API", async () => {
  const recorded: Array<RecordedRequest> = [];
  const layer = makeChromeWebStoreLayer({ credentials: TEST_CREDENTIALS }).pipe(
    Layer.provide(
      makeFakeHttpLayer((req) => {
        if (req.url === GOOGLE_OAUTH_TOKEN_URL) return { status: 200, body: { access_token: "tok" } };
        return {
          status: 200,
          body: { itemId: "other-item-id", name: `publishers/${PINNED_PUBLISHER_ID}/items/other-item-id` },
        };
      }, recorded),
    ),
  );
  const exit = await Effect.runPromiseExit(
    runLiveRelease({ archive: makeArchive(), zipBytes: new Uint8Array([1]) }).pipe(Effect.provide(layer)),
  );
  expect(exit._tag).toBe("Failure");
});

test("runLiveRelease skips unchanged bundle digests even when previous revision is PENDING_REVIEW", async () => {
  const calls: Array<string> = [];
  const layer = makeMockClientLayer({
    calls,
    statuses: [
      {
        publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: [{ crxVersion: "0.2.0" }] },
        submittedItemRevisionStatus: { state: "PENDING_REVIEW", distributionChannels: [{ crxVersion: "0.2.0.29" }] },
      },
    ],
  });
  const summary = await Effect.runPromise(
    runLiveRelease({
      archive: makeArchive({ version: "0.2.0.30", normalizedBundleSha256: "BBBB2222" }),
      zipBytes: new Uint8Array([1]),
      previousDigest: "bbbb2222",
    }).pipe(Effect.provide(layer)),
  );
  expect(summary.outcome).toBe("unchanged");
  expect(calls).toEqual(["fetchStatus"]);
  expect(shouldPersistDigest("unchanged")).toBe(false);
});

test("runLiveRelease exits cleanly when exact version is PENDING_REVIEW, STAGED, or PUBLISHED", async () => {
  for (const [state, expectedOutcome] of [
    ["PENDING_REVIEW", "already_submitted"],
    ["STAGED", "already_submitted"],
  ] as const) {
    const calls: Array<string> = [];
    const layer = makeMockClientLayer({
      calls,
      statuses: [{ submittedItemRevisionStatus: { state, distributionChannels: [{ crxVersion: "0.2.0.30" }] } }],
    });
    const summary = await Effect.runPromise(
      runLiveRelease({ archive: makeArchive(), zipBytes: new Uint8Array([1]) }).pipe(Effect.provide(layer)),
    );
    expect(summary.outcome).toBe(expectedOutcome);
    expect(summary.state).toBe(state);
    expect(calls).toEqual(["fetchStatus"]);
    expect(shouldPersistDigest(summary.outcome)).toBe(true);
  }

  const calls: Array<string> = [];
  const publishedLayer = makeMockClientLayer({
    calls,
    statuses: [
      { publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: [{ crxVersion: "0.2.0.30" }] } },
    ],
  });
  const published = await Effect.runPromise(
    runLiveRelease({ archive: makeArchive(), zipBytes: new Uint8Array([1]) }).pipe(Effect.provide(publishedLayer)),
  );
  expect(published.outcome).toBe("already_published");
  expect(calls).toEqual(["fetchStatus"]);
  expect(shouldPersistDigest(published.outcome)).toBe(true);
});

test("runLiveRelease refuses different PENDING_REVIEW version and non-increasing versions", async () => {
  const pendingCalls: Array<string> = [];
  const pendingLayer = makeMockClientLayer({
    calls: pendingCalls,
    statuses: [
      { submittedItemRevisionStatus: { state: "PENDING_REVIEW", distributionChannels: [{ crxVersion: "0.2.0.29" }] } },
    ],
  });
  const pendingExit = await Effect.runPromiseExit(
    runLiveRelease({ archive: makeArchive({ version: "0.2.0.30" }), zipBytes: new Uint8Array([1]) }).pipe(
      Effect.provide(pendingLayer),
    ),
  );
  expect(pendingExit._tag).toBe("Failure");
  expect(pendingCalls).toEqual(["fetchStatus"]);

  const downgradeCalls: Array<string> = [];
  const downgradeLayer = makeMockClientLayer({
    calls: downgradeCalls,
    statuses: [
      { publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: [{ crxVersion: "0.2.0.50" }] } },
    ],
  });
  const downgradeExit = await Effect.runPromiseExit(
    runLiveRelease({ archive: makeArchive({ version: "0.2.0.30" }), zipBytes: new Uint8Array([1]) }).pipe(
      Effect.provide(downgradeLayer),
    ),
  );
  expect(downgradeExit._tag).toBe("Failure");
  expect(downgradeCalls).toEqual(["fetchStatus"]);
});

test("runLiveRelease polls async upload until SUCCEEDED and fails on FAILED or timeout", async () => {
  const okCalls: Array<string> = [];
  const okLayer = makeMockClientLayer({
    calls: okCalls,
    statuses: [
      { publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: [{ crxVersion: "0.2.0" }] } },
      { lastAsyncUploadState: "IN_PROGRESS" },
      { lastAsyncUploadState: "SUCCEEDED" },
    ],
    upload: { crxVersion: "0.2.0.30", uploadState: "IN_PROGRESS" },
  });
  const okSummary = await Effect.runPromise(
    runLiveRelease({
      archive: makeArchive(),
      zipBytes: new Uint8Array([1]),
      pollIntervalMs: 0,
      maxPollAttempts: 3,
    }).pipe(Effect.provide(okLayer)),
  );
  expect(okSummary.outcome).toBe("submitted");
  expect(okCalls).toEqual(["fetchStatus", "upload", "fetchStatus", "fetchStatus", "publish"]);

  const failCalls: Array<string> = [];
  const failLayer = makeMockClientLayer({
    calls: failCalls,
    statuses: [
      { publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: [{ crxVersion: "0.2.0" }] } },
      { lastAsyncUploadState: "FAILED" },
    ],
    upload: { crxVersion: "0.2.0.30", uploadState: "IN_PROGRESS" },
  });
  const failExit = await Effect.runPromiseExit(
    runLiveRelease({
      archive: makeArchive(),
      zipBytes: new Uint8Array([1]),
      pollIntervalMs: 0,
      maxPollAttempts: 3,
    }).pipe(Effect.provide(failLayer)),
  );
  expect(failExit._tag).toBe("Failure");
  expect(failCalls).toEqual(["fetchStatus", "upload", "fetchStatus"]);

  const timeoutLayer = makeMockClientLayer({
    statuses: [
      { publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: [{ crxVersion: "0.2.0" }] } },
      { lastAsyncUploadState: "IN_PROGRESS" },
    ],
    upload: { crxVersion: "0.2.0.30", uploadState: "IN_PROGRESS" },
  });
  const timeoutExit = await Effect.runPromiseExit(
    runLiveRelease({
      archive: makeArchive(),
      zipBytes: new Uint8Array([1]),
      pollIntervalMs: 0,
      maxPollAttempts: 2,
    }).pipe(Effect.provide(timeoutLayer)),
  );
  expect(timeoutExit._tag).toBe("Failure");
});
