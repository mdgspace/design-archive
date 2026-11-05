import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { exportElement } from "../src/export";
import { buildElementV3, buildEnvelope } from "../src/metadata";
import { analyzeSubtree } from "../src/stats";

const schema = JSON.parse(readFileSync(new URL("../schema/element-v3.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validate = ajv.compile(schema);

async function sample(includePng2x: boolean) {
  const elements = [];
  // A PNG header with different render and layer bounds exercises the public
  // export-to-metadata seam without depending on Figma's renderer.
  const header = new Uint8Array(24);
  header.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  header.set([73, 72, 68, 82], 12);
  new DataView(header.buffer).setUint32(16, 37);
  new DataView(header.buffer).setUint32(20, 126);
  for (const id of ["source 1", "source_20_1"]) {
    const node = { id, name: "red icon", type: "VECTOR", width: 35, height: 125, visible: true, exportAsync: async () => header };
    const stats = analyzeSubtree(node);
    const rendered = await exportElement(node, { elementType: "icon", stats, includePng2x, includeSvg: false });
    elements.push(buildElementV3({
      id, name: node.name, nodeType: node.type, width: node.width, height: node.height,
      boundingBox: { x: 0, y: 0, width: node.width, height: node.height },
      pageName: "Examples", fileKey: null, fileName: "Example archive", creator: null,
      source: { discoveredBy: "user_selection", scanRootId: id, granularity: "balanced" },
      decision: { boundary: "complete_asset", signals: ["user_selection"], reviewRequired: false },
      stats, classification: { elementType: "icon", classification: { reason: "vector drawing" } },
      renders: rendered.renders, assetFiles: rendered.assetFiles, contentHash: rendered.contentHash,
      exportedAt: "2026-10-30T00:00:00.000Z",
    }));
  }
  return buildEnvelope({ fileKey: null, fileName: "Example archive", exportedBy: null,
    batchId: "example-batch", exportedAt: "2026-10-30T00:00:00.000Z",
    scope: { kind: "selection", pageIds: ["page:1"], pageNames: ["Examples"] },
    granularity: "balanced", elements,
    exportReport: { requestedIds: elements.map((element) => element.id), failed: [], skippedIds: [], complete: true },
  });
}

test("actual export and metadata builders satisfy Draft 2020-12 with or without PNG 2x", async () => {
  for (const includePng2x of [false, true]) {
    const envelope = await sample(includePng2x);
    assert.equal(validate(envelope), true, JSON.stringify(validate.errors));
    assert.equal(envelope.elements.length, 2);
    assert.notEqual(envelope.elements[0].clientElementId, envelope.elements[1].clientElementId);
    assert.equal(envelope.elements[0].contentHash, envelope.elements[1].contentHash);
    assert.deepEqual(envelope.elements[0].renders.png1x, { width: 37, height: 126, scale: 1 });
    assert.equal(Boolean(envelope.elements[0].assetFiles.png2x), includePng2x);
    assert.equal(envelope.elements[0].deepLink, null);
  }
});

test("anonymized Schema 3 example validates", () => {
  const example = JSON.parse(readFileSync(new URL("./fixtures/metadata-v3.json", import.meta.url), "utf8"));
  assert.equal(validate(example), true, JSON.stringify(validate.errors));
});

test("machine schema rejects invalid transport keys and malformed selection reports", async () => {
  const envelope = await sample(false);
  envelope.elements[0].clientElementId = "invalid;transport-key";
  assert.equal(validate(envelope), false);
  const fresh = await sample(false);
  const malformed = { ...fresh, exportReport: { requestedIds: ["source 1"], complete: true } };
  assert.equal(validate(malformed), false);
});
