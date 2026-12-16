import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DezApiClient,
  type DezApiClientConfig,
  canUseFetch,
  createApiClientFromSettings,
  isApiError,
  getUtf8ByteLength,
  getResponseHeader,
  DEFAULT_PLUGIN_VERSION,
  type CreateBatchRequest,
} from "../src/api";
import { contentHash } from "../src/hash";
import type { AssetFileInfo, AssetKind, ElementV3, Scope } from "../src/types";

const BASE_URL = "http://localhost:8787";
const noSleep = async () => {};

function testClient(config: Omit<DezApiClientConfig, "baseUrl"> & { baseUrl?: string }): DezApiClient {
  return new DezApiClient({ baseUrl: BASE_URL, sleepFn: noSleep, ...config });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function createDummyElement(overrides: Partial<ElementV3> = {}): ElementV3 {
  const id = "13:16";
  return {
    id,
    clientElementId: id.replace(":", "-"),
    name: "icon/arrow-right",
    elementType: "icon",
    classification: { reason: "heuristic icon" },
    categoryTags: ["icon", "arrow"],
    dimensions: { width: 24, height: 24, aspectRatio: 1 },
    renders: {
      png1x: { width: 24, height: 24, scale: 1 },
      png2x: { width: 48, height: 48, scale: 2 },
    },
    fonts: [],
    palette: ["#000000"],
    textContent: "",
    textTruncated: false,
    tokens: { fonts: [], fontWeights: [], palette: ["#000000"], aggregatedText: "" },
    nodeType: "VECTOR",
    nodePath: ["Page 1", "icon/arrow-right"],
    nodePathIds: ["0:1", id],
    component: null,
    deepLink: `https://www.figma.com/design/AbC123/test?node-id=${id}`,
    pageName: "Page 1",
    fileKey: "AbC123",
    creator: null,
    exportedAt: "2026-10-29T12:00:00.000Z",
    contentHash: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    contentHashScope: "png_1x",
    assetFiles: {
      png1x: {
        filename: "icon-arrow-right-13-16.png",
        mime: "image/png",
        bytes: 120,
        sha256: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      },
      png2x: {
        filename: "icon-arrow-right-13-16@2x.png",
        mime: "image/png",
        bytes: 240,
        sha256: "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
    },
    flags: {
      hasRaster: false,
      hasEffects: false,
      hasMissingFont: false,
      isMasked: false,
      isTopLevel: false,
      isTransparent: true,
      oversize: false,
    },
    source: {
      discoveredBy: "heuristic",
      scanRootId: "0:1",
      granularity: "balanced",
    },
    decision: {
      boundary: "complete_asset",
      signals: ["vector_cluster"],
      reviewRequired: false,
    },
    boundingBox: { x: 0, y: 0, width: 24, height: 24 },
    archiveStatus: "new",
    warnings: [],
    ...overrides,
  };
}

const dummyScope: Scope = {
  kind: "page",
  pageIds: ["0:1"],
  pageNames: ["Page 1"],
};

test("canUseFetch detects fetch availability", () => {
  assert.equal(canUseFetch(), true);
});

test("client resolves URLs and trailing slashes correctly", async () => {
  let requestedUrl = "";
  const client = testClient({
    baseUrl: "https://api.dez.example/v1/",
    fetchFn: async (url) => {
      requestedUrl = url.toString();
      return jsonResponse({ ok: true });
    },
  });

  await client.getHealth();
  assert.equal(requestedUrl, "https://api.dez.example/v1/health");
});

test("client sets Authorization Bearer when token is provided, omits when empty", async () => {
  let capturedHeaders: Record<string, string> = {};

  const mockFetch: typeof fetch = async (_url, init) => {
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    return jsonResponse({ ok: true });
  };

  // With token
  const authedClient = testClient({
    token: "secret-token-123",
    fetchFn: mockFetch,
  });
  await authedClient.getHealth();
  assert.equal(capturedHeaders["Authorization"], "Bearer secret-token-123");
  assert.equal(capturedHeaders["X-Dez-Plugin"], DEFAULT_PLUGIN_VERSION);
  assert.equal(capturedHeaders["X-Dez-Schema-Version"], "3");

  // Without token
  const unauthedClient = testClient({
    token: "  ",
    fetchFn: mockFetch,
  });
  await unauthedClient.getHealth();
  assert.equal("Authorization" in capturedHeaders, false);
  assert.equal(capturedHeaders["X-Dez-Schema-Version"], "3");
});

test("createApiClientFromSettings creates client from Settings object", async () => {
  let authed = false;
  const client = createApiClientFromSettings(
    {
      apiBaseUrl: "https://api.dez.example",
      apiToken: "my-token",
    },
    {
      fetchFn: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        if (headers["Authorization"] === "Bearer my-token") authed = true;
        return jsonResponse({ ok: true });
      },
    }
  );

  await client.getHealth();
  assert.equal(authed, true);
});

test("getHealth parses GET /v1/health response", async () => {
  const client = testClient({
    fetchFn: async (url, init) => {
      assert.equal(init?.method, "GET");
      assert.match(url.toString(), /\/v1\/health$/);
      return new Response(JSON.stringify({ ok: true, version: "1.4.0" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const res = await client.getHealth();
  assert.equal(res.ok, true);
  assert.equal(res.version, "1.4.0");
});

test("lookup throws FILE_KEY_MISSING when fileKey is empty string, accepts null (identity scoped)", async () => {
  let capturedBody: any;
  const client = testClient({
    fetchFn: async (_url, init) => {
      capturedBody = JSON.parse(init?.body as string);
      return jsonResponse({ elements: [] });
    },
  });

  // Empty string or whitespace throws FILE_KEY_MISSING
  await assert.rejects(
    async () => client.lookup("   ", ["13:16"]),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "FILE_KEY_MISSING");
      return true;
    }
  );

  await assert.rejects(
    async () => client.lookup("", ["13:16"]),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "FILE_KEY_MISSING");
      return true;
    }
  );

  // fileKey null is accepted (identity scoped)
  const res = await client.lookup(null, ["13:16"]);
  assert.deepEqual(res.elements, []);
  assert.equal(capturedBody.fileKey, null);
  assert.deepEqual(capturedBody.nodeIds, ["13:16"]);
});

test("lookup returns empty elements without network call when nodeIds is empty", async () => {
  let called = false;
  const client = testClient({
    fetchFn: async () => {
      called = true;
      return jsonResponse({});
    },
  });

  const res = await client.lookup("file_123", []);
  assert.equal(called, false);
  assert.deepEqual(res.elements, []);
});

test("lookup auto-chunks nodeIds by 500 per §6.4 and combines results", async () => {
  const nodeIds: string[] = [];
  for (let i = 0; i < 1250; i++) {
    nodeIds.push(`1:${i}`);
  }

  const requestedChunks: number[] = [];

  const client = testClient({
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      requestedChunks.push(body.nodeIds.length);
      const elements = body.nodeIds.map((id: string) => ({
        nodeId: id,
        elementUid: `el_${id}`,
        contentHash: "sha256:abc",
        archivedAt: "2026-10-29T10:00:00.000Z",
      }));
      return jsonResponse({ elements });
    },
  });

  const res = await client.lookup("AbC123", nodeIds);
  assert.deepEqual(requestedChunks, [500, 500, 250]);
  assert.equal(res.elements.length, 1250);
});

test("lookupArchiveStatus returns Record indexed by nodeId for message protocol §11", async () => {
  const client = testClient({
    fetchFn: async () => {
      return new Response(
        JSON.stringify({
          elements: [
            {
              nodeId: "13:16",
              elementUid: "el_13-16",
              contentHash: "sha256:hash1",
              archivedAt: "2026-10-29T10:00:00.000Z",
            },
            {
              nodeId: "14:20",
              elementUid: "el_14-20",
              contentHash: "sha256:hash2",
              archivedAt: "2026-10-29T10:05:00.000Z",
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  const statusMap = await client.lookupArchiveStatus("AbC123", ["13:16", "14:20"]);
  assert.deepEqual(statusMap, {
    "13:16": { hash: "sha256:hash1", archivedAt: "2026-10-29T10:00:00.000Z" },
    "14:20": { hash: "sha256:hash2", archivedAt: "2026-10-29T10:05:00.000Z" },
  });
});

test("lookup and lookupArchiveStatus handle instance node IDs with semicolons", async () => {
  const instanceId = "I13:16;14:20;15:25";
  const client = testClient({
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      assert.deepEqual(body.nodeIds, [instanceId]);
      return new Response(
        JSON.stringify({
          elements: [
            {
              nodeId: instanceId,
              elementUid: "el_I13-16-14-20-15-25",
              contentHash: "sha256:instancehash",
              archivedAt: "2026-10-29T10:00:00.000Z",
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  const res = await client.lookup("AbC123", [instanceId]);
  assert.equal(res.elements.length, 1);
  assert.equal(res.elements[0].nodeId, instanceId);

  const statusMap = await client.lookupArchiveStatus("AbC123", [instanceId]);
  assert.ok(statusMap[instanceId]);
  assert.equal(statusMap[instanceId].hash, "sha256:instancehash");
});

test("lookup throws LOOKUP_FAILED on malformed responses missing elements array", async () => {
  const client = testClient({
    fetchFn: async () => jsonResponse({}),
  });

  await assert.rejects(
    async () => client.lookup("AbC123", ["1:1"]),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "LOOKUP_FAILED");
      assert.match(err.message, /Malformed lookup response/);
      return true;
    }
  );
});

test("createBatch issues POST /v1/archive/batches with stable Idempotency-Key and returns batchId", async () => {
  let capturedBody: any;
  let capturedHeaders: Record<string, string> = {};
  const client = testClient({
    fetchFn: async (url, init) => {
      assert.equal(init?.method, "POST");
      assert.match(url.toString(), /\/v1\/archive\/batches$/);
      capturedBody = JSON.parse(init?.body as string);
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      return jsonResponse({ batchId: "btc_test999" }, 201);
    },
  });

  const req: CreateBatchRequest = {
    fileKey: "AbC123",
    fileName: "example studio.",
    scope: dummyScope,
    elementCount: 42,
  };
  const res = await client.createBatch(req);
  assert.equal(res.batchId, "btc_test999");
  assert.equal(capturedBody.fileKey, "AbC123");
  assert.equal(capturedBody.pluginVersion, DEFAULT_PLUGIN_VERSION);
  assert.ok(capturedBody.clientBatchId);
  assert.equal(capturedHeaders["Idempotency-Key"], capturedBody.clientBatchId);
});

test("postElement uploads metadata and handles 409 Conflict as idempotent success", async () => {
  let callCount = 0;
  const client = testClient({
    fetchFn: async (_url, _init) => {
      callCount++;
      if (callCount === 1) {
        return jsonResponse({ elementUid: "el_13-16", existing: false }, 201);
      }
      // Second call returns 409 Conflict
      return jsonResponse({ elementUid: "el_13-16", existing: true }, 409);
    },
  });

  const el = createDummyElement();
  const first = await client.postElement("btc_1", el);
  assert.equal(first.elementUid, "el_13-16");
  assert.equal(first.existing, false);

  const second = await client.postElement("btc_1", el);
  assert.equal(second.elementUid, "el_13-16");
  assert.equal(second.existing, true);
});

test("uploadAsset sets Content-Type, Idempotency-Key, and raw body", async () => {
  let capturedHeaders: Record<string, string> = {};
  let capturedBodyLength = 0;
  let capturedUrl = "";

  const client = testClient({
    fetchFn: async (url, init) => {
      capturedUrl = url.toString();
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      const bytes = init?.body as Uint8Array;
      capturedBodyLength = bytes.byteLength;
      return new Response(
        JSON.stringify({
          sha256: capturedHeaders["Idempotency-Key"],
          bytes: capturedBodyLength,
          deduped: false,
        }),
        { status: 201 }
      );
    },
  });

  const dummyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const res = await client.uploadAsset("btc_123", "13-16", "png1x", dummyPng);

  assert.equal(
    capturedUrl,
    "http://localhost:8787/v1/archive/batches/btc_123/elements/13-16/assets/png1x"
  );
  assert.equal(capturedHeaders["Content-Type"], "image/png");
  assert.match(capturedHeaders["Idempotency-Key"], /^sha256:[0-9a-f]{64}$/);
  assert.equal(capturedBodyLength, 8);
  assert.equal(res.bytes, 8);
  assert.equal(res.deduped, false);
  assert.equal(res.status, "ok");
});

test("uploadAsset uses image/svg+xml for SVG kind", async () => {
  let capturedContentType = "";
  const client = testClient({
    fetchFn: async (_url, init) => {
      const headers = (init?.headers as Record<string, string>) || {};
      capturedContentType = headers["Content-Type"];
      return jsonResponse({ bytes: 10, deduped: false }, 201);
    },
  });

  const svgBytes = new TextEncoder().encode("<svg></svg>");
  await client.uploadAsset("btc_1", "13-16", "svg", svgBytes);
  assert.equal(capturedContentType, "image/svg+xml");
});

test("uploadAsset handles 409 Conflict as deduped success per §6.4", async () => {
  const client = testClient({
    fetchFn: async () => {
      return jsonResponse({ error: "already uploaded" }, 409);
    },
  });

  const bytes = new Uint8Array([1, 2, 3]);
  const res = await client.uploadAsset("btc_1", "13-16", "png1x", bytes);
  assert.equal(res.deduped, true);
  assert.equal(res.bytes, 3);
  assert.equal(res.status, "ok");
});

test("uploadAsset rejects PNG > 8MB with UPLOAD_413 (§6.5)", async () => {
  const client = testClient({
    fetchFn: async () => jsonResponse({}, 201),
  });

  // 8MB + 1 byte
  const oversizePng = new Uint8Array(8 * 1024 * 1024 + 1);
  await assert.rejects(
    async () => client.uploadAsset("btc_1", "13-16", "png1x", oversizePng),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "UPLOAD_413");
      return true;
    }
  );
});

test("uploadAsset skips oversized SVG > 1MB when allowSvgSkip is true (§6.5)", async () => {
  const client = testClient({
    fetchFn: async () => jsonResponse({}, 201),
  });

  // 1MB + 1 byte
  const oversizeSvg = new Uint8Array(1 * 1024 * 1024 + 1);
  const res = await client.uploadAsset("btc_1", "13-16", "svg", oversizeSvg, {
    allowSvgSkip: true,
  });

  assert.equal(res.status, "skipped");
  assert.match(res.reason || "", /exceeds 1MB limit/);
});

test("uploadAsset handles server rejection of SVG (422) as skipped per §6.4", async () => {
  const client = testClient({
    fetchFn: async () => {
      return jsonResponse({ error: "SVG raster-only policy" }, 422);
    },
  });

  const svgBytes = new TextEncoder().encode("<svg>test</svg>");
  const res = await client.uploadAsset("btc_1", "13-16", "svg", svgBytes, {
    allowSvgSkip: true,
  });

  assert.equal(res.status, "skipped");
  assert.match(res.reason || "", /SVG/);
});

test("commitElement calls POST /commit and returns archiveStatus", async () => {
  let capturedUrl = "";
  const client = testClient({
    fetchFn: async (url) => {
      capturedUrl = url.toString();
      return jsonResponse({ archiveStatus: "new" });
    },
  });

  const res = await client.commitElement("btc_123", "13-16");
  assert.equal(
    capturedUrl,
    "http://localhost:8787/v1/archive/batches/btc_123/elements/13-16/commit"
  );
  assert.equal(res.archiveStatus, "new");
});

test("completeBatch calls POST /complete and returns stored summary", async () => {
  let capturedBody: any;
  const client = testClient({
    fetchFn: async (_url, init) => {
      capturedBody = JSON.parse(init?.body as string);
      return jsonResponse({ stored: 41, deduped: 1, errors: [] });
    },
  });

  const res = await client.completeBatch("btc_123", {
    uploaded: ["13:16", "14:20"],
    failed: [{ id: "15:30", error: "OOM" }],
  });

  assert.equal(res.stored, 41);
  assert.equal(res.deduped, 1);
  assert.deepEqual(capturedBody.uploaded, ["13:16", "14:20"]);
});

test("getBundleZip returns raw Uint8Array from GET /bundle.zip", async () => {
  const zipData = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
  const client = testClient({
    fetchFn: async () => {
      return new Response(zipData, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      });
    },
  });

  const bytes = await client.getBundleZip("btc_123");
  assert.deepEqual(bytes, zipData);
});

function uploadFixture(
  assets: Partial<Record<AssetKind, Uint8Array>> = { png1x: Uint8Array.of(1) },
  reply?: (operation: string) => Response | undefined
) {
  const calls: string[] = [];
  const metadata: ElementV3[] = [];
  const client = testClient({
    maxRetries: 0,
    fetchFn: async (url, init) => {
      const path = new URL(url.toString()).pathname;
      if (path.endsWith("/elements")) {
        calls.push("postElement");
        metadata.push(JSON.parse(init?.body as string));
        return reply?.("postElement") ?? jsonResponse({ elementUid: "el_13-16", existing: false }, 201);
      }
      if (path.endsWith("/commit")) {
        calls.push("commitElement");
        return jsonResponse({ archiveStatus: "new" });
      }

      const kind = path.split("/").at(-1) as AssetKind;
      const bytes = assets[kind];
      assert.ok(bytes && path.endsWith(`/assets/${kind}`), `Unexpected upload request: ${path}`);
      const operation = `asset:${kind}`;
      calls.push(operation);
      return reply?.(operation) ?? jsonResponse({ bytes: bytes.byteLength, deduped: false }, 201);
    },
  });

  function manifest(kind: AssetKind, filename: string): AssetFileInfo {
    const bytes = assets[kind]!;
    return {
      filename,
      mime: kind === "svg" ? "image/svg+xml" : "image/png",
      bytes: bytes.byteLength,
      sha256: contentHash(bytes),
    };
  }

  const assetFiles: ElementV3["assetFiles"] = { png1x: manifest("png1x", "icon.png") };
  if (assets.png2x) assetFiles.png2x = manifest("png2x", "icon@2x.png");
  if (assets.svg) assetFiles.svg = manifest("svg", "icon.svg");

  return { client, assets, calls, metadata, element: createDummyElement({ assetFiles }) };
}

for (const includePng2x of [true, false]) {
  const title = includePng2x
    ? "uploadElement sends metadata, both PNG assets, then commit"
    : "uploadElement commits without optional png2x in Schema 3";
  test(title, async () => {
    const png1x = Uint8Array.of(1);
    const assets = includePng2x ? { png1x, png2x: Uint8Array.of(2, 3) } : { png1x };
    const { client, calls, element } = uploadFixture(assets);

    const result = await client.uploadElement("btc_1", element, assets);

    const assetCalls = includePng2x ? ["asset:png1x", "asset:png2x"] : ["asset:png1x"];
    assert.deepEqual(calls, ["postElement", ...assetCalls, "commitElement"]);
    assert.equal(result.partial, false);
    assert.equal(result.archiveStatus, "new");
  });
}

test("uploadElement leaves an element partial after an asset failure", async () => {
  const { client, calls, element, assets } = uploadFixture(undefined, (operation) => {
    if (operation === "asset:png1x") return new Response("Internal Server Error", { status: 500 });
  });
  element.assetFiles.png2x = { filename: "icon@2x.png", mime: "image/png" };

  const result = await client.uploadElement("btc_1", element, assets);

  assert.equal(result.partial, true);
  assert.deepEqual(calls, ["postElement", "asset:png1x"]);
  assert.match(result.error || "", /Internal Server Error|500/);
});

test("retries 3 times on 5xx server errors with backoff before failing", async () => {
  let attempts = 0;
  const retryLog: Array<{ attempt: number; delay: number }> = [];

  const client = testClient({
    maxRetries: 3,
    retryDelaysMs: [10, 20, 30],
    onRetry: (attempt, delayMs) => {
      retryLog.push({ attempt, delay: delayMs });
    },
    fetchFn: async () => {
      attempts++;
      return new Response("Service Unavailable", { status: 503 });
    },
  });

  await assert.rejects(
    async () => client.getHealth(),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "SERVER_ERROR");
      assert.equal(err.status, 503);
      return true;
    }
  );

  // Initial attempt (0) + 3 retries = 4 total calls
  assert.equal(attempts, 4);
  assert.deepEqual(retryLog, [
    { attempt: 1, delay: 10 },
    { attempt: 2, delay: 20 },
    { attempt: 3, delay: 30 },
  ]);
});

test("retries succeed on transient network error", async () => {
  let attempts = 0;
  const client = testClient({
    maxRetries: 3,
    retryDelaysMs: [5, 10, 15],
    fetchFn: async () => {
      attempts++;
      if (attempts < 3) {
        throw new TypeError("fetch failed: connection reset");
      }
      return jsonResponse({ ok: true, version: "2.0.0" });
    },
  });

  const res = await client.getHealth();
  assert.equal(res.ok, true);
  assert.equal(attempts, 3);
});

test("honors Retry-After header on 429 Too Many Requests", async () => {
  let attempts = 0;
  const delays: number[] = [];

  const client = testClient({
    maxRetries: 1,
    sleepFn: async (ms) => {
      delays.push(ms);
    },
    fetchFn: async () => {
      attempts++;
      if (attempts === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "4" },
        });
      }
      return jsonResponse({ ok: true });
    },
  });

  const res = await client.getHealth();
  assert.equal(res.ok, true);
  assert.equal(delays[0], 4000);
});

for (const [status, code] of [
  [401, "UPLOAD_401"],
  [413, "UPLOAD_413"],
  [400, "CLIENT_ERROR"],
] as const) {
  test(`HTTP ${status} throws immediately without retrying`, async () => {
    let attempts = 0;
    const client = testClient({
      fetchFn: async () => {
        attempts++;
        return jsonResponse({ error: "Rejected request" }, status);
      },
    });

    await assert.rejects(client.getHealth(), { name: "DezApiError", code, status, retryable: false });
    assert.equal(attempts, 1);
  });
}

test("request times out via Promise.race when execution exceeds timeoutMs", async () => {
  const client = testClient({
    timeoutMs: 25,
    maxRetries: 0,
    fetchFn: async () => {
      // Simulate hanging fetch
      await new Promise((resolve) => setTimeout(resolve, 100));
      return jsonResponse({});
    },
  });

  await assert.rejects(
    async () => client.getHealth(),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "EXPORT_TIMEOUT");
      assert.equal(err.retryable, true);
      return true;
    }
  );
});

test("UTF-8 byte length handles ASCII, multibyte text, and surrogate pairs with or without TextEncoder", () => {
  const samples = [["Antigravity", 11], ["café", 5], ["こんにちは", 15], ["🎨🚀", 8]] as const;
  const original = globalThis.TextEncoder;

  try {
    for (const useFallback of [false, true]) {
      if (useFallback) Reflect.deleteProperty(globalThis, "TextEncoder");
      for (const [sample, size] of samples) assert.equal(getUtf8ByteLength(sample), size);
    }
  } finally {
    globalThis.TextEncoder = original;
  }
});

test("Figma fetch supports retries without Headers, Response, or AbortSignal", async () => {
  const { Headers, Response, AbortSignal } = globalThis;
  const headersObject = {
    "content-type": "application/json",
    "retry-after": "7",
    "x-dez-plugin": "1.0.0",
  };
  const delays: number[] = [];
  let attempts = 0;

  const client = testClient({
    maxRetries: 1,
    sleepFn: async (ms) => { delays.push(ms); },
    fetchFn: async (_url, init) => {
      assert.ok(init);
      assert.equal("signal" in init, false);
      assert.equal(init.credentials, "omit");
      const status = ++attempts === 1 ? 429 : 200;
      return {
        status,
        headersObject,
        text: async () => JSON.stringify({ ok: true, version: "1.0.0" }),
      } as unknown as Response;
    },
  });

  try {
    for (const name of ["Headers", "Response", "AbortSignal"]) Reflect.deleteProperty(globalThis, name);

    const res = await client.getHealth();
    assert.equal(res.ok, true);
    assert.equal(res.version, "1.0.0");
    assert.deepEqual(delays, [7000]);
    assert.equal(attempts, 2);

    assert.equal(getResponseHeader({ headersObject }, "Retry-After"), "7");
    assert.equal(getResponseHeader({ headersObject }, "X-Dez-Plugin"), "1.0.0");
    assert.equal(getResponseHeader({ headersObject }, "non-existent"), null);
  } finally {
    Object.assign(globalThis, { Headers, Response, AbortSignal });
  }
});

test("getResponseHeader handles all header representations case-insensitively", () => {
  // 1. Standard Headers object
  const standardHeaders = new Map<string, string>([["retry-after", "12"], ["content-type", "application/json"]]);
  const standardResponse = {
    headers: {
      get(name: string) {
        return standardHeaders.get(name.toLowerCase()) ?? null;
      },
    },
  };
  assert.equal(getResponseHeader(standardResponse, "Retry-After"), "12");
  assert.equal(getResponseHeader(standardResponse, "content-type"), "application/json");
  assert.equal(getResponseHeader(standardResponse, "unknown"), null);

  // 2. Figma headersObject dictionary
  const figmaResponse = {
    headersObject: {
      "X-Custom-Header": "custom-val",
      "retry-after": "15",
    },
  };
  assert.equal(getResponseHeader(figmaResponse, "x-custom-header"), "custom-val");
  assert.equal(getResponseHeader(figmaResponse, "Retry-After"), "15");
  assert.equal(getResponseHeader(figmaResponse, "missing"), null);

  // 3. Plain headers dictionary
  const plainResponse = {
    headers: {
      "x-auth": "token-xyz",
    },
  };
  assert.equal(getResponseHeader(plainResponse, "X-Auth"), "token-xyz");
  assert.equal(getResponseHeader(plainResponse, "missing"), null);

  // 4. Null / undefined handling
  assert.equal(getResponseHeader(null, "anything"), null);
  assert.equal(getResponseHeader({}, "anything"), null);
});

for (const { label, text, includeTokens, tagCount, tagPrefix, useFallback } of [
  { label: "ASCII without token text", text: "X".repeat(70_000), includeTokens: false },
  {
    label: "ASCII with token text", text: "X".repeat(70_000), includeTokens: true,
    tagCount: 3000, tagPrefix: "very-long-category-tag-name-here",
  },
  {
    label: "multibyte text without TextEncoder", text: "日".repeat(25_000), includeTokens: true,
    useFallback: true,
    tagCount: 6000, tagPrefix: "long-category-tag-entry",
  },
]) {
  test(`postElement limits metadata for ${label}`, async () => {
    const original = globalThis.TextEncoder;
    let sentBody: ElementV3 | undefined;
    const client = testClient({
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(init?.body as string);
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers["Idempotency-Key"],
          `element:btc_1:13-16:${contentHash(Buffer.from(init?.body as string, "utf8"))}`);
        return jsonResponse({ elementUid: "el_big", existing: false }, 201);
      },
    });
    const element = createDummyElement({ textContent: text });
    if (includeTokens) element.tokens = { ...element.tokens!, aggregatedText: text };

    try {
      if (useFallback) Reflect.deleteProperty(globalThis, "TextEncoder");
      await client.postElement("btc_1", element);
      assert.equal(sentBody?.textContent.length, 1000);
      assert.equal(sentBody?.textTruncated, true);
      if (includeTokens) assert.equal(sentBody?.tokens?.aggregatedText.length, 1000);

      if (tagCount) {
        const categoryTags = Array.from({ length: tagCount }, (_, i) => `${tagPrefix}-${i}`);
        const hugeElement = createDummyElement({ categoryTags, textContent: "short" });
        await assert.rejects(client.postElement("btc_1", hugeElement), {
          name: "DezApiError", code: "METADATA_TOO_LARGE", status: 413, retryable: false,
        });
      }
    } finally {
      globalThis.TextEncoder = original;
    }
  });
}

for (const mutation of [false, true]) {
  const title = mutation
    ? "body timeout does not retry a POST without an idempotency key after 2xx"
    : "request times out while reading a 2xx body";
  test(title, async () => {
    let calls = 0;
    const client = testClient({
      timeoutMs: 30,
      maxRetries: mutation ? 3 : 0,
      fetchFn: async () => {
        calls++;
        return {
          status: 200,
          text: () => new Promise<string>(() => {}),
        } as Response;
      },
    });

    const request = mutation ? client.lookup("AbC123", ["1:1"]) : client.getHealth();
    await assert.rejects(request, {
      name: "DezApiError",
      code: "EXPORT_TIMEOUT",
      retryable: !mutation,
      message: mutation ? /mutation not retried/i : /reading response body/i,
    });
    assert.equal(calls, 1);
  });
}

test("uploadElement propagates an asset's fatal auth error", async () => {
  const { client, calls, element, assets } = uploadFixture({ png1x: Uint8Array.of(1, 2, 3) }, (operation) => {
    if (operation === "asset:png1x") return jsonResponse({ error: "Invalid API token" }, 401);
  });
  element.assetFiles.png2x = { filename: "icon@2x.png", mime: "image/png" };

  await assert.rejects(() => client.uploadElement("btc_1", element, assets), {
    name: "DezApiError", code: "UPLOAD_401", status: 401,
  });
  assert.deepEqual(calls, ["postElement", "asset:png1x"]);
});

test("uploadElement supports cancellation before and after posting metadata", async () => {
  const { client, calls, element, assets } = uploadFixture();

  for (const cancelAfterMetadata of [false, true]) {
    await assert.rejects(
      () => client.uploadElement("btc_1", element, assets, {
        isCancelled: () => !cancelAfterMetadata || calls.includes("postElement"),
      }),
      { name: "DezApiError", code: "CLIENT_ERROR", message: /cancelled/ }
    );
    assert.deepEqual(calls, cancelAfterMetadata ? ["postElement"] : []);
  }
});

test("uploadElement requires png1x and checks declared assets", async () => {
  const { client, calls } = uploadFixture();
  const el = createDummyElement();
  const wrongHash = new Uint8Array(120);
  wrongHash[0] = 0x99;

  for (const [assets, message] of [
    [{}, /Required asset png1x is missing/],
    [{ png1x: Uint8Array.of(1) }, /byte length mismatch/],
    [{ png1x: wrongHash }, /SHA-256 mismatch/],
  ] as const) {
    const result = await client.uploadElement("btc_1", el, assets);
    assert.equal(result.partial, true);
    assert.match(result.error || "", message);
  }
  assert.deepEqual(calls, []);
});

test("uploadElement reconciles metadata before committing a skipped SVG", async () => {
  const { client, calls, element, assets, metadata } = uploadFixture({
    png1x: Uint8Array.of(1),
    svg: new TextEncoder().encode("<svg></svg>"),
  }, (operation) => {
    if (operation === "asset:svg") return jsonResponse({ error: "SVG raster-only policy" }, 422);
  });

  const result = await client.uploadElement("btc_1", element, assets, { allowSvgSkip: true });

  assert.equal(result.partial, false);
  assert.equal(result.archiveStatus, "new");
  assert.equal(result.assetResults.svg?.status, "skipped");
  assert.deepEqual(calls, ["postElement", "asset:png1x", "asset:svg", "postElement", "commitElement"]);
  assert.equal(metadata[1].assetFiles.svg, undefined);
  assert.ok(metadata[1].assetFiles.png1x);
  assert.ok(element.assetFiles.svg);
});

test("conflicting 409 responses are rejected with CLIENT_ERROR rather than swallowed as dedup success", async () => {
  const client = testClient({
    fetchFn: async () => {
      return new Response(
        JSON.stringify({ error: "Asset conflict: differing bytes for kind png1x", conflict: true }),
        { status: 409 }
      );
    },
  });

  const dummyPng = new Uint8Array([1, 2, 3]);
  await assert.rejects(
    async () => client.uploadAsset("btc_1", "13-16", "png1x", dummyPng),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "CLIENT_ERROR");
      assert.equal(err.status, 409);
      assert.match(err.message, /conflict/i);
      return true;
    }
  );
});

test("mutating requests send stable Idempotency-Key scoped to operation, batch, and payload", async () => {
  const capturedKeys: Record<string, string> = {};

  const client = testClient({
    fetchFn: async (url, init) => {
      const u = url.toString();
      const headers = (init?.headers as Record<string, string>) || {};
      const key = headers["Idempotency-Key"];

      if (u.endsWith("/elements")) {
        capturedKeys["postElement"] = key;
        return jsonResponse({ elementUid: "el_1", existing: false }, 201);
      }
      if (u.endsWith("/commit")) {
        capturedKeys["commitElement"] = key;
        return jsonResponse({ archiveStatus: "new" });
      }
      if (u.endsWith("/complete")) {
        capturedKeys["completeBatch"] = key;
        return jsonResponse({ stored: 1, deduped: 0, errors: [] });
      }
      return jsonResponse({});
    },
  });

  const el = createDummyElement();
  await client.postElement("btc_xyz", el);
  assert.match(capturedKeys["postElement"] || "", /^element:btc_xyz:13-16:sha256:[a-f0-9]{64}$/);

  await client.commitElement("btc_xyz", "13-16");
  assert.equal(capturedKeys["commitElement"], "commit:btc_xyz:13-16");

  await client.completeBatch("btc_xyz", { uploaded: ["13:16"], failed: [] });
  assert.match(capturedKeys["completeBatch"] || "", /^complete:btc_xyz:sha256:[a-f0-9]{64}$/);
});

test("cancelling a pending asset stops retries and the element commit", async () => {
  const controller = new AbortController();
  const { client, calls, element, assets } = uploadFixture({ png1x: Uint8Array.of(1) }, (operation) => {
    if (operation === "asset:png1x") {
      controller.abort();
      return jsonResponse({}, 503);
    }
  });
  await assert.rejects(client.uploadElement("batch", element, assets, { signal: controller.signal }), /cancelled/i);
  assert.deepEqual(calls, ["postElement", "asset:png1x"]);
});
