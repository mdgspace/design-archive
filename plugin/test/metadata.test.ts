import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDeepLink,
  buildElementV3,
  buildEnvelope,
  decodeClientElementId,
  parseFileKey,
  toClientElementId,
  toIndexDocument,
  toLegacyV1,
  toLegacyV1Envelope,
  toSnakeCase,
  validateElementV3,
  type BuildElementInput,
  type BuildEnvelopeInput,
} from "../src/metadata";
import type { SubtreeStats } from "../src/stats";

const SAMPLE_HASH = "0".repeat(64);
const SAMPLE_CONTENT_HASH = `sha256:${SAMPLE_HASH}`;

function makeSampleStats(overrides: Partial<SubtreeStats> = {}): SubtreeStats {
  return {
    nodeCount: 17,
    textNodes: 1,
    vectorNodes: 8,
    rasterNodes: 0,
    effectNodes: 0,
    maxDepth: 3,
    fonts: new Map([
      [
        "Irish Grover",
        {
          family: "Irish Grover",
          styles: new Set(["Regular"]),
          weights: new Set([400]),
          sizes: new Set([48]),
          uses: 3,
        },
      ],
    ]),
    colors: new Map([
      ["#360A5C", 12],
      ["#F98510", 5],
    ]),
    text: ["Example Studio."],
    hasMissingFont: false,
    hasEffects: false,
    hasBlur: false,
    isMasked: false,
    isTransparent: true,
    ...overrides,
  };
}

function pngAsset(
  filename: string,
  bytes = 1000,
  sha256 = SAMPLE_HASH,
): BuildElementInput["assetFiles"]["png1x"] {
  return { filename, mime: "image/png", bytes, sha256 };
}

function makeElement(overrides: Partial<BuildElementInput> = {}) {
  const id = overrides.id ?? "13:16";
  const width = overrides.width ?? 100;
  const height = overrides.height ?? 100;
  return buildElementV3({
    id,
    name: "Element",
    nodeType: "FRAME",
    width,
    height,
    boundingBox: { x: 0, y: 0, width, height },
    pageName: "Elements",
    fileKey: "AbC123xyz",
    fileName: "example studio.",
    creator: null,
    source: { discoveredBy: "heuristic", scanRootId: id, granularity: "balanced" },
    decision: { boundary: "complete_asset", signals: [], reviewRequired: false },
    stats: makeSampleStats(),
    classification: { elementType: "component", classification: { reason: "component" } },
    renders: { png1x: { width, height, scale: 1 } },
    assetFiles: { png1x: pngAsset("element_1x.png") },
    contentHash: SAMPLE_CONTENT_HASH,
    ...overrides,
  });
}

function makeEnvelope(input: Pick<BuildEnvelopeInput, "elements"> & Partial<BuildEnvelopeInput>) {
  return buildEnvelope({
    fileKey: "AbC123xyz",
    fileName: "example studio.",
    exportedBy: null,
    scope: { kind: "page", pageIds: ["0:1"], pageNames: ["Elements"] },
    granularity: "balanced",
    ...input,
  });
}

test("buildDeepLink: returns null when fileKey is null", () => {
  assert.equal(buildDeepLink(null, "example studio.", "13:16"), null);
});

test("buildDeepLink: constructs canonical URL with design prefix and dashed node-id", () => {
  assert.equal(
    buildDeepLink("AbC123xyz", "example studio.", "13:16"),
    "https://www.figma.com/design/AbC123xyz/example-studio.?node-id=13-16",
  );
});

test("parseFileKey: extracts fileKey from design and legacy file URLs", () => {
  assert.equal(
    parseFileKey("https://www.figma.com/design/ExampleFigmaFileKey123/example-studio?node-id=13-16"),
    "ExampleFigmaFileKey123",
  );
  assert.equal(parseFileKey("https://www.figma.com/file/AbC123xyz/my-file"), "AbC123xyz");
  assert.equal(parseFileKey("https://example.com/not-a-figma-url"), null);
});

test("buildElementV3: creates canonical element satisfying schema v3", () => {
  const hash1x = "9f2c1d".padEnd(64, "0");
  const element = makeElement({
    name: "logo/primary",
    nodeType: "COMPONENT",
    width: 473,
    height: 559,
    boundingBox: { x: 100, y: 200, width: 473, height: 559 },
    creator: { id: "123456", name: "Weaver", photoUrl: null },
    source: { discoveredBy: "component_library", scanRootId: "0:1", granularity: "balanced" },
    decision: { boundary: "complete_asset", signals: ["component", "name_match:logo"], reviewRequired: false },
    classification: { elementType: "logo", classification: { reason: "component + logo name", confidence: 0.95 } },
    renders: {
      png1x: { width: 473, height: 559, scale: 1 },
      png2x: { width: 946, height: 1118, scale: 2 },
      svg: { width: 473, height: 559, scale: 1 },
    },
    assetFiles: {
      png1x: pngAsset("logo-primary_13-16_1x.png", 18342, hash1x),
      png2x: pngAsset("logo-primary_13-16_2x.png", 51210, "7ab".padEnd(64, "0")),
      svg: {
        filename: "logo-primary_13-16.svg",
        mime: "image/svg+xml",
        bytes: 4210,
        sha256: "c4d5".padEnd(64, "0"),
        status: "ok",
        reason: null,
      },
    },
    contentHash: `sha256:${hash1x}`,
  });

  assert.equal(element.id, "13:16");
  assert.equal(element.clientElementId, toClientElementId("13:16"));
  assert.equal(element.name, "logo/primary");
  assert.equal(element.elementType, "logo");
  assert.equal(element.contentHashScope, "png_1x");
  assert.deepEqual(element.dimensions, { width: 473, height: 559, aspectRatio: 0.846 });

  const validation = validateElementV3(element);
  assert.equal(validation.valid, true, `Validation failed: ${validation.errors.join(", ")}`);
});

test("buildElementV3: flags oversize elements and records warning", () => {
  const element = makeElement({
    id: "20:1",
    name: "Huge Panoramic Board",
    width: 6000,
    height: 800,
    pageName: "Canvas",
    classification: { elementType: "frame", classification: { reason: "artboard/frame fallback" } },
  });

  assert.equal(element.flags.oversize, true);
  assert.ok(element.warnings.some((w) => w.code === "oversize_element"));
});

test("buildEnvelope: packages elements into batch envelope", () => {
  const el = makeElement({ id: "1:2", name: "Frame 1", width: 334, height: 441 });
  const envelope = makeEnvelope({
    exportedBy: { id: "123", name: "Weaver", photoUrl: null },
    elements: [el],
  });

  assert.equal(envelope.schemaVersion, 3);
  assert.equal(envelope.pluginVersion, "1.0.0");
  assert.equal(envelope.elementCount, 1);
  assert.match(envelope.batchId, /^btc_/);
  assert.equal(envelope.elements.length, 1);
});

test("toLegacyV1: projects ElementV3 to exact v1 shape", () => {
  const el = makeElement({
    name: "logo",
    nodeType: "COMPONENT",
    width: 473,
    height: 559,
    fileKey: "ExampleFigmaFileKey123",
    classification: { elementType: "logo", classification: { reason: "component + logo name" } },
  });

  const legacy = toLegacyV1(el);
  assert.equal(legacy.id, "13:16");
  assert.equal(legacy.name, "logo");
  assert.deepEqual(legacy.dimensions, { width: 473, height: 559, aspectRatio: 0.846 });
  assert.deepEqual(legacy.tokens.palette, ["#360A5C", "#F98510"]);
  assert.ok(legacy.deepLink?.includes("13-16"));
});

test("toSnakeCase: serializes Envelope to example_search_ready.json format", () => {
  const el = makeElement({
    name: "logo",
    nodeType: "COMPONENT",
    width: 473,
    height: 559,
    fileKey: "local",
    classification: { elementType: "logo", classification: { reason: "component + logo name" } },
  });

  const snake = toSnakeCase(makeEnvelope({ fileKey: "local", elements: [el] }));
  assert.equal(snake.file_name, "example studio.");
  assert.equal(snake.artboard_count, 1);
  assert.equal(snake.artboards[0].id, "13:16");
  assert.equal(snake.artboards[0].name, "logo");
  assert.deepEqual(snake.artboards[0].palette, ["#360A5C", "#F98510"]);
  assert.ok(Array.isArray(snake.artboards[0].typography.fonts));
  assert.equal(typeof snake.artboards[0].typography.text, "string");
});

test("validateElementV3: detects invalid IDs, contentHash, and palette formatting", () => {
  const badElement = {
    ...makeElement(),
    id: "",
    clientElementId: "bad:id with colons and spaces",
    categoryTags: ["INVALID_TAG!"],
    palette: ["not-a-hex-color"],
    contentHash: "bad-hash",
  };

  const validation = validateElementV3(badElement);
  assert.equal(validation.valid, false);
  for (const field of ["id", "clientElementId", "contentHash", "categoryTag", "palette"]) {
    assert.ok(validation.errors.some((e) => e.includes(field)));
  }
});

test("validateElementV3: accepts Figma instance IDs and instance clientElementIds", () => {
  const baseValid = makeElement({ nodeType: "INSTANCE", width: 100, height: 40 });
  const ids = ["I13:16", "I13:16;14:20", "13:16", "13:16;14:20", "I13:16;I14:20;15:25"];

  for (const id of ids) {
    const clientId = toClientElementId(id);
    const val = validateElementV3({ ...baseValid, id, clientElementId: clientId });
    assert.equal(val.valid, true, `Expected ${id} (${clientId}) valid: ${val.errors.join(", ")}`);
  }
});

test("buildElementV3: correctly handles instance node IDs and replaces all colons", () => {
  const element = makeElement({
    id: "I13:16;14:20;15:25",
    name: "nested-instance-icon",
    nodeType: "INSTANCE",
    width: 24,
    height: 24,
    pageName: "Icons",
    fileName: "Design System",
    stats: makeSampleStats({
      nodeCount: 1,
      textNodes: 0,
      vectorNodes: 1,
      maxDepth: 1,
      fonts: new Map(),
      colors: new Map([["#112233", 1]]),
      text: [],
      isTransparent: false,
    }),
    classification: { elementType: "icon", classification: { reason: "icon instance" } },
  });

  assert.equal(element.id, "I13:16;14:20;15:25");
  assert.equal(element.clientElementId, toClientElementId("I13:16;14:20;15:25"));
  assert.ok(!element.clientElementId.includes(":"));
  assert.equal(
    element.deepLink,
    "https://www.figma.com/design/AbC123xyz/design-system?node-id=I13-16%3B14-20%3B15-25",
  );
  const val = validateElementV3(element);
  assert.equal(val.valid, true, `Validation failed: ${val.errors.join(", ")}`);
});

test("toLegacyV1Envelope: retains accurate optional fileKey and does not invent local-scratchpad", () => {
  const el = makeElement({
    name: "logo",
    nodeType: "COMPONENT",
    fileKey: null,
    fileName: "Design File",
    classification: { elementType: "icon", classification: { reason: "icon" } },
  });
  const legacy = toLegacyV1Envelope(
    makeEnvelope({ fileKey: null, fileName: "Design File", elements: [el] }),
  );
  assert.equal(legacy.fileKey, null);
});

test("toClientElementId: regression matrix proves fully collision-free, reversible opaque ID encoding across adversarial inputs", () => {
  const adversarialIds = [
    "13:16",
    "13-16",
    "13_16",
    "item 1",
    "item_20_1",
    "item_1",
    ":--",
    "-:-",
    "--:",
    "---",
    ":::",
    "I13:16;14:20;15:25",
    "I13-16;14-20;15-25",
    "I13_16;14_20;15_25",
    "I13:16-14:20",
    "I13-16:14-20",
    "icon/search",
    "icon_2f_search",
    "icon★star",
    "icon_u2605_star",
    "emoji🔥fire",
    "foo bar",
    "foo_20_bar",
    "foo__bar",
    "foo___bar",
    "a;b;c",
    "a:b:c",
    "a-b-c",
    "a_b_c",
  ];

  const encodedSet = new Set<string>();
  for (const id of adversarialIds) {
    const encoded = toClientElementId(id);
    assert.ok(!encodedSet.has(encoded), `Collision for "${id}": ${encoded}`);
    encodedSet.add(encoded);
    assert.equal(decodeClientElementId(encoded), id);
    assert.match(encoded, /^[a-zA-Z0-9_]+$/);
  }

  assert.notEqual(toClientElementId("item 1"), toClientElementId("item_20_1"));
  assert.notEqual(toClientElementId(":--"), toClientElementId("-:-"));
  assert.notEqual(toClientElementId("13:16"), toClientElementId("13-16"));
});

test("toIndexDocument: pure projection omits PII (creator/photo), operational state, and does not infer embeddings", () => {
  const el = makeElement({
    name: "Primary Logo",
    nodeType: "COMPONENT",
    width: 200,
    height: 100,
    pageName: "Branding",
    fileKey: "FileXYZ",
    fileName: "Example Studio.",
    creator: { id: "u1", name: "Weaver", photoUrl: "https://example.com/weaver.png" },
    classification: { elementType: "logo", classification: { reason: "logo name" } },
    component: {
      key: "k1",
      setId: "set1",
      setName: "Logo Set",
      variantProperties: { Theme: "Dark" },
      description: null,
    },
  });

  const doc = toIndexDocument(el, { fileName: "Example Studio." });
  assert.equal(doc.id, "13:16");
  assert.equal(doc.name, "Primary Logo");
  assert.equal(doc.elementType, "logo");
  assert.equal(doc.componentSetName, "Logo Set");
  assert.equal(doc.fileName, "Example Studio.");
  assert.equal(doc.fileKey, "FileXYZ");
  assert.equal(doc.textTruncated, false);
  assert.ok(Array.isArray(doc.fonts));
  assert.ok(Array.isArray(doc.palette));

  for (const omitted of [
    "creator",
    "photoUrl",
    "exportedAt",
    "archiveStatus",
    "renders",
    "assetFiles",
    "tokens",
    "decision",
    "boundingBox",
    "embedding",
  ]) {
    assert.equal((doc as any)[omitted], undefined, `${omitted} must be omitted from index document`);
  }
});

test("toIndexDocument: 45 source records projected cleanly without PII or operational payloads", () => {
  const elements = Array.from({ length: 45 }, (_, i) =>
    makeElement({
      id: `elem:${i + 1}`,
      name: `Element ${i + 1}`,
      nodeType: i % 2 === 0 ? "COMPONENT" : "FRAME",
      width: 100 + i,
      height: 80 + i,
      pageName: "Canvas",
      fileKey: "File123",
      fileName: "Test Document",
      creator: { id: `u_${i}`, name: `User ${i}`, photoUrl: `https://example.com/user_${i}.jpg` },
      contentHash: `sha256:${i.toString(16).padStart(64, "0")}`,
    }),
  );

  const docs = elements.map((e) => toIndexDocument(e, { fileName: "Test Document" }));
  assert.equal(docs.length, 45);

  const seenIds = new Set<string>();
  for (let i = 0; i < 45; i++) {
    const doc = docs[i];
    const original = elements[i];
    assert.equal(doc.id, original.id);
    assert.equal(doc.name, original.name);
    assert.equal(doc.clientElementId, original.clientElementId);
    assert.equal(doc.fileName, "Test Document");
    assert.ok(!seenIds.has(doc.id));
    seenIds.add(doc.id);

    for (const omitted of ["creator", "exportedAt", "archiveStatus", "renders", "assetFiles", "tokens"]) {
      assert.equal((doc as any)[omitted], undefined);
    }
  }
});

test("buildElementV3: bounded-data caveat recorded when stats flags are uncertain", () => {
  const el = makeElement({
    id: "comp-icon",
    name: "Search Icon",
    nodeType: "COMPONENT",
    width: 24,
    height: 24,
    flagsUncertain: true,
    classification: { elementType: "icon", classification: { reason: "icon" } },
  });

  assert.equal(el.flags.uncertain, true);
  assert.ok(el.warnings.some((w) => w.code === "bounded_stats_uncertain"));
});

test("validateElementV3: accepts optional png2x and opaque string IDs", () => {
  const elWithout2x = makeElement({
    id: "opaque-node-id-42",
    name: "Custom Node",
    width: 50,
    height: 50,
    fileKey: null,
    renders: { png1x: { width: 50, height: 50, scale: 1 } },
    assetFiles: { png1x: { filename: "node_1x.png", mime: "image/png", status: "ok" } },
  });

  const val = validateElementV3(elWithout2x);
  assert.equal(val.valid, true, `Validation failed: ${val.errors.join(", ")}`);
});

test("plugin/schema/element-v3.schema.json: validates machine-readable JSON Schema matches Schema 3 rules", () => {
  const schemaPath = fileURLToPath(new URL("../schema/element-v3.schema.json", import.meta.url));
  assert.ok(fs.existsSync(schemaPath), "plugin/schema/element-v3.schema.json must exist");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf-8"));

  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.properties.schemaVersion.const, 3);

  const elementDef = schema.$defs.element;
  assert.ok(elementDef);
  assert.deepEqual(elementDef.properties.renders.required, ["png1x"]);
  assert.deepEqual(elementDef.properties.assetFiles.required, ["png1x"]);
  assert.deepEqual(schema.$defs.assetFileInfo.properties.status.enum, ["ok", "skipped", "failed"]);
  assert.equal(elementDef.properties.id.type, "string");
  assert.equal(elementDef.properties.id.pattern, undefined);
  assert.equal(elementDef.properties.flags.properties.uncertain.type, "boolean");
  assert.deepEqual(schema.properties.exportReport.required, [
    "requestedIds",
    "failed",
    "skippedIds",
    "complete",
  ]);
  assert.ok(!schema.required.includes("exportReport"));
});

test("buildEnvelope: supports optional exportReport accounting for all requested sources", () => {
  const el = makeElement({
    id: "node:1",
    name: "Successful Node",
    source: { discoveredBy: "user_selection", scanRootId: "node:1", granularity: "balanced" },
  });
  const exportReport = {
    requestedIds: ["node:1", "node:2", "node:3"],
    failed: [{ id: "node:2", error: "Element node not found on canvas" }],
    skippedIds: ["node:3"],
    complete: false,
  };

  const envelope = makeEnvelope({
    fileKey: "Key123",
    fileName: "Doc",
    scope: { kind: "selection", pageIds: ["0:1"], pageNames: ["Canvas"] },
    elements: [el],
    exportReport,
  });

  assert.ok(envelope.exportReport);
  assert.deepEqual(envelope.exportReport.requestedIds, ["node:1", "node:2", "node:3"]);
  assert.equal(envelope.exportReport.complete, false);
  assert.equal(envelope.exportReport.failed.length, 1);
  assert.equal(envelope.exportReport.failed[0].id, "node:2");
  assert.deepEqual(envelope.exportReport.skippedIds, ["node:3"]);
});
