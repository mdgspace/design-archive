import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyElement,
  computePaletteMood,
  extractCategoryTags,
  isSocialPostNode,
  type ClassifiableNode,
} from "../src/classify";
import type { SubtreeStats } from "../src/stats";

function makeEmptyStats(overrides: Partial<SubtreeStats> = {}): SubtreeStats {
  return {
    nodeCount: 1,
    textNodes: 0,
    vectorNodes: 0,
    rasterNodes: 0,
    effectNodes: 0,
    maxDepth: 0,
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

function makeNode(overrides: Partial<ClassifiableNode> = {}): ClassifiableNode {
  return {
    id: "1:1",
    name: "Node",
    type: "FRAME",
    width: 100,
    height: 100,
    ...overrides,
  };
}

test("classifyElement: social post identified by dimensions + top-level frame", () => {
  const result = classifyElement(
    makeNode({ name: "Summer Campaign", width: 1080, height: 1080, parentType: "PAGE" }),
    makeEmptyStats({ nodeCount: 10, textNodes: 2, vectorNodes: 5 }),
    true,
  );
  assert.equal(result.elementType, "social-post");
  assert.equal(result.classification.reason, "social dimensions + top-level frame");
});

test("classifyElement: small top-level icons named after social platforms are not misclassified as social-post", () => {
  const result = classifyElement(
    makeNode({ id: "1:99", name: "Twitter Icon", type: "COMPONENT", width: 24, height: 24, parentType: "PAGE" }),
    makeEmptyStats({ vectorNodes: 2 }),
    true,
  );
  assert.equal(result.elementType, "icon");
});

test("classifyElement: component with icon name <= 128px classified as icon", () => {
  const result = classifyElement(
    makeNode({ id: "2:1", name: "icon/chevron-down", type: "COMPONENT", width: 24, height: 24 }),
    makeEmptyStats({ vectorNodes: 2 }),
  );
  assert.equal(result.elementType, "icon");
  assert.match(result.classification.reason, /component \+ icon name/);
});

test("classifyElement: component with logo name classified as logo", () => {
  const result = classifyElement(
    makeNode({ id: "3:1", name: "company-logo-dark", type: "COMPONENT", width: 400, height: 120 }),
    makeEmptyStats({ vectorNodes: 4 }),
  );
  assert.equal(result.elementType, "logo");
  assert.match(result.classification.reason, /component \+ logo name/);
});

test("classifyElement: generic component classified as component", () => {
  const result = classifyElement(
    makeNode({ id: "4:1", name: "Button / Primary", type: "COMPONENT", width: 140, height: 48 }),
    makeEmptyStats({ textNodes: 1, vectorNodes: 2 }),
  );
  assert.equal(result.elementType, "component");
  assert.equal(result.classification.reason, "COMPONENT root");
});

test("classifyElement: vector-only <= 256px classified as icon", () => {
  const result = classifyElement(
    makeNode({ id: "5:1", name: "star-shape", type: "GROUP", width: 64, height: 64 }),
    makeEmptyStats({ vectorNodes: 5 }),
  );
  assert.equal(result.elementType, "icon");
  assert.equal(result.classification.reason, "vector-only + <=256px");
});

test("classifyElement: vector-only > 256px classified as illustration", () => {
  const result = classifyElement(
    makeNode({ id: "6:1", name: "landscape-art", type: "GROUP", width: 800, height: 600 }),
    makeEmptyStats({ vectorNodes: 25 }),
  );
  assert.equal(result.elementType, "illustration");
  assert.equal(result.classification.reason, "vector-only + >256px");
});

test("classifyElement: raster dominant classified as image", () => {
  const result = classifyElement(
    makeNode({ id: "7:1", name: "photo-card", width: 500, height: 400 }),
    makeEmptyStats({ rasterNodes: 2, vectorNodes: 1 }),
  );
  assert.equal(result.elementType, "image");
  assert.equal(result.classification.reason, "raster-dominant");
});

test("classifyElement: text + shapes UI-sized classified as component", () => {
  const result = classifyElement(
    makeNode({ id: "8:1", name: "card-profile", width: 320, height: 200 }),
    makeEmptyStats({ textNodes: 3, vectorNodes: 8 }),
  );
  assert.equal(result.elementType, "component");
  assert.equal(result.classification.reason, "text + shapes, UI-sized");
});

test("classifyElement: frame fallback", () => {
  const result = classifyElement(
    makeNode({ id: "9:1", name: "Artboard 1", width: 1440, height: 900, parentType: "PAGE" }),
    makeEmptyStats({ textNodes: 20, vectorNodes: 80 }),
    true,
  );
  assert.equal(result.elementType, "frame");
  assert.equal(result.classification.reason, "artboard/frame fallback");
});

test("computePaletteMood: detects monochrome", () => {
  assert.ok(computePaletteMood(["#FFFFFF", "#CCCCCC", "#333333", "#000000"]).includes("monochrome"));
});

test("computePaletteMood: detects dark and warm", () => {
  const moods = computePaletteMood(["#360A5C", "#F98510"]);
  assert.ok(moods.includes("warm"));
});

test("computePaletteMood: detects light and cool", () => {
  const moods = computePaletteMood(["#E0F7FA", "#B2EBF2", "#80DEEA"]);
  assert.ok(moods.includes("light"));
  assert.ok(moods.includes("cool"));
});

test("extractCategoryTags: filters stopwords, formats kebab-case, caps at 16", () => {
  const tags = extractCategoryTags({
    elementType: "logo",
    name: "Primary / Dark Brand Mark_Final v2",
    componentSetName: "Brand Logos",
    variantProperties: { Theme: "Dark", Size: "Large" },
    pageOrSectionNames: ["Archive", "Brand Assets"],
    flags: {
      hasText: false,
      vectorOnly: true,
      hasRaster: false,
      isTransparent: true,
      hasEffects: false,
    },
    palette: ["#360A5C", "#F98510"],
  });

  for (const expected of ["logo", "dark", "brand", "vector-only", "transparent"]) {
    assert.ok(tags.includes(expected));
  }
  for (const stopword of ["final", "v2", "element", "archive"]) {
    assert.ok(!tags.includes(stopword));
  }
  assert.ok(tags.length <= 16);
  for (const t of tags) {
    assert.match(t, /^[a-z0-9][a-z0-9-]*$/);
  }
});

test("classifyElement: pure TEXT node does not become component or frame", () => {
  const result = classifyElement(
    makeNode({ id: "10:1", name: "Body Paragraph", type: "TEXT", width: 320, height: 120, parentType: "PAGE" }),
    makeEmptyStats({ textNodes: 1, text: ["Some regular text body content."] }),
    true,
  );
  assert.equal(result.elementType, "unknown");
  assert.match(result.classification.reason, /text/);
});

test("classifyElement: social boards inside sections are recognized as social-post", () => {
  const stats = makeEmptyStats({ nodeCount: 12, textNodes: 3, vectorNodes: 6 });

  const result1 = classifyElement(
    makeNode({ id: "20:1", name: "Autumn Campaign 01", width: 1080, height: 1080, parentType: "SECTION" }),
    stats,
    false,
  );
  assert.equal(result1.elementType, "social-post");

  const result2 = classifyElement(
    makeNode({ id: "20:2", name: "Halloween Reel", width: 1080, height: 1920, parent: { type: "SECTION" } }),
    stats,
    false,
  );
  assert.equal(result2.elementType, "social-post");
});

test("social-post matching agrees for every supported size and name-only artboard", () => {
  const stats = makeEmptyStats();
  const cases = [
    { name: "Campaign", width: 1080, height: 1080 },
    { name: "Campaign", width: 1080, height: 1350 },
    { name: "Campaign", width: 1080, height: 1920 },
    { name: "Campaign", width: 1200, height: 628 },
    { name: "Campaign", width: 1200, height: 1200 },
    { name: "Campaign", width: 1200, height: 1500 },
    { name: "Campaign", width: 1920, height: 1080 },
    { name: "Campaign", width: 1600, height: 900 },
    { name: "Twitter Campaign", width: 300, height: 300 },
  ];

  for (const [index, dims] of cases.entries()) {
    const node = makeNode({ ...dims, id: `social-${index}`, parentType: "PAGE" });
    assert.equal(isSocialPostNode(node), true, dims.name);
    assert.equal(classifyElement(node, stats, true).elementType, "social-post", dims.name);
  }
});

test("classifyElement: does not emit fake uncalibrated probabilities", () => {
  const result = classifyElement(
    makeNode({ id: "30:1", name: "Card Component", width: 300, height: 150 }),
    makeEmptyStats({ textNodes: 2, vectorNodes: 3 }),
  );
  assert.equal(result.elementType, "component");
  assert.equal(result.classification.confidence, undefined);
});

test("extractCategoryTags: falls back to stats.isTransparent when flags.isTransparent is not provided", () => {
  const tags = extractCategoryTags({
    elementType: "icon",
    name: "chevron-right",
    stats: { textNodes: 0, vectorNodes: 1, rasterNodes: 0, isTransparent: true },
  });
  assert.ok(tags.includes("transparent"));
});
