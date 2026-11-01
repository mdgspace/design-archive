import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyElement,
  computePaletteMood,
  extractCategoryTags,
  isSocialPostNode,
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

test("classifyElement: social post identified by dimensions + top-level frame", () => {
  const node = {
    id: "1:1",
    name: "Summer Campaign",
    type: "FRAME",
    width: 1080,
    height: 1080,
    parentType: "PAGE",
  };
  const stats = makeEmptyStats({ nodeCount: 10, textNodes: 2, vectorNodes: 5 });
  const result = classifyElement(node, stats, true);

  assert.equal(result.elementType, "social-post");
  assert.equal(result.classification.reason, "social dimensions + top-level frame");
});

test("classifyElement: small top-level icons named after social platforms are not misclassified as social-post", () => {
  const node = {
    id: "1:99",
    name: "Twitter Icon",
    type: "COMPONENT",
    width: 24,
    height: 24,
    parentType: "PAGE",
  };
  const stats = makeEmptyStats({ vectorNodes: 2 });
  const result = classifyElement(node, stats, true);

  assert.equal(result.elementType, "icon");
  assert.notEqual(result.elementType, "social-post");
});

test("classifyElement: component with icon name <= 128px classified as icon", () => {
  const node = {
    id: "2:1",
    name: "icon/chevron-down",
    type: "COMPONENT",
    width: 24,
    height: 24,
  };
  const stats = makeEmptyStats({ vectorNodes: 2 });
  const result = classifyElement(node, stats);

  assert.equal(result.elementType, "icon");
  assert.match(result.classification.reason, /component \+ icon name/);
});

test("classifyElement: component with logo name classified as logo", () => {
  const node = {
    id: "3:1",
    name: "company-logo-dark",
    type: "COMPONENT",
    width: 400,
    height: 120,
  };
  const stats = makeEmptyStats({ vectorNodes: 4 });
  const result = classifyElement(node, stats);

  assert.equal(result.elementType, "logo");
  assert.match(result.classification.reason, /component \+ logo name/);
});

test("classifyElement: generic component classified as component", () => {
  const node = {
    id: "4:1",
    name: "Button / Primary",
    type: "COMPONENT",
    width: 140,
    height: 48,
  };
  const stats = makeEmptyStats({ textNodes: 1, vectorNodes: 2 });
  const result = classifyElement(node, stats);

  assert.equal(result.elementType, "component");
  assert.equal(result.classification.reason, "COMPONENT root");
});

test("classifyElement: vector-only <= 256px classified as icon", () => {
  const node = {
    id: "5:1",
    name: "star-shape",
    type: "GROUP",
    width: 64,
    height: 64,
  };
  const stats = makeEmptyStats({ vectorNodes: 5, rasterNodes: 0, textNodes: 0 });
  const result = classifyElement(node, stats);

  assert.equal(result.elementType, "icon");
  assert.equal(result.classification.reason, "vector-only + <=256px");
});

test("classifyElement: vector-only > 256px classified as illustration", () => {
  const node = {
    id: "6:1",
    name: "landscape-art",
    type: "GROUP",
    width: 800,
    height: 600,
  };
  const stats = makeEmptyStats({ vectorNodes: 25, rasterNodes: 0, textNodes: 0 });
  const result = classifyElement(node, stats);

  assert.equal(result.elementType, "illustration");
  assert.equal(result.classification.reason, "vector-only + >256px");
});

test("classifyElement: raster dominant classified as image", () => {
  const node = {
    id: "7:1",
    name: "photo-card",
    type: "FRAME",
    width: 500,
    height: 400,
  };
  const stats = makeEmptyStats({ rasterNodes: 2, vectorNodes: 1, textNodes: 0 });
  const result = classifyElement(node, stats);

  assert.equal(result.elementType, "image");
  assert.equal(result.classification.reason, "raster-dominant");
});

test("classifyElement: text + shapes UI-sized classified as component", () => {
  const node = {
    id: "8:1",
    name: "card-profile",
    type: "FRAME",
    width: 320,
    height: 200,
  };
  const stats = makeEmptyStats({ textNodes: 3, vectorNodes: 8, rasterNodes: 0 });
  const result = classifyElement(node, stats);

  assert.equal(result.elementType, "component");
  assert.equal(result.classification.reason, "text + shapes, UI-sized");
});

test("classifyElement: frame fallback", () => {
  const node = {
    id: "9:1",
    name: "Artboard 1",
    type: "FRAME",
    width: 1440,
    height: 900,
    parentType: "PAGE",
  };
  const stats = makeEmptyStats({ textNodes: 20, vectorNodes: 80 });
  const result = classifyElement(node, stats, true);

  assert.equal(result.elementType, "frame");
  assert.equal(result.classification.reason, "artboard/frame fallback");
});

test("computePaletteMood: detects monochrome", () => {
  const moods = computePaletteMood(["#FFFFFF", "#CCCCCC", "#333333", "#000000"]);
  assert.ok(moods.includes("monochrome"));
});

test("computePaletteMood: detects dark and warm", () => {
  // Dark purple / orange
  const moods = computePaletteMood(["#360A5C", "#F98510"]);
  assert.ok(moods.includes("warm"));
});

test("computePaletteMood: detects light and cool", () => {
  // Light blues/cyans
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

  assert.ok(tags.includes("logo"));
  assert.ok(tags.includes("dark"));
  assert.ok(tags.includes("brand"));
  assert.ok(tags.includes("vector-only"));
  assert.ok(tags.includes("transparent"));
  // Stopwords omitted
  assert.ok(!tags.includes("final"));
  assert.ok(!tags.includes("v2"));
  assert.ok(!tags.includes("element"));
  assert.ok(!tags.includes("archive"));

  // Check pattern and cap
  assert.ok(tags.length <= 16);
  for (const t of tags) {
    assert.match(t, /^[a-z0-9][a-z0-9-]*$/);
  }
});

test("classifyElement: pure TEXT node does not become component or frame", () => {
  const textNode = {
    id: "10:1",
    name: "Body Paragraph",
    type: "TEXT",
    width: 320,
    height: 120,
    parentType: "PAGE",
  };
  const stats = makeEmptyStats({
    nodeCount: 1,
    textNodes: 1,
    vectorNodes: 0,
    rasterNodes: 0,
    text: ["Some regular text body content."],
  });

  const result = classifyElement(textNode, stats, true);
  assert.notEqual(result.elementType, "component", "Pure TEXT node must not be classified as component");
  assert.notEqual(result.elementType, "frame", "Pure TEXT node must not be classified as frame");
  assert.equal(result.elementType, "unknown");
  assert.match(result.classification.reason, /text/);
});

test("classifyElement: social boards inside sections are recognized as social-post", () => {
  const socialInDirectSection = {
    id: "20:1",
    name: "Autumn Campaign 01",
    type: "FRAME",
    width: 1080,
    height: 1080,
    parentType: "SECTION",
  };
  const stats = makeEmptyStats({ nodeCount: 12, textNodes: 3, vectorNodes: 6 });
  const result1 = classifyElement(socialInDirectSection, stats, false);
  assert.equal(result1.elementType, "social-post");

  const socialWithParentObj = {
    id: "20:2",
    name: "Halloween Reel",
    type: "FRAME",
    width: 1080,
    height: 1920,
    parent: { type: "SECTION" },
  };
  const result2 = classifyElement(socialWithParentObj, stats, false);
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
    const node = { ...dims, id: `social-${index}`, type: "FRAME", parentType: "PAGE" };
    assert.equal(isSocialPostNode(node), true, dims.name);
    assert.equal(classifyElement(node, stats, true).elementType, "social-post", dims.name);
  }
});

test("classifyElement: does not emit fake uncalibrated probabilities", () => {
  const node = {
    id: "30:1",
    name: "Card Component",
    type: "FRAME",
    width: 300,
    height: 150,
  };
  const stats = makeEmptyStats({ textNodes: 2, vectorNodes: 3 });
  const result = classifyElement(node, stats);
  assert.equal(result.elementType, "component");
  assert.equal(result.classification.confidence, undefined);
});

test("extractCategoryTags: falls back to stats.isTransparent when flags.isTransparent is not provided", () => {
  const tagsFromStatsFallback = extractCategoryTags({
    elementType: "icon",
    name: "chevron-right",
    stats: {
      textNodes: 0,
      vectorNodes: 1,
      rasterNodes: 0,
      isTransparent: true,
    },
  });

  assert.ok(
    tagsFromStatsFallback.includes("transparent"),
    "Tag 'transparent' must be included when stats.isTransparent is true and flags are omitted",
  );
});
