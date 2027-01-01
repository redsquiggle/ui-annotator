import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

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

test("makeChromeWebStoreLayer redacts secrets straddling the 500-character HTTP error cutoff", async () => {
  const secretToken = "REFRESH_TOKEN_BOUNDARY_SECRET_XYZ";
  const credentials: ChromeWebStoreCredentials = {
    clientId: Redacted.make("test-client-id"),
    clientSecret: Redacted.make("test-client-secret"),
    refreshToken: Redacted.make(secretToken),
  };
  const recorded: Array<RecordedRequest> = [];
  const layer = makeChromeWebStoreLayer({ credentials }).pipe(
    Layer.provide(
      makeFakeHttpLayer(
        () => ({
          status: 500,
          body: `${"x".repeat(490)}${secretToken}`,
        }),
        recorded,
      ),
    ),
  );
  const exit = await Effect.runPromiseExit(
    runLiveRelease({ archive: makeArchive(), zipBytes: new Uint8Array([1]) }).pipe(Effect.provide(layer)),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const message = String(exit.cause);
    expect(message).not.toContain(secretToken);
    expect(message).not.toContain(secretToken.slice(0, 10));
  }
});

test("runLiveRelease checks all distributionChannels regardless of order", async () => {
  const versionOrders = [
    [{ crxVersion: "0.2.0.29" }, { crxVersion: "0.2.0.31" }],
    [{ crxVersion: "0.2.0.31" }, { crxVersion: "0.2.0.29" }],
  ] as const;

  for (const channels of versionOrders) {
    const publishedDowngradeCalls: Array<string> = [];
    const publishedDowngradeLayer = makeMockClientLayer({
      calls: publishedDowngradeCalls,
      statuses: [{ publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: channels } }],
    });
    const publishedDowngradeExit = await Effect.runPromiseExit(
      runLiveRelease({ archive: makeArchive({ version: "0.2.0.30" }), zipBytes: new Uint8Array([1]) }).pipe(
        Effect.provide(publishedDowngradeLayer),
      ),
    );
    expect(publishedDowngradeExit._tag).toBe("Failure");
    expect(publishedDowngradeCalls).toEqual(["fetchStatus"]);

    const submittedDowngradeCalls: Array<string> = [];
    const submittedDowngradeLayer = makeMockClientLayer({
      calls: submittedDowngradeCalls,
      statuses: [{ submittedItemRevisionStatus: { state: "STAGED", distributionChannels: channels } }],
    });
    const submittedDowngradeExit = await Effect.runPromiseExit(
      runLiveRelease({ archive: makeArchive({ version: "0.2.0.30" }), zipBytes: new Uint8Array([1]) }).pipe(
        Effect.provide(submittedDowngradeLayer),
      ),
    );
    expect(submittedDowngradeExit._tag).toBe("Failure");
    expect(submittedDowngradeCalls).toEqual(["fetchStatus"]);

    const pendingExit = await Effect.runPromiseExit(
      runLiveRelease({ archive: makeArchive({ version: "0.2.0.30" }), zipBytes: new Uint8Array([1]) }).pipe(
        Effect.provide(
          makeMockClientLayer({
            statuses: [{ submittedItemRevisionStatus: { state: "PENDING_REVIEW", distributionChannels: channels } }],
          }),
        ),
      ),
    );
    expect(Exit.isFailure(pendingExit)).toBe(true);
    if (Exit.isFailure(pendingExit)) {
      const message = String(pendingExit.cause);
      expect(message).toContain("0.2.0.29");
      expect(message).toContain("0.2.0.31");
    }
  }

  const exactMatchOrders = [
    [{ crxVersion: "0.2.0.29" }, { crxVersion: "0.2.0.30" }],
    [{ crxVersion: "0.2.0.30" }, { crxVersion: "0.2.0.29" }],
  ] as const;

  for (const channels of exactMatchOrders) {
    const published = await Effect.runPromise(
      runLiveRelease({ archive: makeArchive({ version: "0.2.0.30" }), zipBytes: new Uint8Array([1]) }).pipe(
        Effect.provide(
          makeMockClientLayer({
            statuses: [{ publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: channels } }],
          }),
        ),
      ),
    );
    expect(published.outcome).toBe("already_published");

    for (const state of ["PENDING_REVIEW", "STAGED"] as const) {
      const submitted = await Effect.runPromise(
        runLiveRelease({ archive: makeArchive({ version: "0.2.0.30" }), zipBytes: new Uint8Array([1]) }).pipe(
          Effect.provide(
            makeMockClientLayer({
              statuses: [{ submittedItemRevisionStatus: { state, distributionChannels: channels } }],
            }),
          ),
        ),
      );
      expect(submitted.outcome).toBe("already_submitted");
      expect(submitted.state).toBe(state);
    }
  }
});

test("release workflow sends CF-Access headers on both OpenBao login and KV read", async () => {
  const workflowPath = resolve(import.meta.dir, "../../.forgejo/workflows/release.yml");
  const workflow = await readFile(workflowPath, "utf8");
  const marker = "bun -e '";
  const start = workflow.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const scriptStart = start + marker.length;
  const end = workflow.indexOf("\n          '\n", scriptStart);
  expect(end).toBeGreaterThan(scriptStart);
  const inlineScript = workflow.slice(scriptStart, end);

  const harness = `
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {} });
      if (String(url).endsWith("/v1/auth/cf-access/login")) {
        return new Response(JSON.stringify({ auth: { client_token: "vault-tok-123" } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          data: {
            data: {
              GOOGLE_OAUTH_CLIENT_ID: "cid",
              GOOGLE_OAUTH_CLIENT_SECRET: "csec",
              GOOGLE_OAUTH_REFRESH_TOKEN: "rtok",
            },
          },
        }),
        { status: 200 },
      );
    };
    const origSpawn = Bun.spawn;
    Bun.spawn = () => ({
      stdout: new Response(JSON.stringify({ outcome: "submitted" })).body,
      exited: Promise.resolve(0),
    });
    Bun.write = async () => 0;
    try {
      ${inlineScript}
      process.stdout.write("\\n");
      console.log(JSON.stringify(calls));
    } finally {
      Bun.spawn = origSpawn;
    }
  `;

  const proc = Bun.spawn(["bun", "-e", harness], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      OPENBAO_URL: "https://bao.squiggle.red",
      CF_ACCESS_CLIENT_ID: "test-cf-id.access",
      OPENBAO_CF_ACCESS_CLIENT_SECRET: "test-cf-secret",
      OPENBAO_ROLE: "squiggle-red-ci",
      OPENBAO_SECRET_PATH: "secret/data/squiggle-red/prod/ui-annotator",
      DIGEST_FILE: "/tmp/unused.sha256",
      SUMMARY_FILE: "/tmp/unused.json",
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  const calls = JSON.parse(stdout.trim().split("\n").at(-1)!) as Array<{
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
  }>;
  expect(calls).toHaveLength(2);
  expect(calls[0]!.url).toBe("https://bao.squiggle.red/v1/auth/cf-access/login");
  expect(calls[0]!.method).toBe("POST");
  expect(calls[0]!.headers["CF-Access-Client-Id"]).toBe("test-cf-id.access");
  expect(calls[0]!.headers["CF-Access-Client-Secret"]).toBe("test-cf-secret");

  expect(calls[1]!.url).toBe("https://bao.squiggle.red/v1/secret/data/squiggle-red/prod/ui-annotator");
  expect(calls[1]!.method).toBe("GET");
  expect(calls[1]!.headers["CF-Access-Client-Id"]).toBe("test-cf-id.access");
  expect(calls[1]!.headers["CF-Access-Client-Secret"]).toBe("test-cf-secret");
  expect(calls[1]!.headers["X-Vault-Token"]).toBe("vault-tok-123");
});
