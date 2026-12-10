import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RequestListener } from "node:http";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { startServer } from "../dev-server.mjs";
import { DezApiClient } from "../src/api";
import type { ElementV3 } from "../src/types";
import { toClientElementId } from "../src/utils";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  "base64",
);
const png2x = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=",
  "base64",
);
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="red"/></svg>');
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fileKey = "SyntheticUploadTest";
const fixture = JSON.parse(readFileSync(new URL("./fixtures/metadata-v3.json", import.meta.url), "utf8"));
const schema = JSON.parse(readFileSync(new URL("../schema/element-v3.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validate = ajv.compile(schema);

function element(id: string): ElementV3 {
  const clientElementId = toClientElementId(id);
  return {
    ...fixture.elements[0],
    id,
    clientElementId,
    fileKey,
    nodePathIds: [id],
    dimensions: { width: 1, height: 1, aspectRatio: 1 },
    boundingBox: { x: 0, y: 0, width: 1, height: 1 },
    source: { ...fixture.elements[0].source, scanRootId: id },
    renders: { png1x: { width: 1, height: 1, scale: 1 }, png2x: { width: 2, height: 2, scale: 2 } },
    contentHash: `sha256:${digest(png)}`,
    assetFiles: {
      png1x: { filename: `${clientElementId}.png`, mime: "image/png", bytes: png.length, sha256: digest(png), status: "ok" },
      png2x: { filename: `${clientElementId}@2x.png`, mime: "image/png", bytes: png2x.length, sha256: digest(png2x), status: "ok" },
      svg: { filename: `${clientElementId}.svg`, mime: "image/svg+xml", bytes: svg.length, sha256: digest(svg), status: "ok" },
    },
  };
}

test("real HTTP upload repairs a partial element and deduplicates bytes without merging sources", async (t) => {
  const token = "synthetic-loopback-token";
  const server = await startServer({ port: 0, expectedToken: token });
  t.after(() => server.close());

  const first = element("I12:34;56:78");
  const second = element("I12:34;56:79");
  assert.equal(validate({
    ...fixture,
    fileKey,
    fileKeySource: "pasted_url",
    elements: [first, second],
    exportReport: { requestedIds: [first.id, second.id], failed: [], skippedIds: [], complete: true },
  }), true, JSON.stringify(validate.errors));

  const requests: string[] = [];
  const rejectedKeys: Array<string | string[] | undefined> = [];
  const original = server.server.listeners("request")[0] as RequestListener;
  server.server.removeListener("request", original);
  server.server.on("request", (req, res) => {
    const path = req.url ?? "";
    requests.push(path);
    if (path.endsWith(`/${first.clientElementId}/assets/svg`) && rejectedKeys.length < 2) {
      rejectedKeys.push(req.headers["idempotency-key"]);
      req.resume();
      res.writeHead(503, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify({ error: "Synthetic temporary SVG failure" }));
      return;
    }
    original(req, res);
  });

  const client = new DezApiClient({
    baseUrl: server.baseUrl, token, timeoutMs: 5000, maxRetries: 1, retryDelaysMs: [1],
  });
  const health = await client.getHealth();
  assert.equal(health.ok, true);
  assert.equal(health.version, "2.0.0");
  assert.equal(health.mode, "loopback-contract-test");
  const batchRequest = {
    fileKey, fileName: "Synthetic Upload", scope: fixture.scope, elementCount: 2, clientBatchId: "synthetic-upload",
  };
  const { batchId } = await client.createBatch(batchRequest);
  assert.deepEqual(await client.createBatch(batchRequest), { batchId, existing: true });
  assert.equal(server.getBatches().size, 1);

  const freshBatch = await client.createBatch({ ...batchRequest, clientBatchId: undefined });
  assert.notEqual(freshBatch.batchId, batchId);

  const assets = { png1x: png, png2x, svg };
  const partial = await client.uploadElement(batchId, first, assets);
  assert.equal(partial.partial, true);
  assert.equal(partial.archiveStatus, "unknown");
  assert.equal(partial.clientElementId, "I12_3a_34_3b_56_3a_78");
  assert.equal(partial.assetResults.png1x?.sha256, first.contentHash);
  assert.equal(partial.assetResults.png1x?.deduped, false);
  assert.equal(partial.assetResults.png2x?.sha256, `sha256:${digest(png2x)}`);
  assert.deepEqual(rejectedKeys, Array(2).fill(`sha256:${digest(svg)}`));
  const elementPath = `/v1/archive/batches/${batchId}/elements/${first.clientElementId}`;
  assert.deepEqual(requests.slice(-5), [
    `/v1/archive/batches/${batchId}/elements`,
    `${elementPath}/assets/png1x`,
    `${elementPath}/assets/png2x`,
    `${elementPath}/assets/svg`,
    `${elementPath}/assets/svg`,
  ]);
  assert.deepEqual((await client.lookup(fileKey, [first.id])).elements, []);
  await assert.rejects(client.commitElement(batchId, first.clientElementId), { status: 400 });

  const repaired = await client.uploadElement(batchId, first, assets);
  assert.equal(repaired.partial, false);
  assert.equal(repaired.archiveStatus, "new");
  assert.equal(repaired.assetResults.png1x?.deduped, true);
  assert.equal(repaired.assetResults.png2x?.deduped, true);
  assert.equal(repaired.assetResults.svg?.sha256, `sha256:${digest(svg)}`);
  const repeatedCommit = await client.commitElement(batchId, first.clientElementId);
  assert.equal(repeatedCommit.archiveStatus, "new");
  assert.equal(server.getCommittedArchives().size, 1);

  const sibling = await client.uploadElement(batchId, second, assets);
  assert.equal(sibling.partial, false);
  assert.notEqual(sibling.elementUid, repaired.elementUid);
  assert.equal(sibling.assetResults.png2x?.sha256, `sha256:${digest(png2x)}`);
  assert.equal(server.getCommittedArchives().size, 2);
  const completion = { uploaded: [first.id, second.id], failed: [] };
  assert.equal((await client.completeBatch(batchId, completion)).stored, 2);
  assert.equal((await client.completeBatch(batchId, completion)).stored, 2);
  assert.equal(server.getCommittedArchives().size, 2);

  const lookup = await client.lookup(fileKey, [first.id, second.id]);
  assert.deepEqual(lookup.elements.map(({ nodeId, elementUid, contentHash }) => ({ nodeId, elementUid, contentHash })), [
    { nodeId: first.id, elementUid: repaired.elementUid, contentHash: first.contentHash },
    { nodeId: second.id, elementUid: sibling.elementUid, contentHash: second.contentHash },
  ]);
  assert.deepEqual((await client.lookup("DifferentSyntheticFile", [first.id, second.id])).elements, []);
  assert.equal(server.getAssetStore().size, 3);
  assert.deepEqual(server.getAssetStore().get(first.contentHash)?.buffer, png);
  assert.deepEqual(server.getAssetStore().get(`sha256:${digest(svg)}`)?.buffer, svg);
  assert.deepEqual(server.getAssetStore().get(`sha256:${digest(png2x)}`)?.buffer, png2x);
});
