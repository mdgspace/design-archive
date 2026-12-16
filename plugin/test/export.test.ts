import { test } from "node:test";
import assert from "node:assert/strict";
import {
  executeSvgLadder,
  exportElement,
  getAssetFilenames,
  hasRasterHeavyBase64,
  MAX_PIXELS,
  MAX_SIDE,
  parsePngDimensions,
  planPng,
  slug,
  type ExportableNode,
} from "../src/export";
import type { SubtreeStats } from "../src/stats";

const encoder = new TextEncoder();
const encode = (text: string): Uint8Array => encoder.encode(text);

// Header-only fixture for parsePngDimensions' IHDR inspection seam; not a full PNG decoder fixture.
function pngHeader(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    (width >>> 24) & 255, (width >>> 16) & 255, (width >>> 8) & 255, width & 255,
    (height >>> 24) & 255, (height >>> 16) & 255, (height >>> 8) & 255, height & 255,
  ]);
}

function makeStats(overrides: Partial<SubtreeStats> = {}): SubtreeStats {
  return {
    nodeCount: 10,
    textNodes: 0,
    vectorNodes: 5,
    rasterNodes: 0,
    effectNodes: 0,
    maxDepth: 2,
    fonts: new Map(),
    colors: new Map(),
    text: [],
    hasMissingFont: false,
    hasEffects: false,
    hasBlur: false,
    isMasked: false,
    isTransparent: true,
    ...overrides,
  };
}

function makeExportNode(overrides: Partial<ExportableNode> = {}): ExportableNode {
  return {
    id: "1:1",
    name: "Icon",
    width: 32,
    height: 32,
    exportAsync: async () => new Uint8Array(),
    ...overrides,
  };
}

const scaleCases = [
  {
    name: "standard 1x",
    width: 500,
    height: 400,
    factor: 1,
    expected: { width: 500, height: 400, scale: 1, constraint: { type: "SCALE", value: 1 } },
  },
  {
    name: "square icon with a 256px minimum",
    width: 24,
    height: 24,
    factor: 2,
    expected: { width: 256, height: 256, scale: 10.667, constraint: { type: "WIDTH", value: 256 } },
  },
  {
    name: "wide icon with a 256px minimum",
    width: 48,
    height: 24,
    factor: 2,
    expected: { width: 256, height: 128, scale: 5.333, constraint: { type: "WIDTH", value: 256 } },
  },
  {
    name: "standard 2x",
    width: 200,
    height: 200,
    factor: 2,
    expected: { width: 400, height: 400, scale: 2, constraint: { type: "SCALE", value: 2 } },
  },
] as const;

for (const { name, width, height, factor, expected } of scaleCases) {
  test(`planPng: ${name}`, () => {
    const plan = planPng({ width, height }, factor);
    assert.deepEqual(plan, expected);
  });
}

test("planPng: 2x large element clamps to MAX_SIDE (4096)", () => {
  const plan = planPng({ width: 3000, height: 1000 }, 2);
  assert.ok(plan.width <= MAX_SIDE);
  assert.ok(plan.height <= MAX_SIDE);
  assert.equal(plan.scale, +(MAX_SIDE / 3000).toFixed(3));
});

test("planPng: clamps to MAX_PIXELS (16M)", () => {
  const plan = planPng({ width: 4000, height: 4000 }, 2);
  assert.ok(plan.width * plan.height <= MAX_PIXELS + 5000);
});

test("planPng: rejects non-positive or zero dimensions with an error", () => {
  for (const [width, height] of [[0, 100], [100, 0], [-10, 50], [NaN, 50]]) {
    assert.throws(() => planPng({ width, height }, 1), /Invalid node dimensions/);
  }
});

test("planPng: fractional geometry calculates scale and integer dimensions preserving aspect ratio", () => {
  assert.deepEqual(planPng({ width: 48.4, height: 24.2 }, 2), {
    width: 256,
    height: 128,
    scale: 5.289,
    constraint: { type: "WIDTH", value: 256 },
  });
  assert.deepEqual(planPng({ width: 35.4, height: 124.8 }, 1), {
    width: 35,
    height: 125,
    scale: 1,
    constraint: { type: "SCALE", value: 1 },
  });
});

test("slug: sanitizes layer names to kebab-case and trims", () => {
  assert.equal(slug("Logo / Primary Brand_Dark!"), "logo-primary-brand-dark");
  assert.equal(slug("___---special---___"), "special");
  assert.equal(slug(""), "element");
  assert.ok(slug("a".repeat(100)).length <= 48);
});

test("getAssetFilenames: generates stable collision-safe filenames with encoded node id", () => {
  assert.deepEqual(getAssetFilenames("logo/primary", "13:16"), {
    png1x: "logo-primary_13_3a_16_1x.png",
    png2x: "logo-primary_13_3a_16_2x.png",
    svg: "logo-primary_13_3a_16.svg",
  });
});

test("getAssetFilenames: eliminates all colons and semicolons for instance node IDs", () => {
  const filenames = getAssetFilenames("icon/chevron", "I13:16;14:20;15:25");
  assert.deepEqual(filenames, {
    png1x: "icon-chevron_I13_3a_16_3b_14_3a_20_3b_15_3a_25_1x.png",
    png2x: "icon-chevron_I13_3a_16_3b_14_3a_20_3b_15_3a_25_2x.png",
    svg: "icon-chevron_I13_3a_16_3b_14_3a_20_3b_15_3a_25.svg",
  });
  for (const name of Object.values(filenames)) {
    assert.ok(!name.includes(":") && !name.includes(";"));
  }
});

test("getAssetFilenames: collision-free matrix across adversarial opaque IDs", () => {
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
    "a;b;c",
    "a:b:c",
    "a-b-c",
    "a_b_c",
  ];

  const generatedPng1x = new Set<string>();
  for (const id of adversarialIds) {
    const { png1x } = getAssetFilenames("asset", id);
    assert.ok(!generatedPng1x.has(png1x), `Collision for id "${id}": ${png1x}`);
    generatedPng1x.add(png1x);
    assert.match(png1x, /^[a-zA-Z0-9_-]+\.png$/);
  }
});

test("hasRasterHeavyBase64: returns false on vector SVG and true when exceeding threshold", () => {
  const cleanSvg = encode('<svg><path d="M0 0h10v10H0z"/></svg>');
  assert.equal(hasRasterHeavyBase64(cleanSvg, 300_000), false);

  const smallRasterSvg = encode(
    '<svg><image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="/></svg>',
  );
  assert.equal(hasRasterHeavyBase64(smallRasterSvg, 300_000), false);

  const largeRasterSvg = encode(
    `<svg><image href="data:image/png;base64,${"A".repeat(350_000)}"/></svg>`,
  );
  assert.equal(hasRasterHeavyBase64(largeRasterSvg, 300_000), true);
});

test("executeSvgLadder: skips social posts as not_applicable", async () => {
  const res = await executeSvgLadder(makeExportNode(), "social-post", makeStats());
  assert.equal(res.status, "skipped");
  assert.equal(res.reason, "not_applicable");
});

test("executeSvgLadder: skips blur as complex_effects", async () => {
  const res = await executeSvgLadder(makeExportNode(), "illustration", makeStats({ hasBlur: true }));
  assert.equal(res.status, "skipped");
  assert.equal(res.reason, "complex_effects");
});

test("executeSvgLadder: Step 3 happy path returns ok with bytes", async () => {
  const validSvg = encode("<svg><circle r='10'/></svg>");
  const res = await executeSvgLadder(
    makeExportNode({ exportAsync: async () => validSvg }),
    "icon",
    makeStats(),
  );
  assert.equal(res.status, "ok");
  assert.equal(res.reason, null);
  assert.deepEqual(res.bytes, validSvg);
});

test("executeSvgLadder: Step 4 retries once when font outline fails", async () => {
  const validSvgWithoutOutlines = encode("<svg><text>Hello</text></svg>");
  let callCount = 0;

  const node = makeExportNode({
    exportAsync: async (settings: any) => {
      callCount++;
      if (settings.svgOutlineText === true) {
        throw new Error("Missing font 'Spooky Font': could not outline text");
      }
      return validSvgWithoutOutlines;
    },
  });

  const res = await executeSvgLadder(node, "logo", makeStats());
  assert.equal(callCount, 2);
  assert.equal(res.status, "ok");
  assert.deepEqual(res.bytes, validSvgWithoutOutlines);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].code, "svg_font_outline_fallback");
});

test("executeSvgLadder: Step 5 skips when SVG > 1MB as too_large", async () => {
  const res = await executeSvgLadder(
    makeExportNode({ exportAsync: async () => new Uint8Array(1_100_000) }),
    "illustration",
    makeStats(),
  );
  assert.equal(res.status, "skipped");
  assert.equal(res.reason, "too_large");
});

test("executeSvgLadder: Step 6 skips raster-heavy SVG", async () => {
  const rasterSvg = encode(`<svg><image href="data:image/png;base64,${"A".repeat(320_000)}"/></svg>`);
  const res = await executeSvgLadder(
    makeExportNode({ exportAsync: async () => rasterSvg }),
    "illustration",
    makeStats(),
  );
  assert.equal(res.status, "skipped");
  assert.equal(res.reason, "raster_heavy");
});

test("executeSvgLadder: Step 8 timeout handles stalled export", async () => {
  const res = await executeSvgLadder(
    makeExportNode({ exportAsync: () => new Promise<Uint8Array>((resolve) => setTimeout(resolve, 500)) }),
    "icon",
    makeStats(),
    50,
  );
  assert.equal(res.status, "failed");
  assert.equal(res.reason, "timeout");
});

test("parsePngDimensions: parses width and height from valid PNG IHDR header", () => {
  assert.deepEqual(parsePngDimensions(pngHeader(640, 480)), { width: 640, height: 480 });
});

test("parsePngDimensions: returns null on truncated, invalid, or synthetic non-IHDR buffers", () => {
  assert.equal(parsePngDimensions(new Uint8Array([1, 2, 3])), null);
  assert.equal(parsePngDimensions(encode("fake-png-data")), null);
  assert.equal(parsePngDimensions(new Uint8Array(24)), null);
});

test("exportElement: renders PNG 1x, 2x and SVG with correct hashes and structures", async () => {
  const mockPng1x = pngHeader(473, 559);
  const mockPng2x = pngHeader(946, 1118);
  const mockSvg = encode("<svg><rect width='10' height='10'/></svg>");

  const node = makeExportNode({
    id: "13:16",
    name: "logo/primary",
    width: 473,
    height: 559,
    exportAsync: async (settings: any) => {
      if (settings.format === "PNG") return settings.constraint.value === 1 ? mockPng1x : mockPng2x;
      if (settings.format === "SVG") return mockSvg;
      throw new Error("unexpected format");
    },
  });

  const result = await exportElement(node, { elementType: "logo", stats: makeStats() });

  assert.equal(result.id, "13:16");
  assert.equal(result.png1x.filename, "logo-primary_13_3a_16_1x.png");
  assert.equal(result.png2x?.filename, "logo-primary_13_3a_16_2x.png");
  assert.equal(result.svg?.filename, "logo-primary_13_3a_16.svg");
  assert.equal(result.svg?.status, "ok");
  assert.equal(result.contentHash, `sha256:${result.png1x.sha256}`);
  assert.equal(result.renders.svg?.scale, 1);
  assert.equal(result.assetFiles.png1x.bytes, mockPng1x.byteLength);
  assert.equal(result.assetFiles.svg?.bytes, mockSvg.byteLength);
});

test("exportElement: with includePng2x: false omits png2x from renders, assetFiles, and result", async () => {
  const mockPng1x = pngHeader(32, 32);
  let png2xCalled = false;

  const node = makeExportNode({
    id: "20:10",
    name: "solo-icon",
    exportAsync: async (settings: any) => {
      if (settings.format === "PNG") {
        if (settings.constraint.value === 1) return mockPng1x;
        png2xCalled = true;
        return pngHeader(64, 64);
      }
      return encode("<svg></svg>");
    },
  });

  const result = await exportElement(node, {
    elementType: "icon",
    stats: makeStats(),
    includePng2x: false,
  });

  assert.equal(png2xCalled, false);
  assert.equal(result.png2x, undefined);
  assert.equal(result.renders.png2x, undefined);
  assert.equal(result.assetFiles.png2x, undefined);
  assert.ok(result.png1x);
});

test("exportElement: optional PNG 2x failure preserves PNG 1x and omits 2x metadata", async () => {
  const png1x = pngHeader(32, 32);
  let png2xCalls = 0;
  const node = makeExportNode({
    id: "optional-2x",
    name: "Optional 2x",
    exportAsync: async (settings: any) => {
      if (settings.format === "PNG" && settings.constraint.value === 1) return png1x;
      if (settings.format === "PNG") {
        png2xCalls++;
        throw new Error("PNG 2x render failed");
      }
      return encode("<svg></svg>");
    },
  });

  const result = await exportElement(node, {
    elementType: "icon",
    stats: makeStats(),
    includePng2x: true,
    includeSvg: false,
  });

  assert.deepEqual(result.png1x.bytes, png1x);
  assert.equal(result.png2x, undefined);
  assert.equal(result.renders.png2x, undefined);
  assert.equal(result.assetFiles.png2x, undefined);
  assert.equal(png2xCalls, 1);
  assert.ok(result.warnings.some((w) => w.code === "png2x_failed"));
});

test("exportElement: rejects malformed required PNG 1x bytes", async () => {
  const node = makeExportNode({
    id: "invalid-1x",
    name: "Invalid 1x",
    exportAsync: async () => encode("not a PNG"),
  });
  await assert.rejects(
    exportElement(node, { elementType: "icon", stats: makeStats(), includePng2x: false, includeSvg: false }),
    /Invalid PNG 1x bytes/,
  );
});

test("exportElement: malformed optional PNG 2x warns and preserves valid required 1x", async () => {
  const valid1x = pngHeader(32, 32);
  const node = makeExportNode({
    id: "invalid-2x",
    name: "Invalid 2x",
    exportAsync: async (settings: any) => (settings.constraint.value === 1 ? valid1x : encode("not a PNG")),
  });

  const result = await exportElement(node, { elementType: "icon", stats: makeStats(), includeSvg: false });

  assert.deepEqual(result.png1x.bytes, valid1x);
  assert.equal(result.png2x, undefined);
  assert.equal(result.renders.png2x, undefined);
  assert.equal(result.assetFiles.png2x, undefined);
  assert.ok(
    result.warnings.some((w) => w.code === "png2x_failed" && /Invalid PNG 2x bytes/.test(w.message)),
  );
});

test("exportElement: reads actual PNG IHDR width and height into renders when valid PNG bytes provided", async () => {
  // PNG with actual IHDR dimensions 37x126 (different from node 35x125 due to stroke/effects)
  const node = makeExportNode({
    id: "30:1",
    name: "effect-box",
    width: 35,
    height: 125,
    exportAsync: async () => pngHeader(37, 126),
  });

  const result = await exportElement(node, {
    elementType: "component",
    stats: makeStats(),
    includePng2x: false,
  });

  assert.equal(result.renders.png1x.width, 37);
  assert.equal(result.renders.png1x.height, 126);
  assert.equal(result.renders.png1x.scale, 1);
});
