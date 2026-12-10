// End-to-end Contract Tests: DezApiClient ↔ dev-server.mjs loopback server (plan §6.4, §6.6)
// Tests actual HTTP endpoints over loopback with zero-dependency contract mock server.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toClientElementId } from "../src/utils";
import http from "node:http";
import { startServer, type ContractServerInstance } from "../dev-server.mjs";
import {
  DezApiClient,
  DezApiError,
  isApiError,
} from "../src/api";
import { contentHash } from "../src/hash";
import type { ElementV3, Scope } from "../src/types";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/metadata-v3.json", import.meta.url), "utf8"));
const example = fixture.elements[0] as ElementV3;

function createDummyElement(id: string, overrides: Partial<ElementV3> = {}): ElementV3 {
  return { ...example, id, clientElementId: toClientElementId(id), nodePathIds: [id], ...overrides };
}

const dummyScope: Scope = {
  kind: "page",
  pageIds: ["0:1"],
  pageNames: ["Page 1"],
};

let serverInstance: ContractServerInstance;
let client: DezApiClient;

before(async () => {
  // Start dev-server on ephemeral loopback port
  serverInstance = await startServer({ host: "127.0.0.1", port: 0 });
  client = new DezApiClient({
    baseUrl: serverInstance.baseUrl,
    token: "test-token-xyz",
    timeoutMs: 5000,
    maxRetries: 1,
    retryDelaysMs: [10],
  });
});

after(async () => {
  if (serverInstance) {
    await serverInstance.close();
  }
});

test("Contract: CORS handles Origin: null and OPTIONS preflight correctly", async () => {
  const optionsUrl = new URL("/v1/archive/batches", serverInstance.baseUrl);

  const res = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request(
      optionsUrl,
      {
        method: "OPTIONS",
        headers: {
          Origin: "null",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers":
            "Authorization, Content-Type, Idempotency-Key, X-Dez-Plugin, X-Dez-Schema-Version",
        },
      },
      (res) => {
        resolve({ statusCode: res.statusCode || 0, headers: res.headers });
      }
    );
    req.on("error", reject);
    req.end();
  });

  assert.equal(res.statusCode, 204);
  assert.equal(res.headers["access-control-allow-origin"], "*");
  assert.match(res.headers["access-control-allow-methods"] || "", /GET, POST, OPTIONS/);
  assert.match(res.headers["access-control-allow-headers"] || "", /Authorization/i);
  assert.match(res.headers["access-control-allow-headers"] || "", /Idempotency-Key/i);
  assert.match(res.headers["access-control-allow-headers"] || "", /X-Dez-Plugin/i);
  assert.match(res.headers["access-control-allow-headers"] || "", /X-Dez-Schema-Version/i);
});

test("Contract: rejects asset upload before metadata is posted", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileCheck",
    fileName: "Check",
    scope: dummyScope,
    elementCount: 1,
  });

  const dummyPng = new Uint8Array([1, 2, 3]);
  await assert.rejects(
    async () => client.uploadAsset(batchRes.batchId, "ghost-node", "png1x", dummyPng),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.status, 400);
      assert.match(err.message, /metadata must be uploaded before assets/i);
      return true;
    }
  );
});

test("Contract: rejects asset upload when Idempotency-Key SHA doesn't match bytes", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileCheck",
    fileName: "Check",
    scope: dummyScope,
    elementCount: 1,
  });

  const el = createDummyElement("11:22");
  await client.postElement(batchRes.batchId, el);

  const realBytes = new Uint8Array([1, 2, 3, 4]);
  const fakeHash = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

  await assert.rejects(
    async () => client.uploadAsset(batchRes.batchId, el.clientElementId, "png1x", realBytes, { contentHash: fakeHash }),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.status, 400);
      assert.match(err.message, /SHA-256 mismatch/);
      return true;
    }
  );
});

test("Contract: rejects commit when required png1x is missing", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileCheck",
    fileName: "Check",
    scope: dummyScope,
    elementCount: 1,
  });

  const el = createDummyElement("12:34");
  await client.postElement(batchRes.batchId, el);

  await assert.rejects(
    async () => client.commitElement(batchRes.batchId, el.clientElementId),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.status, 400);
      assert.match(err.message, /Required asset png1x is missing/);
      return true;
    }
  );
});

test("Contract: rejects commit when declared asset is missing without metadata reconciliation", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileCheck",
    fileName: "Check",
    scope: dummyScope,
    elementCount: 1,
  });

  const png1xBytes = new Uint8Array([1, 2]);
  const el = createDummyElement("13:35", {
    assetFiles: {
      png1x: { filename: "1.png", mime: "image/png", bytes: 2, sha256: contentHash(png1xBytes) },
      svg: { filename: "1.svg", mime: "image/svg+xml", bytes: 50, sha256: "sha256:abc" },
    } as any,
  });

  // Post element declaring SVG
  await client.postElement(batchRes.batchId, el);
  // Upload png1x only
  await client.uploadAsset(batchRes.batchId, el.clientElementId, "png1x", png1xBytes);

  // Direct commit without uploading declared SVG and without reconciling metadata -> rejected
  await assert.rejects(
    async () => client.commitElement(batchRes.batchId, el.clientElementId),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.status, 400);
      assert.match(err.message, /Declared asset svg is missing/);
      return true;
    }
  );
});

test("Contract: uploading differing bytes for same asset kind triggers conflict error", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileConflict",
    fileName: "Test",
    scope: dummyScope,
    elementCount: 1,
  });

  const el = createDummyElement("200:1");
  await client.postElement(batchRes.batchId, el);

  const bytes1 = new Uint8Array([1, 2, 3]);
  const bytes2 = new Uint8Array([4, 5, 6]);

  // First upload succeeds
  await client.uploadAsset(batchRes.batchId, el.clientElementId, "png1x", bytes1);

  // Second upload with conflicting bytes for the same element and kind
  await assert.rejects(
    async () => client.uploadAsset(batchRes.batchId, el.clientElementId, "png1x", bytes2),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.status, 409);
      assert.match(err.message, /Asset conflict/);
      return true;
    }
  );
});

test("Contract: skipped optional SVG reconciles metadata before commit and does not commit lying metadata", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileSvgSkip",
    fileName: "Vector Test",
    scope: dummyScope,
    elementCount: 1,
  });

  const png1xBytes = new Uint8Array([1, 2, 3]);
  const oversizeSvgBytes = new Uint8Array(1.5 * 1024 * 1024); // 1.5 MB exceeds limit

  const el = createDummyElement("300:1", {
    assetFiles: {
      png1x: { filename: "vector.png", mime: "image/png", bytes: 3, sha256: contentHash(png1xBytes) },
      svg: { filename: "vector.svg", mime: "image/svg+xml", bytes: oversizeSvgBytes.byteLength, sha256: contentHash(oversizeSvgBytes) },
    } as any,
  });

  // Client skips oversize SVG and reconciles metadata before commit
  const res = await client.uploadElement(
    batchRes.batchId,
    el,
    {
      png1x: png1xBytes,
      svg: oversizeSvgBytes,
    },
    { allowSvgSkip: true }
  );

  assert.equal(res.partial, false);
  assert.equal(res.archiveStatus, "new");
  assert.equal(res.assetResults.svg?.status, "skipped");

  // Check stored metadata on server: SVG was reconciled out, not lying!
  const batches = serverInstance.getBatches();
  const batch = batches.get(batchRes.batchId);
  const storedEl = batch.elements.get(el.clientElementId);
  assert.equal(storedEl.assetFiles.svg, undefined);
  assert.ok(storedEl.assetFiles.png1x);
});

test("Contract: fileKey null accepted and identity scoped across batch, commit, and lookup", async () => {
  const batchRes = await client.createBatch({
    fileKey: null,
    fileName: "Unsaved Draft",
    scope: dummyScope,
    elementCount: 1,
  });

  const png1xBytes = new Uint8Array([5, 6, 7]);
  const el = createDummyElement("400:1", {
    fileKey: null,
    assetFiles: {
      png1x: { filename: "draft.png", mime: "image/png", bytes: 3, sha256: contentHash(png1xBytes) },
    } as any,
  });

  const uploadResult = await client.uploadElement(batchRes.batchId, el, { png1x: png1xBytes });
  assert.equal(uploadResult.partial, false);
  assert.equal(uploadResult.archiveStatus, "new");

  // Lookup with fileKey: null finds the element
  const lookupRes = await client.lookup(null, ["400:1"]);
  assert.equal(lookupRes.elements.length, 1);
  assert.equal(lookupRes.elements[0].nodeId, "400:1");
});

test("Contract: 401 Unauthorized propagates immediately and fails request", async () => {
  const unauthedClient = new DezApiClient({
    baseUrl: serverInstance.baseUrl,
    token: "invalid-token", // triggers 401 on dev-server
    timeoutMs: 1000,
    maxRetries: 0,
  });

  await assert.rejects(
    async () => unauthedClient.getHealth(),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.code, "UPLOAD_401");
      assert.equal(err.status, 401);
      assert.equal(err.retryable, false);
      return true;
    }
  );
});

test("Contract: conflicting 409 on element metadata rejects rather than claiming existing success", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileMetaConflict",
    fileName: "Meta Conflict",
    scope: dummyScope,
    elementCount: 1,
  });

  const pngBytes = new Uint8Array([21, 22, 23]);
  const el1 = createDummyElement("700:1", {
    contentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    assetFiles: {
      png1x: { filename: "c.png", mime: "image/png", bytes: 3, sha256: contentHash(pngBytes) },
    } as any,
  });

  // Post and commit el1
  await client.postElement(batchRes.batchId, el1);
  await client.uploadAsset(batchRes.batchId, el1.clientElementId, "png1x", pngBytes);
  await client.commitElement(batchRes.batchId, el1.clientElementId);

  // Attempt to post element with same clientElementId but differing contentHash
  const elConflict = createDummyElement("700:1", {
    contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
    assetFiles: {
      png1x: { filename: "c.png", mime: "image/png", bytes: 3, sha256: contentHash(pngBytes) },
    } as any,
  });

  await assert.rejects(
    async () => client.postElement(batchRes.batchId, elConflict),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.status, 409);
      assert.match(err.message, /Element conflict/i);
      return true;
    }
  );
});

test("Contract: response body stall on mutating commit retried with Idempotency-Key guarantees single side-effect count", async () => {
  const batchRes = await client.createBatch({
    fileKey: "FileStall",
    fileName: "Stall Test",
    scope: dummyScope,
    elementCount: 1,
  });

  const pngBytes = new Uint8Array([31, 32, 33]);
  const el = createDummyElement("800:1", {
    assetFiles: {
      png1x: { filename: "s.png", mime: "image/png", bytes: 3, sha256: contentHash(pngBytes) },
    } as any,
  });

  await client.postElement(batchRes.batchId, el);
  await client.uploadAsset(batchRes.batchId, el.clientElementId, "png1x", pngBytes);

  let firstAttemptStalled = false;
  let commitAttempts = 0;

  // Custom fetch wrapper around real server: stall body on first attempt
  const customFetch: typeof fetch = async (input, init) => {
    const urlStr = input.toString();
    if (urlStr.endsWith("/commit")) {
      commitAttempts++;
      const realRes = await fetch(input, init);
      if (!firstAttemptStalled) {
        firstAttemptStalled = true;
        // Server already received and committed the element!
        // Stall the response body to trigger body timeout in client
        return {
          status: realRes.status,
          headersObject: { "content-type": "application/json" },
          async text() {
            await new Promise((resolve) => setTimeout(resolve, 80));
            return JSON.stringify({ archiveStatus: "new" });
          },
        } as any;
      }
      return realRes;
    }
    return fetch(input, init);
  };

  const retryClient = new DezApiClient({
    baseUrl: serverInstance.baseUrl,
    fetchFn: customFetch,
    timeoutMs: 30, // Shorter than 80ms body stall
    maxRetries: 1,
    retryDelaysMs: [5],
    sleepFn: () => Promise.resolve(),
  });

  const archivesBefore = serverInstance.getCommittedArchives().size;

  // Commit element: attempt 1 times out during body read; attempt 2 succeeds via idempotent retry
  const commitRes = await retryClient.commitElement(batchRes.batchId, el.clientElementId);
  assert.equal(commitRes.archiveStatus, "new");
  assert.equal(commitAttempts, 2);

  // Verified: exactly ONE entry was added to archives (side-effect count is exactly 1, not 2)
  const archivesAfter = serverInstance.getCommittedArchives().size;
  assert.equal(archivesAfter, archivesBefore + 1);
});

test("Contract: HTTP requests send X-Dez-Schema-Version: '3' and dev-server validates it", async () => {
  const health = await client.getHealth();
  assert.equal(health.ok, true);

  const batchRes = await client.createBatch({
    fileKey: "FileSchema",
    fileName: "Schema Test",
    scope: dummyScope,
    elementCount: 1,
  });

  const el = createDummyElement("999:1");
  const postRes = await client.postElement(batchRes.batchId, el);
  assert.equal(postRes.existing, false);

  // Sending an unsupported schema version returns 400 Bad Request
  const badClient = new DezApiClient({
    baseUrl: serverInstance.baseUrl,
    schemaVersion: "99",
    maxRetries: 0,
  });

  const el2 = createDummyElement("999:2");
  await assert.rejects(
    async () => badClient.postElement(batchRes.batchId, el2),
    (err: any) => {
      assert.ok(isApiError(err));
      assert.equal(err.status, 400);
      assert.match(err.message, /Unsupported schema version/i);
      return true;
    }
  );
});
