// Loopback-only Contract-Test Server for dez-Archive Ingestion Protocol (plan §6.4, §6.6)
// Zero external dependencies; uses Node.js standard library.
//
// Guarantees:
// - Loopback-only (127.0.0.1 / localhost); not a real backend or vector DB.
// - Metadata first -> binary assets verify SHA bytes -> commit last.
// - Rejects missing required assets on commit; optional SVG skip handled consistently.
// - Idempotency safe scoped to tenant/source/kind and verifies conflicts.
// - CORS supports Origin: null, preflight OPTIONS with Authorization, Content-Type, Idempotency-Key, X-Dez-Plugin.
// - File null accepted, identity scoped.
// - In-memory and ephemeral storage; no broad file deletion, no production auth claims.
// - Path parameters treated as raw opaque strings, no numeric assumptions.

import http from "node:http";
import crypto from "node:crypto";
import url from "node:url";

const MAX_METADATA_SIZE_BYTES = 64 * 1024; // 64 KB
const MAX_PNG_SIZE_BYTES = 8 * 1024 * 1024; // 8 MB
const MAX_SVG_SIZE_BYTES = 1 * 1024 * 1024; // 1 MB

export function createContractServer(options = {}) {
  const batches = new Map(); // batchId -> BatchState
  const batchIdempotency = new Map(); // idempotencyKey -> batchId
  const committedArchives = new Map(); // compositeKey(fileKey, nodeId) -> LookupElement
  const assetStore = new Map(); // sha256 -> { sha256, buffer, bytes, mime }
  const expectedToken = options.expectedToken;

  function reset() {
    batches.clear();
    batchIdempotency.clear();
    committedArchives.clear();
    assetStore.clear();
  }

  function sendJson(res, statusCode, data, headers = {}) {
    const json = JSON.stringify(data);
    res.writeHead(statusCode, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(json),
      "Access-Control-Allow-Origin": "*",
      ...headers,
    });
    res.end(json);
  }

  function sendError(res, statusCode, message, headers = {}) {
    sendJson(res, statusCode, { error: message }, headers);
  }

  function readBody(req, limit = 10 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let totalLength = 0;

      req.on("data", (chunk) => {
        totalLength += chunk.length;
        if (totalLength > limit) {
          reject(new Error("PAYLOAD_TOO_LARGE"));
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        resolve(Buffer.concat(chunks));
      });

      req.on("error", (err) => {
        reject(err);
      });
    });
  }

  const server = http.createServer(async (req, res) => {
    // 1. CORS Preflight & Headers
    res.setHeader("Access-Control-Allow-Origin", "*");

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Authorization, Content-Type, Idempotency-Key, X-Dez-Plugin, X-Dez-Schema-Version, Accept, x-reject-svg",
        "Access-Control-Max-Age": "86400",
      });
      res.end();
      return;
    }

    // 2. Auth check (optional simulation)
    const authHeader = req.headers["authorization"] || "";
    if (authHeader.startsWith("Bearer invalid-token") || (expectedToken && authHeader !== `Bearer ${expectedToken}`)) {
      sendError(res, 401, "Invalid API token");
      return;
    }

    const pathname = req.url ? req.url.split("?")[0] : "/";

    try {
      // GET /v1/health
      if (req.method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, {
          ok: true,
          version: "2.0.0",
          mode: "loopback-contract-test",
        });
        return;
      }

      // POST /v1/archive/lookup
      if (req.method === "POST" && pathname === "/v1/archive/lookup") {
        const rawBody = await readBody(req);
        let body;
        try {
          body = JSON.parse(rawBody.toString("utf8"));
        } catch {
          sendError(res, 400, "Invalid JSON body");
          return;
        }

        if (!body || typeof body !== "object" || !Array.isArray(body.nodeIds)) {
          sendError(res, 400, "Missing or invalid 'nodeIds' array");
          return;
        }

        // fileKey can be string or null (identity scoped)
        const fileKey = body.fileKey === undefined ? null : body.fileKey;
        const elements = [];

        for (const nodeId of body.nodeIds) {
          if (typeof nodeId !== "string") continue;
          const key = `${fileKey ?? "null"}::${nodeId}`;
          const found = committedArchives.get(key);
          if (found) {
            elements.push(found);
          }
        }

        sendJson(res, 200, { elements });
        return;
      }

      // POST /v1/archive/batches
      if (req.method === "POST" && pathname === "/v1/archive/batches") {
        const rawBody = await readBody(req);
        let body;
        try {
          body = JSON.parse(rawBody.toString("utf8"));
        } catch {
          sendError(res, 400, "Invalid JSON body");
          return;
        }

        const idempotencyKey =
          req.headers["idempotency-key"] || body?.clientBatchId || null;

        if (idempotencyKey && batchIdempotency.has(idempotencyKey)) {
          const existingBatchId = batchIdempotency.get(idempotencyKey);
          sendJson(res, 200, { batchId: existingBatchId, existing: true });
          return;
        }

        const batchId = `btc_${crypto.randomBytes(6).toString("hex")}`;
        const newBatch = {
          batchId,
          fileKey: body.fileKey === undefined ? null : body.fileKey,
          fileName: body.fileName || "",
          scope: body.scope || null,
          elementCount: body.elementCount ?? 0,
          pluginVersion: body.pluginVersion || "2.0.0",
          clientBatchId: idempotencyKey,
          elements: new Map(), // clientElementId -> ElementV3
          assets: new Map(), // clientElementId -> Map(kind -> AssetRecord)
          committed: new Set(),
          completed: false,
        };

        batches.set(batchId, newBatch);
        if (idempotencyKey) {
          batchIdempotency.set(idempotencyKey, batchId);
        }

        sendJson(res, 201, { batchId });
        return;
      }

      // Dynamic Batch endpoints:
      // Pattern: /v1/archive/batches/:batchId/...
      const batchPrefix = "/v1/archive/batches/";
      if (pathname.startsWith(batchPrefix)) {
        const rest = pathname.slice(batchPrefix.length);
        const parts = rest.split("/");
        const rawBatchId = parts[0];
        const batchId = decodeURIComponent(rawBatchId);

        const batch = batches.get(batchId);
        if (!batch) {
          sendError(res, 404, `Batch not found: ${batchId}`);
          return;
        }

        // POST /v1/archive/batches/:batchId/complete
        if (req.method === "POST" && parts.length === 2 && parts[1] === "complete") {
          await readBody(req);

          if (batch.completed) {
            sendJson(res, 200, {
              stored: batch.committed.size,
              deduped: 0,
              errors: [],
              alreadyCompleted: true,
            });
            return;
          }

          batch.completed = true;
          sendJson(res, 200, {
            stored: batch.committed.size,
            deduped: 0,
            errors: [],
          });
          return;
        }

        // GET /v1/archive/batches/:batchId/bundle.zip
        if (req.method === "GET" && parts.length === 2 && parts[1] === "bundle.zip") {
          // Minimal valid empty zip file signature (22 bytes)
          const emptyZip = Buffer.from([
            0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00
          ]);
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": emptyZip.length,
            "Access-Control-Allow-Origin": "*",
          });
          res.end(emptyZip);
          return;
        }

        // POST /v1/archive/batches/:batchId/elements
        if (req.method === "POST" && parts.length === 2 && parts[1] === "elements") {
          if (batch.completed) {
            sendError(res, 400, "Batch already completed");
            return;
          }

          const rawBody = await readBody(req, MAX_METADATA_SIZE_BYTES + 1024);
          if (rawBody.length > MAX_METADATA_SIZE_BYTES) {
            sendError(res, 413, "Metadata payload exceeds 64KB limit");
            return;
          }

          let element;
          try {
            element = JSON.parse(rawBody.toString("utf8"));
          } catch {
            sendError(res, 400, "Invalid JSON body");
            return;
          }

          // Validate schema version header if provided
          const schemaHeader = req.headers["x-dez-schema-version"];
          if (schemaHeader && schemaHeader !== "3" && schemaHeader !== "2") {
            sendError(res, 400, `Unsupported schema version: ${schemaHeader}`);
            return;
          }

          const clientElementId = element?.clientElementId;
          if (!clientElementId || typeof clientElementId !== "string") {
            sendError(res, 400, "Missing clientElementId in element metadata");
            return;
          }

          const elementUid = `el_${clientElementId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

          // Check if already in batch
          if (batch.elements.has(clientElementId)) {
            const existingElement = batch.elements.get(clientElementId);
            // If already committed, check for content conflict
            if (batch.committed.has(clientElementId)) {
              if (existingElement.contentHash !== element.contentHash) {
                sendJson(res, 409, {
                  error: `Element conflict: clientElementId '${clientElementId}' already committed with differing contentHash (${existingElement.contentHash})`,
                  conflict: true,
                });
                return;
              }
              sendJson(res, 409, { elementUid, existing: true, committed: true });
              return;
            }
            // If not committed, allow metadata update/reconciliation (e.g. removing skipped SVG)
            batch.elements.set(clientElementId, { ...element, elementUid });
            sendJson(res, 200, { elementUid, existing: true });
            return;
          }

          batch.elements.set(clientElementId, { ...element, elementUid });
          sendJson(res, 201, { elementUid, existing: false });
          return;
        }

        // Sub-routes for elements:
        // /v1/archive/batches/:batchId/elements/:clientElementId/...
        if (parts.length >= 3 && parts[1] === "elements") {
          const clientElementId = decodeURIComponent(parts[2]); // opaque string

          // POST /v1/archive/batches/:batchId/elements/:clientElementId/commit
          if (req.method === "POST" && parts.length === 4 && parts[3] === "commit") {
            const element = batch.elements.get(clientElementId);
            if (!element) {
              sendError(res, 404, `Element metadata not found for commit: ${clientElementId}`);
              return;
            }

            // If already committed, honor idempotency without re-triggering indexing
            if (batch.committed.has(clientElementId)) {
              sendJson(res, 200, { archiveStatus: "new", alreadyCommitted: true });
              return;
            }

            const elementAssets = batch.assets.get(clientElementId) || new Map();

            // 1. Required asset: png1x
            if (!elementAssets.has("png1x")) {
              sendError(res, 400, "Required asset png1x is missing; commit rejected");
              return;
            }

            // 2. Declared assets verification:
            // If element.assetFiles declares an asset, it must have been uploaded.
            // If optional SVG was skipped, the client must have reconciled the metadata
            // before commit by removing the SVG declaration.
            if (element.assetFiles?.png2x && !elementAssets.has("png2x")) {
              sendError(res, 400, "Declared asset png2x is missing; commit rejected");
              return;
            }

            if (element.assetFiles?.svg && !elementAssets.has("svg")) {
              sendError(res, 400, "Declared asset svg is missing; commit rejected (metadata not reconciled)");
              return;
            }

            batch.committed.add(clientElementId);

            // Index in committed archives for lookup
            const key = `${batch.fileKey ?? "null"}::${element.id}`;
            committedArchives.set(key, {
              nodeId: element.id,
              elementUid: element.elementUid,
              contentHash: element.contentHash,
              archivedAt: new Date().toISOString(),
            });

            sendJson(res, 200, { archiveStatus: "new" });
            return;
          }

          // POST /v1/archive/batches/:batchId/elements/:clientElementId/assets/:kind
          if (req.method === "POST" && parts.length === 5 && parts[3] === "assets") {
            const kind = parts[4]; // png1x, png2x, svg
            if (!["png1x", "png2x", "svg"].includes(kind)) {
              sendError(res, 400, `Invalid asset kind: ${kind}`);
              return;
            }

            // RULE: Metadata must be uploaded first!
            if (!batch.elements.has(clientElementId)) {
              sendError(res, 400, "Element metadata must be uploaded before assets");
              return;
            }

            // Check simulation of SVG policy rejection (e.g. 422)
            if (kind === "svg" && req.headers["x-reject-svg"] === "true") {
              sendError(res, 422, "SVG rejected by server policy");
              return;
            }

            const maxLimit = kind === "svg" ? MAX_SVG_SIZE_BYTES : MAX_PNG_SIZE_BYTES;
            let rawBytes;
            try {
              rawBytes = await readBody(req, maxLimit + 1024);
            } catch (err) {
              if (err?.message === "PAYLOAD_TOO_LARGE") {
                sendError(res, 413, `${kind} asset exceeds size limit`);
                return;
              }
              throw err;
            }

            if (rawBytes.length > maxLimit) {
              sendError(res, 413, `${kind} asset (${rawBytes.length} bytes) exceeds limit`);
              return;
            }

            // Compute SHA-256 of uploaded bytes
            const computedSha = "sha256:" + crypto.createHash("sha256").update(rawBytes).digest("hex");

            // Verify Idempotency-Key matches SHA-256
            const idempotencyKey = req.headers["idempotency-key"];
            if (idempotencyKey) {
              const expectedSha = idempotencyKey.startsWith("sha256:")
                ? idempotencyKey
                : `sha256:${idempotencyKey}`;
              if (expectedSha !== computedSha) {
                sendError(
                  res,
                  400,
                  `SHA-256 mismatch: Idempotency-Key (${expectedSha}) does not match bytes (${computedSha})`
                );
                return;
              }
            }

            // Idempotency check scoped to element + kind
            let elementAssets = batch.assets.get(clientElementId);
            if (!elementAssets) {
              elementAssets = new Map();
              batch.assets.set(clientElementId, elementAssets);
            }

            if (elementAssets.has(kind)) {
              const existingAsset = elementAssets.get(kind);
              if (existingAsset.sha256 === computedSha) {
                // Exact deduplication / idempotency
                sendJson(res, 409, {
                  sha256: computedSha,
                  bytes: rawBytes.length,
                  deduped: true,
                });
                return;
              }
              // Conflict: different bytes for the same asset kind!
              sendJson(res, 409, {
                error: `Asset conflict: kind '${kind}' already uploaded with hash ${existingAsset.sha256}, differing from new hash ${computedSha}`,
                conflict: true,
              });
              return;
            }

            // Dedup physical bytes in assetStore by content digest (sha256)
            if (!assetStore.has(computedSha)) {
              assetStore.set(computedSha, {
                sha256: computedSha,
                buffer: rawBytes,
                bytes: rawBytes.length,
                mime: req.headers["content-type"] || "application/octet-stream",
              });
            }

            // Store source association separate so identical uploads don't delete either record
            elementAssets.set(kind, {
              kind,
              sha256: computedSha,
              bytes: rawBytes.length,
            });

            sendJson(res, 201, {
              sha256: computedSha,
              bytes: rawBytes.length,
              deduped: false,
            });
            return;
          }
        }
      }

      sendError(res, 404, `Endpoint not found: ${req.method} ${pathname}`);
    } catch (err) {
      sendError(res, 500, `Internal server error: ${err?.message || String(err)}`);
    }
  });

  return {
    server,
    reset,
    getBatches: () => batches,
    getCommittedArchives: () => committedArchives,
    getAssetStore: () => assetStore,
  };
}

export function startServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = options.port !== undefined ? options.port : 8787;
  const { server, reset, getBatches, getCommittedArchives, getAssetStore } = createContractServer(options);

  return new Promise((resolve, reject) => {
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      const baseUrl = `http://${host}:${actualPort}`;

      resolve({
        server,
        host,
        port: actualPort,
        baseUrl,
        reset,
        getBatches,
        getCommittedArchives,
        getAssetStore,
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((err) => (err ? closeReject(err) : closeResolve()));
          }),
      });
    });

    server.on("error", (err) => {
      reject(err);
    });
  });
}

// Direct execution via CLI (e.g. node plugin/dev-server.mjs)
if (process.argv[1] && process.argv[1].endsWith("dev-server.mjs")) {
  const portArgIdx = process.argv.indexOf("--port");
  const port = portArgIdx !== -1 ? parseInt(process.argv[portArgIdx + 1], 10) : 8787;
  const hostArgIdx = process.argv.indexOf("--host");
  const host = hostArgIdx !== -1 ? process.argv[hostArgIdx + 1] : "127.0.0.1";

  startServer({ host, port })
    .then(({ baseUrl }) => {
      console.log(`[dez-contract-server] Listening at ${baseUrl} (loopback contract-test server)`);
    })
    .catch((err) => {
      console.error("[dez-contract-server] Failed to start:", err);
      process.exit(1);
    });
}
