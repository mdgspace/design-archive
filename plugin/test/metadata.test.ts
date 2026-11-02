import fs from "node:fs";
import path from "node:path";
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

function makeSampleStats(overrides: Partial<SubtreeStats> = {}): SubtreeStats {
  return {
    nodeCount: 17,
    textNodes: 1,
    vectorNodes: 8,
    rasterNodes: 0,
    effectNodes: 0,
    maxDepth: 3,
    fonts: new Map([["Irish Grover", {
      family: "Irish Grover",
      styles: new Set(["Regular"]),
      weights: new Set([400]),
      sizes: new Set([48]),
      uses: 3,
    }]]),
    colors: new Map([["#360A5C", 12], ["#F98510", 5]]),
    text: ["The Scare Co."],
    hasMissingFont: false,
    hasEffects: false,
    hasBlur: false,
    isMasked: false,
    isTransparent: true,
    ...overrides,
  };
}

type ElementFixture = Pick<BuildElementInput,
  "id" | "name" | "width" | "height" | "classification" | "assetFiles" | "contentHash"
> & Partial<BuildElementInput>;

function makeElement(input: ElementFixture) {
  const { id, width, height } = input;
  return buildElementV3({
    nodeType: "FRAME",
    boundingBox: { x: 0, y: 0, width, height },
    pageName: "Elements",
    fileKey: "AbC123xyz",
    fileName: "the scare co.",
    creator: null,
    source: { discoveredBy: "heuristic", scanRootId: id, granularity: "balanced" },
    decision: { boundary: "complete_asset", signals: [], reviewRequired: false },
    stats: makeSampleStats(),
    renders: { png1x: { width, height, scale: 1 } },
    ...input,
  });
}

function pngAsset(filename: string, bytes: number, sha256: string): BuildElementInput["assetFiles"]["png1x"] {
  return { filename, mime: "image/png", bytes, sha256 };
}

function makeEnvelope(input: Pick<BuildEnvelopeInput, "elements"> & Partial<BuildEnvelopeInput>) {
  return buildEnvelope({
    fileKey: "AbC123xyz",
    fileName: "the scare co.",
    exportedBy: null,
    scope: { kind: "page", pageIds: ["0:1"], pageNames: ["Elements"] },
    granularity: "balanced",
    ...input,
  });
}

test("buildDeepLink: returns null when fileKey is null", () => {
  assert.equal(buildDeepLink(null, "the scare co.", "13:16"), null);
});

test("buildDeepLink: constructs canonical URL with design prefix and dashed node-id", () => {
  const link = buildDeepLink("AbC123xyz", "the scare co.", "13:16");
  assert.equal(
    link,
    "https://www.figma.com/design/AbC123xyz/the-scare-co.?node-id=13-16",
  );
});

test("parseFileKey: extracts fileKey from design and legacy file URLs", () => {
  assert.equal(
    parseFileKey("https://www.figma.com/design/iKKyNCWhJiMJxkM5tEGffk/the-scare-co?node-id=13-16"),
    "iKKyNCWhJiMJxkM5tEGffk",
  );
  assert.equal(
    parseFileKey("https://www.figma.com/file/AbC123xyz/my-file"),
    "AbC123xyz",
  );
  assert.equal(parseFileKey("https://example.com/not-a-figma-url"), null);
});

test("buildElementV3: creates canonical element satisfying schema v3", () => {
  const element = makeElement({
    id: "13:16",
    name: "logo/primary",
    nodeType: "COMPONENT",
    width: 473,
    height: 559,
    boundingBox: { x: 100, y: 200, width: 473, height: 559 },
    creator: { id: "123456", name: "Weaver", photoUrl: null },
    source: {
      discoveredBy: "component_library",
      scanRootId: "0:1",
      granularity: "balanced",
    },
    decision: {
      boundary: "complete_asset",
      signals: ["component", "name_match:logo"],
      reviewRequired: false,
    },
    classification: {
      elementType: "logo",
      classification: { reason: "component + logo name", confidence: 0.95 },
    },
    renders: {
      png1x: { width: 473, height: 559, scale: 1 },
      png2x: { width: 946, height: 1118, scale: 2 },
      svg: { width: 473, height: 559, scale: 1 },
    },
    assetFiles: {
      png1x: pngAsset("logo-primary_13-16_1x.png", 18342, "9f2c1d0000000000000000000000000000000000000000000000000000000000"),
      png2x: pngAsset("logo-primary_13-16_2x.png", 51210, "7ab0000000000000000000000000000000000000000000000000000000000000"),
      svg: {
        filename: "logo-primary_13-16.svg",
        mime: "image/svg+xml",
        bytes: 4210,
        sha256: "c4d5000000000000000000000000000000000000000000000000000000000000",
        status: "ok",
        reason: null,
      },
    },
    contentHash: "sha256:9f2c1d0000000000000000000000000000000000000000000000000000000000",
  });

  assert.equal(element.id, "13:16");
  assert.equal(element.clientElementId, toClientElementId("13:16"));
  assert.equal(element.name, "logo/primary");
  assert.equal(element.elementType, "logo");
  assert.equal(element.contentHashScope, "png_1x");
  assert.equal(element.dimensions.width, 473);
  assert.equal(element.dimensions.height, 559);
  assert.equal(element.dimensions.aspectRatio, 0.846);

  // Validate against JSON schema rules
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
    source: {
      discoveredBy: "frame_fallback",
      scanRootId: "20:1",
      granularity: "balanced",
    },
    decision: {
      boundary: "review",
      signals: ["oversize"],
      reviewRequired: true,
    },
    classification: {
      elementType: "frame",
      classification: { reason: "artboard/frame fallback", confidence: 0.6 },
    },
    renders: {
      png1x: { width: 4096, height: 546, scale: 0.683 },
      png2x: { width: 4096, height: 546, scale: 0.683 },
    },
    assetFiles: {
      png1x: pngAsset("huge-panoramic-board_20-1_1x.png", 100000, "0000000000000000000000000000000000000000000000000000000000000001"),
      png2x: pngAsset("huge-panoramic-board_20-1_2x.png", 100000, "0000000000000000000000000000000000000000000000000000000000000002"),
    },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
  });

  assert.equal(element.flags.oversize, true);
  assert.ok(element.warnings.some((w) => w.code === "oversize_element"));
});

test("buildEnvelope: packages elements into batch envelope", () => {
  const el = makeElement({
    id: "1:2",
    name: "Frame 1",
    width: 334,
    height: 441,
    source: {
      discoveredBy: "heuristic",
      scanRootId: "1:2",
      granularity: "balanced",
    },
    decision: {
      boundary: "complete_asset",
      signals: ["atom"],
      reviewRequired: false,
    },
    classification: {
      elementType: "component",
      classification: { reason: "text + shapes, UI-sized", confidence: 0.7 },
    },
    renders: {
      png1x: { width: 334, height: 441, scale: 1 },
      png2x: { width: 668, height: 882, scale: 2 },
    },
    assetFiles: {
      png1x: pngAsset("frame-1_1-2_1x.png", 1000, "0000000000000000000000000000000000000000000000000000000000000003"),
      png2x: pngAsset("frame-1_1-2_2x.png", 2000, "0000000000000000000000000000000000000000000000000000000000000004"),
    },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000003",
  });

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
    id: "13:16",
    name: "logo",
    nodeType: "COMPONENT",
    width: 473,
    height: 559,
    fileKey: "iKKyNCWhJiMJxkM5tEGffk",
    source: {
      discoveredBy: "component_library",
      scanRootId: "13:16",
      granularity: "balanced",
    },
    decision: {
      boundary: "complete_asset",
      signals: ["component"],
      reviewRequired: false,
    },
    classification: {
      elementType: "logo",
      classification: { reason: "component + logo name" },
    },
    renders: {
      png1x: { width: 473, height: 559, scale: 1 },
      png2x: { width: 946, height: 1118, scale: 2 },
    },
    assetFiles: {
      png1x: pngAsset("logo_13-16_1x.png", 1000, "0000000000000000000000000000000000000000000000000000000000000005"),
      png2x: pngAsset("logo_13-16_2x.png", 2000, "0000000000000000000000000000000000000000000000000000000000000006"),
    },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000005",
  });

  const legacy = toLegacyV1(el);
  assert.equal(legacy.id, "13:16");
  assert.equal(legacy.name, "logo");
  assert.deepEqual(legacy.dimensions, {
    width: 473,
    height: 559,
    aspectRatio: 0.846,
  });
  assert.deepEqual(legacy.tokens.palette, ["#360A5C", "#F98510"]);
  assert.ok(legacy.deepLink?.includes("13-16"));
});

test("toSnakeCase: serializes Envelope to the_scare_co_search_ready.json format", () => {
  const el = makeElement({
    id: "13:16",
    name: "logo",
    nodeType: "COMPONENT",
    width: 473,
    height: 559,
    fileKey: "local",
    source: {
      discoveredBy: "component_library",
      scanRootId: "13:16",
      granularity: "balanced",
    },
    decision: {
      boundary: "complete_asset",
      signals: ["component"],
      reviewRequired: false,
    },
    classification: {
      elementType: "logo",
      classification: { reason: "component + logo name" },
    },
    renders: {
      png1x: { width: 473, height: 559, scale: 1 },
      png2x: { width: 946, height: 1118, scale: 2 },
    },
    assetFiles: {
      png1x: pngAsset("logo_13-16_1x.png", 1000, "0000000000000000000000000000000000000000000000000000000000000007"),
      png2x: pngAsset("logo_13-16_2x.png", 2000, "0000000000000000000000000000000000000000000000000000000000000008"),
    },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000007",
  });

  const envelope = makeEnvelope({
    fileKey: "local",
    elements: [el],
  });

  const snake = toSnakeCase(envelope);
  assert.equal(snake.file_name, "the scare co.");
  assert.equal(snake.artboard_count, 1);
  assert.equal(snake.artboards[0].id, "13:16");
  assert.equal(snake.artboards[0].name, "logo");
  assert.deepEqual(snake.artboards[0].palette, ["#360A5C", "#F98510"]);
  assert.ok(Array.isArray(snake.artboards[0].typography.fonts));
  assert.equal(typeof snake.artboards[0].typography.text, "string");
});

test("validateElementV3: detects invalid IDs, contentHash, and palette formatting", () => {
  const badElement = {
    id: "", // empty opaque ID is invalid
    clientElementId: "bad:id with colons and spaces", // colons and spaces are invalid
    name: "Test",
    elementType: "icon",
    classification: { reason: "test" },
    categoryTags: ["INVALID_TAG!"], // uppercase, exclamation mark
    dimensions: { width: 10, height: 10, aspectRatio: 1 },
    renders: {
      png1x: { width: 10, height: 10, scale: 1 },
      png2x: { width: 20, height: 20, scale: 2 },
    },
    fonts: [],
    palette: ["not-a-hex-color"],
    textContent: "",
    textTruncated: false,
    tokens: { fonts: [], fontWeights: [], palette: [], aggregatedText: "" },
    nodeType: "FRAME",
    nodePath: ["Page"],
    nodePathIds: ["1:1"],
    deepLink: null,
    pageName: "Page",
    fileKey: null,
    creator: null,
    exportedAt: "2026-10-22T00:00:00Z",
    contentHash: "bad-hash",
    contentHashScope: "png_1x",
    assetFiles: {
      png1x: { filename: "x.png", mime: "image/png", bytes: 10, sha256: "abc" },
      png2x: { filename: "x_2x.png", mime: "image/png", bytes: 20, sha256: "abc" },
    },
    flags: {},
    source: { discoveredBy: "heuristic", scanRootId: "1:1", granularity: "balanced" },
    archiveStatus: "new",
    warnings: [],
  };

  const validation = validateElementV3(badElement);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes("id")));
  assert.ok(validation.errors.some((e) => e.includes("clientElementId")));
  assert.ok(validation.errors.some((e) => e.includes("contentHash")));
  assert.ok(validation.errors.some((e) => e.includes("categoryTag")));
  assert.ok(validation.errors.some((e) => e.includes("palette")));
});

test("validateElementV3: accepts Figma instance IDs and instance clientElementIds", () => {
  const baseValid = {
    id: "13:16",
    clientElementId: "13-16",
    name: "Valid Node",
    elementType: "component",
    classification: { reason: "test", confidence: 0.9 },
    categoryTags: ["component", "button"],
    dimensions: { width: 100, height: 40, aspectRatio: 2.5 },
    renders: {
      png1x: { width: 100, height: 40, scale: 1 },
      png2x: { width: 200, height: 80, scale: 2 },
    },
    fonts: [],
    palette: ["#FFFFFF"],
    textContent: "Click me",
    textTruncated: false,
    tokens: { fonts: [], fontWeights: [], palette: ["#FFFFFF"], aggregatedText: "Click me" },
    nodeType: "INSTANCE",
    nodePath: ["Page", "Button"],
    nodePathIds: ["0:1", "13:16"],
    deepLink: "https://www.figma.com/design/AbC123xyz/test?node-id=13-16",
    pageName: "Page",
    fileKey: "AbC123xyz",
    creator: null,
    exportedAt: "2026-10-22T00:00:00Z",
    contentHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    contentHashScope: "png_1x",
    assetFiles: {
      png1x: { filename: "btn_13-16_1x.png", mime: "image/png", bytes: 100, sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
      png2x: { filename: "btn_13-16_2x.png", mime: "image/png", bytes: 200, sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
    },
    flags: { hasRaster: false, hasEffects: false, hasMissingFont: false, isMasked: false, isTopLevel: false, isTransparent: false, oversize: false },
    source: { discoveredBy: "heuristic", scanRootId: "0:1", granularity: "balanced" },
    decision: { boundary: "complete_asset", signals: ["instance"], reviewRequired: false },
    boundingBox: { x: 0, y: 0, width: 100, height: 40 },
    archiveStatus: "new",
    warnings: [],
  };

  const instanceIds = [
    { id: "I13:16", clientId: toClientElementId("I13:16") },
    { id: "I13:16;14:20", clientId: toClientElementId("I13:16;14:20") },
    { id: "13:16", clientId: toClientElementId("13:16") },
    { id: "13:16;14:20", clientId: toClientElementId("13:16;14:20") },
    { id: "I13:16;I14:20;15:25", clientId: toClientElementId("I13:16;I14:20;15:25") },
  ];

  for (const { id, clientId } of instanceIds) {
    const el = { ...baseValid, id, clientElementId: clientId };
    const val = validateElementV3(el);
    assert.equal(val.valid, true, `Expected ${id} with ${clientId} to be valid, got errors: ${val.errors.join(", ")}`);
  }
});

test("buildElementV3: correctly handles instance node IDs and replaces all colons", () => {
  const stats = {
    nodeCount: 1,
    textNodes: 0,
    vectorNodes: 1,
    rasterNodes: 0,
    effectNodes: 0,
    maxDepth: 1,
    fonts: new Map(),
    colors: new Map([["#112233", 1]]),
    text: [],
    hasMissingFont: false,
    hasEffects: false,
    hasBlur: false,
    isMasked: false,
    isTransparent: false,
  };

  const element = makeElement({
    id: "I13:16;14:20;15:25",
    name: "nested-instance-icon",
    nodeType: "INSTANCE",
    width: 24,
    height: 24,
    pageName: "Icons",
    fileName: "Design System",
    source: { discoveredBy: "heuristic", scanRootId: "0:1", granularity: "balanced" },
    decision: { boundary: "complete_asset", signals: ["instance"], reviewRequired: false },
    stats,
    classification: {
      elementType: "icon",
      classification: { reason: "icon instance", confidence: 0.9 },
    },
    renders: {
      png1x: { width: 24, height: 24, scale: 1 },
      png2x: { width: 256, height: 256, scale: 10.667 },
    },
    assetFiles: {
      png1x: { filename: "nested-instance-icon_1x.png", mime: "image/png", bytes: 100, sha256: "abc" },
      png2x: { filename: "nested-instance-icon_2x.png", mime: "image/png", bytes: 200, sha256: "abc" },
    },
    contentHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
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
    id: "13:16",
    name: "logo",
    nodeType: "COMPONENT",
    width: 100,
    height: 100,
    fileKey: null,
    fileName: "Design File",
    classification: { elementType: "icon", classification: { reason: "icon" } },
    assetFiles: { png1x: { filename: "logo_13-16_1x.png", mime: "image/png" } },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
  });

  const envelope = makeEnvelope({
    fileKey: null,
    fileName: "Design File",
    elements: [el],
  });

  const legacy = toLegacyV1Envelope(envelope);
  assert.equal(legacy.fileKey, null, "Must retain accurate null fileKey without inventing local-scratchpad");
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
    assert.ok(
      !encodedSet.has(encoded),
      `Collision detected in toClientElementId for id "${id}": ${encoded}`,
    );
    encodedSet.add(encoded);

    // Reversibility check: decodeClientElementId must recover original id exactly
    const decoded = decodeClientElementId(encoded);
    assert.equal(
      decoded,
      id,
      `decodeClientElementId must perfectly reverse toClientElementId for "${id}" (encoded: ${encoded})`,
    );

    // Format check: only alphanumeric and underscores
    assert.match(
      encoded,
      /^[a-zA-Z0-9_]+$/,
      `clientElementId must be alphanumeric and underscore only: ${encoded}`,
    );
  }

  // Specifically verify the reviewer-reported cases
  assert.notEqual(toClientElementId("item 1"), toClientElementId("item_20_1"));
  assert.notEqual(toClientElementId(":--"), toClientElementId("-:-"));
  assert.notEqual(toClientElementId("13:16"), toClientElementId("13-16"));
});

test("toIndexDocument: pure projection omits PII (creator/photo), operational state, and does not infer embeddings", () => {
  const el = makeElement({
    id: "13:16",
    name: "Primary Logo",
    nodeType: "COMPONENT",
    width: 200,
    height: 100,
    boundingBox: { x: 10, y: 20, width: 200, height: 100 },
    pageName: "Branding",
    fileKey: "FileXYZ",
    fileName: "The Scare Co.",
    creator: { id: "u1", name: "Weaver", photoUrl: "https://example.com/weaver.png" },
    decision: { boundary: "complete_asset", signals: ["logo"], reviewRequired: false },
    classification: { elementType: "logo", classification: { reason: "logo name" } },
    assetFiles: { png1x: { filename: "logo_1x.png", mime: "image/png", bytes: 1234, sha256: "abc" } },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
    component: {
      key: "k1",
      setId: "set1",
      setName: "Logo Set",
      variantProperties: { Theme: "Dark" },
      description: null,
    },
  });

  const doc = toIndexDocument(el, { fileName: "The Scare Co." });
  assert.equal(doc.id, "13:16");
  assert.equal(doc.name, "Primary Logo");
  assert.equal(doc.elementType, "logo");
  assert.equal(doc.componentSetName, "Logo Set");
  assert.equal(doc.fileName, "The Scare Co.");
  assert.equal(doc.fileKey, "FileXYZ");
  assert.equal(doc.textTruncated, false);
  assert.ok(Array.isArray(doc.fonts));
  assert.ok(Array.isArray(doc.palette));

  // Assert PII is absent
  assert.equal((doc as any).creator, undefined, "creator must be omitted from index document");
  assert.equal((doc as any).photoUrl, undefined, "photoUrl must be omitted from index document");

  // Assert operational runtime state is absent
  assert.equal((doc as any).exportedAt, undefined, "exportedAt must be omitted from index document");
  assert.equal((doc as any).archiveStatus, undefined, "archiveStatus must be omitted from index document");

  // Assert operational payloads are absent
  assert.equal((doc as any).renders, undefined, "renders must be omitted");
  assert.equal((doc as any).assetFiles, undefined, "assetFiles must be omitted");
  assert.equal((doc as any).tokens, undefined, "tokens v1 must be omitted");
  assert.equal((doc as any).decision, undefined, "decision internals must be omitted");
  assert.equal((doc as any).boundingBox, undefined, "boundingBox must be omitted");
  assert.equal((doc as any).embedding, undefined, "embedding must not be inferred");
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
      classification: { elementType: "component", classification: { reason: "component" } },
      assetFiles: { png1x: { filename: `elem_${i + 1}_1x.png`, mime: "image/png" } },
      contentHash: `sha256:${i.toString(16).padStart(64, "0")}`,
    }),
  );

  assert.equal(elements.length, 45);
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

    // Strict privacy and operational assertions
    assert.equal((doc as any).creator, undefined);
    assert.equal((doc as any).exportedAt, undefined);
    assert.equal((doc as any).archiveStatus, undefined);
    assert.equal((doc as any).renders, undefined);
    assert.equal((doc as any).assetFiles, undefined);
    assert.equal((doc as any).tokens, undefined);
  }
});

test("buildElementV3: bounded-data caveat recorded when stats flags are uncertain", () => {
  const el = makeElement({
    id: "comp-icon",
    name: "Search Icon",
    nodeType: "COMPONENT",
    width: 24,
    height: 24,
    fileKey: "FileXYZ",
    fileName: "Icons",
    flagsUncertain: true,
    classification: { elementType: "icon", classification: { reason: "icon" } },
    assetFiles: { png1x: { filename: "icon_1x.png", mime: "image/png" } },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
  });

  assert.equal(el.flags.uncertain, true);
  assert.ok(el.warnings.some((w) => w.code === "bounded_stats_uncertain"));
});

test("validateElementV3: accepts optional png2x and opaque string IDs", () => {
  const elWithout2x = {
    id: "opaque-node-id-42",
    clientElementId: toClientElementId("opaque-node-id-42"),
    name: "Custom Node",
    elementType: "component",
    classification: { reason: "test" },
    categoryTags: ["custom"],
    dimensions: { width: 50, height: 50, aspectRatio: 1 },
    renders: {
      png1x: { width: 50, height: 50, scale: 1 },
      // png2x omitted
    },
    fonts: [],
    palette: ["#112233"],
    textContent: "Text",
    textTruncated: false,
    tokens: { fonts: [], fontWeights: [], palette: ["#112233"], aggregatedText: "Text" },
    nodeType: "FRAME",
    nodePath: ["Page"],
    nodePathIds: ["opaque-node-id-42"],
    deepLink: null,
    pageName: "Page",
    fileKey: null,
    creator: null,
    exportedAt: "2026-10-30T00:00:00Z",
    contentHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    contentHashScope: "png_1x",
    assetFiles: {
      png1x: { filename: "node_1x.png", mime: "image/png", status: "ok" },
      // png2x omitted
    },
    flags: { hasRaster: false, hasEffects: false, hasMissingFont: false, isMasked: false, isTopLevel: false, isTransparent: false, oversize: false },
    source: { discoveredBy: "heuristic", scanRootId: "opaque-node-id-42", granularity: "balanced" },
    decision: { boundary: "complete_asset", signals: [], reviewRequired: false },
    boundingBox: { x: 0, y: 0, width: 50, height: 50 },
    archiveStatus: "new",
    warnings: [],
  };

  const val = validateElementV3(elWithout2x);
  assert.equal(val.valid, true, `Validation failed: ${val.errors.join(", ")}`);
});

test("plugin/schema/element-v3.schema.json: validates machine-readable JSON Schema matches Schema 3 rules", () => {
  const schemaPath = path.resolve(__dirname, "../schema/element-v3.schema.json");
  assert.ok(fs.existsSync(schemaPath), "plugin/schema/element-v3.schema.json must exist");
  const schemaContent = fs.readFileSync(schemaPath, "utf-8");
  const schema = JSON.parse(schemaContent);

  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.properties.schemaVersion.const, 3);

  // Validate element def in schema
  const elementDef = schema.$defs.element;
  assert.ok(elementDef, "Must define element definition");

  // png2x is NOT required in renders or assetFiles
  assert.deepEqual(elementDef.properties.renders.required, ["png1x"]);
  assert.deepEqual(elementDef.properties.assetFiles.required, ["png1x"]);

  // asset statuses strictly ok/skipped/failed
  const assetFileInfo = schema.$defs.assetFileInfo;
  assert.deepEqual(assetFileInfo.properties.status.enum, ["ok", "skipped", "failed"]);

  // IDs are opaque strings without numeric regex
  assert.equal(elementDef.properties.id.type, "string");
  assert.equal(elementDef.properties.id.pattern, undefined);

  // flags support uncertain boolean
  assert.equal(elementDef.properties.flags.properties.uncertain.type, "boolean");

  // exportReport definition in Envelope properties
  assert.ok(schema.properties.exportReport, "Envelope must define optional exportReport property");
  assert.deepEqual(schema.properties.exportReport.required, [
    "requestedIds",
    "failed",
    "skippedIds",
    "complete",
  ]);
  // exportReport is optional on Envelope (not in top-level required array)
  assert.ok(!schema.required.includes("exportReport"));
});

test("buildEnvelope: supports optional exportReport accounting for all requested sources", () => {
  const el = makeElement({
    id: "node:1",
    name: "Successful Node",
    width: 100,
    height: 100,
    pageName: "Canvas",
    fileKey: "Key123",
    fileName: "Doc",
    source: { discoveredBy: "user_selection", scanRootId: "node:1", granularity: "balanced" },
    classification: { elementType: "component", classification: { reason: "test" } },
    assetFiles: { png1x: { filename: "node_1_1x.png", mime: "image/png" } },
    contentHash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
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

  assert.ok(envelope.exportReport, "Must preserve exportReport on envelope");
  assert.deepEqual(envelope.exportReport.requestedIds, ["node:1", "node:2", "node:3"]);
  assert.equal(envelope.exportReport.complete, false);
  assert.equal(envelope.exportReport.failed.length, 1);
  assert.equal(envelope.exportReport.failed[0].id, "node:2");
  assert.deepEqual(envelope.exportReport.skippedIds, ["node:3"]);
});
