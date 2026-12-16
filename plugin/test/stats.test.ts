import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyzeSubtree,
  collectSubtreeAnalysis,
  extractElementFlags,
  extractFontUses,
  extractPalette,
  extractPaletteStats,
  extractTextContent,
  extractTokensV1,
  styleToNumericWeight,
  toHex,
  type SubtreeStats,
} from "../src/stats";

function makeStats(overrides: Partial<SubtreeStats>): SubtreeStats {
  return {
    nodeCount: 1,
    textNodes: 0,
    vectorNodes: 0,
    rasterNodes: 0,
    effectNodes: 0,
    maxDepth: 1,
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

function textNode(characters: string) {
  return { type: "TEXT", characters };
}

function frame(...children: object[]) {
  return { type: "FRAME", children };
}

test("toHex: converts float RGB values to 6-char hex string", () => {
  assert.equal(toHex({ r: 1, g: 1, b: 1 }), "#FFFFFF");
  assert.equal(toHex({ r: 0, g: 0, b: 0 }), "#000000");
  assert.equal(toHex({ r: 0.2117, g: 0.0392, b: 0.3608 }), "#360A5C");
  assert.equal(toHex({ r: 0.9765, g: 0.5216, b: 0.0627 }), "#F98510");
});

test("styleToNumericWeight: maps style names to weights", () => {
  assert.equal(styleToNumericWeight("Regular"), 400);
  assert.equal(styleToNumericWeight("Bold"), 700);
  assert.equal(styleToNumericWeight("Semi Bold"), 600);
  assert.equal(styleToNumericWeight("Light"), 300);
  assert.equal(styleToNumericWeight("Black"), 900);
});

test("analyzeSubtree: handles mixed text fonts and styled text segments", () => {
  const mockTree = {
    id: "1:1",
    name: "Hero Text Card",
    type: "FRAME",
    visible: true,
    fills: [
      {
        type: "SOLID",
        visible: true,
        color: { r: 0.2117, g: 0.0392, b: 0.3608 }, // #360A5C
      },
    ],
    children: [
      {
        id: "1:2",
        name: "Headline",
        type: "TEXT",
        visible: true,
        characters: "Welcome to Example Studio. Spooky Season",
        hasMissingFont: false,
        getStyledTextSegments: () => [
          {
            fontName: { family: "Irish Grover", style: "Regular" },
            fontSize: 48,
            fontWeight: 400,
          },
          {
            fontName: { family: "IM FELL English", style: "Italic" },
            fontSize: 24,
            fontWeight: 400,
          },
        ],
      },
      {
        id: "1:3",
        name: "Vector Icon",
        type: "VECTOR",
        visible: true,
        fills: [
          {
            type: "SOLID",
            visible: true,
            color: { r: 0.9765, g: 0.5216, b: 0.0627 }, // #F98510
          },
        ],
      },
      {
        id: "1:4",
        name: "Blurred Backing",
        type: "RECTANGLE",
        visible: true,
        effects: [
          {
            type: "LAYER_BLUR",
            visible: true,
          },
        ],
      },
    ],
  };

  const stats = analyzeSubtree(mockTree);

  assert.equal(stats.nodeCount, 4);
  assert.equal(stats.textNodes, 1);
  assert.equal(stats.vectorNodes, 2); // VECTOR + RECTANGLE
  assert.equal(stats.effectNodes, 1);
  assert.equal(stats.hasBlur, true);
  assert.equal(stats.hasEffects, true);

  // Fonts extraction
  const fonts = extractFontUses(stats);
  assert.equal(fonts.length, 2);
  const families = fonts.map((f) => f.family);
  assert.ok(families.includes("Irish Grover"));
  assert.ok(families.includes("IM FELL English"));

  // Palette extraction
  const palette = extractPalette(stats);
  assert.ok(palette.includes("#360A5C"));
  assert.ok(palette.includes("#F98510"));

  const paletteStats = extractPaletteStats(stats);
  assert.equal(paletteStats.length, 2);
  assert.equal(paletteStats[0].hex, "#360A5C");

  // Text content extraction
  const textRes = extractTextContent(stats);
  assert.equal(textRes.text, "Welcome to Example Studio. Spooky Season");
  assert.equal(textRes.truncated, false);

  // Tokens v1 extraction
  const tokens = extractTokensV1(stats);
  assert.ok(tokens.fonts.includes("Irish Grover"));
  assert.ok(tokens.fonts.includes("IM FELL English"));
  assert.equal(tokens.palette.length, 2);

  // Flags extraction
  const flags = extractElementFlags(stats, 400, 300, false);
  assert.equal(flags.hasEffects, true);
  assert.equal(flags.hasRaster, false);
  assert.equal(flags.oversize, false);
});

test("extractTextContent: truncates text exceeding 4000 characters", () => {
  const longText = "A".repeat(5000);
  const stats = makeStats({
    textNodes: 1,
    text: [longText],
  });

  const { text, truncated } = extractTextContent(stats, 4000);
  assert.equal(text.length, 4000);
  assert.equal(truncated, true);
});

test("analyzeSubtree: captures colors from strokes on stroke-only vector elements", () => {
  const strokeTree = {
    id: "1:10",
    name: "Outline Icon",
    type: "VECTOR",
    visible: true,
    fills: [], // no fills
    strokes: [
      {
        type: "SOLID",
        visible: true,
        color: { r: 0.1, g: 0.2, b: 0.3 },
      },
    ],
  };

  const stats = analyzeSubtree(strokeTree);
  const palette = extractPalette(stats);
  assert.ok(palette.length > 0);
  assert.equal(palette[0], toHex({ r: 0.1, g: 0.2, b: 0.3 }));
});

test("extractPalette: deterministic ordering when color counts are equal", () => {
  const stats = makeStats({
    colors: new Map([
      ["#CCCCCC", 2],
      ["#AAAAAA", 2],
      ["#BBBBBB", 2],
      ["#FFFFFF", 5],
    ]),
  });

  const palette = extractPalette(stats);
  assert.equal(palette[0], "#FFFFFF"); // highest count
  assert.equal(palette[1], "#AAAAAA"); // alphabetically first among count=2
  assert.equal(palette[2], "#BBBBBB");
  assert.equal(palette[3], "#CCCCCC");
});

test("analyzeSubtree: completely skips invisible root node and invisible subtrees", () => {
  const invisibleRoot = {
    id: "1:1",
    name: "Hidden Group",
    type: "FRAME",
    visible: false,
    fills: [{ type: "SOLID", visible: true, color: { r: 1, g: 0, b: 0 } }],
    children: [
      {
        id: "1:2",
        name: "Visible Inner",
        type: "TEXT",
        visible: true,
        characters: "Should never be read",
      },
    ],
  };

  const stats = analyzeSubtree(invisibleRoot);
  assert.equal(stats.nodeCount, 0);
  assert.equal(stats.textNodes, 0);
  assert.equal(stats.colors.size, 0);
  assert.equal(stats.text.length, 0);
  assert.equal(stats.isTransparent, true);

  const visibleParentWithHiddenChild = {
    id: "2:1",
    name: "Visible Parent",
    type: "FRAME",
    visible: true,
    fills: [{ type: "SOLID", visible: true, color: { r: 0, g: 1, b: 0 } }],
    children: [
      {
        id: "2:2",
        name: "Hidden Subtree",
        type: "FRAME",
        visible: false,
        fills: [{ type: "SOLID", visible: true, color: { r: 1, g: 0, b: 0 } }],
        children: [
          {
            id: "2:3",
            name: "Deep Hidden Child",
            type: "TEXT",
            visible: true,
            characters: "Hidden text",
          },
        ],
      },
      {
        id: "2:4",
        name: "Visible Child",
        type: "TEXT",
        visible: true,
        characters: "Visible text",
      },
    ],
  };

  const parentStats = analyzeSubtree(visibleParentWithHiddenChild);
  assert.equal(parentStats.nodeCount, 2); // parent + visible child
  assert.equal(parentStats.textNodes, 1);
  assert.equal(parentStats.text[0], "Visible text");
  assert.equal(parentStats.colors.has("#FF0000"), false); // hidden subtree fill skipped
});

test("analyzeSubtree: bounds subtree traversal and sets stats.truncated and warnings", () => {
  let root = frame();
  for (let i = 0; i < 15; i++) root = frame(root);

  // Cap at 5 nodes
  const stats = analyzeSubtree(root, { maxNodes: 5 });
  assert.equal(stats.nodeCount, 5);
  assert.equal(stats.truncated, true);
  assert.ok(stats.warnings && stats.warnings.length > 0);
  assert.match(stats.warnings[0], /budget|limit|exceeded|truncated/i);
});

test("analyzeSubtree: depth >= maxDepth with visible children sets stats.truncated and depth warning", () => {
  const root = frame(frame(frame(textNode("Deep text"))));

  // Limit maxDepth to 2
  const stats = analyzeSubtree(root, { maxDepth: 2 });
  assert.equal(stats.truncated, true, "Must flag truncated when depth limit stops deeper visible children");
  assert.ok(stats.warnings && stats.warnings.length > 0);
  assert.ok(stats.warnings.some((w) => /depth/i.test(w)), "Warning must mention depth limit");
  assert.equal(stats.textNodes, 0, "Deeper text node at depth 3 must not be reached");
});

test("analyzeSubtree: getStyledTextSegments bounds character range and marks truncation", () => {
  let requestedStart: number | undefined;
  let requestedEnd: number | undefined;

  const mockHugeText = {
    id: "huge-text",
    name: "Big Text",
    type: "TEXT",
    visible: true,
    characters: "X".repeat(50_000),
    getStyledTextSegments: (
      _fields: string[],
      start?: number,
      end?: number,
    ) => {
      requestedStart = start;
      requestedEnd = end;
      return [
        {
          fontName: { family: "Inter", style: "Regular" },
          fontSize: 16,
          fontWeight: 400,
        },
      ];
    },
  };

  const stats = analyzeSubtree(mockHugeText, { maxTextChars: 1000 });
  assert.equal(stats.truncated, true);
  assert.equal(requestedStart, 0);
  assert.equal(requestedEnd, 1000, "Must request range up to text cap from getStyledTextSegments");
  assert.ok(stats.warnings && stats.warnings.some((w) => /character/i.test(w)));
});

test("analyzeSubtree: deduplicates identical truncation warnings across multiple capped text nodes", () => {
  const multiCappedText = frame(
    textNode("A".repeat(500)),
    textNode("B".repeat(500)),
    textNode("C".repeat(500)),
  );

  const stats = analyzeSubtree(multiCappedText, { maxTextChars: 200 });
  assert.equal(stats.truncated, true);
  assert.ok(stats.warnings);
  // Ensure the text truncation warning occurs at most once (no duplicates per subsequent text node)
  const textWarnings = stats.warnings.filter((w) => /character limit/i.test(w));
  assert.equal(textWarnings.length, 1, "Duplicate text truncation warning should be deduped");
});

test("analyzeSubtree: bounds text content and sets stats.truncated and warnings", () => {
  const root = frame(textNode("A".repeat(500)), textNode("B".repeat(500)));

  // Cap text accumulation at 300 chars
  const stats = analyzeSubtree(root, { maxTextChars: 300 });
  assert.equal(stats.truncated, true);
  assert.ok(stats.warnings && stats.warnings.length > 0);
  const { truncated } = extractTextContent(stats, 4000);
  assert.equal(truncated, true);
});

test("analyzeSubtree: bounds font fallback range iteration", () => {
  let rangeCallCount = 0;
  const mockFallbackNode = {
    id: "t-range",
    name: "Long Mixed Text",
    type: "TEXT",
    visible: true,
    characters: "C".repeat(2000),
    getRangeFontName: (_start: number, _end: number) => {
      rangeCallCount++;
      return { family: "Roboto", style: "Regular" };
    },
  };

  // Traversal with maxFontFallbackChars = 50
  const stats = analyzeSubtree(mockFallbackNode, { maxFontFallbackChars: 50 });
  assert.equal(rangeCallCount, 50);
  assert.equal(stats.truncated, true);
  assert.ok(stats.fonts.has("Roboto"));
});

test("styleToNumericWeight: parses explicit numeric styles, CJK W-notation, and segment.fontWeight", () => {
  assert.equal(styleToNumericWeight("600"), 600);
  assert.equal(styleToNumericWeight("Inter 600"), 600);
  assert.equal(styleToNumericWeight("W6"), 600);
  assert.equal(styleToNumericWeight("W3"), 300);
  assert.equal(styleToNumericWeight("W8"), 800);
  assert.equal(styleToNumericWeight("Heavy"), 900);
  assert.equal(styleToNumericWeight("UltraBlack"), 950);
  assert.equal(styleToNumericWeight("Book"), 400);

  // analyzeSubtree respects segment.fontWeight directly
  const textWithNumericWeight = {
    id: "t-num",
    name: "Weighted Text",
    type: "TEXT",
    visible: true,
    characters: "Sample",
    getStyledTextSegments: () => [
      {
        fontName: { family: "CustomFont", style: "CustomStyle" },
        fontSize: 16,
        fontWeight: 650,
      },
    ],
  };

  const stats = analyzeSubtree(textWithNumericWeight);
  const fontUse = extractFontUses(stats);
  assert.equal(fontUse.length, 1);
  assert.equal(fontUse[0].family, "CustomFont");
  assert.ok(fontUse[0].weights.includes(650));
});

test("analyzeSubtree: deduplicates fill/stroke/text duplicate colors on single node without inflating share", () => {
  const nodeWithDuplicates = {
    id: "dupe-1",
    name: "Complex Button",
    type: "FRAME",
    visible: true,
    // Two identical fills
    fills: [
      { type: "SOLID", visible: true, color: { r: 0, g: 0, b: 0 } },
      { type: "SOLID", visible: true, color: { r: 0, g: 0, b: 0 } },
    ],
    // Same color stroke
    strokes: [
      { type: "SOLID", visible: true, color: { r: 0, g: 0, b: 0 } },
    ],
    children: [
      {
        id: "dupe-2",
        name: "Label",
        type: "TEXT",
        visible: true,
        characters: "Click me now",
        // Text node has fills AND segments with the same fill color
        fills: [
          { type: "SOLID", visible: true, color: { r: 1, g: 1, b: 1 } },
        ],
        getStyledTextSegments: () => [
          {
            fontName: { family: "Inter", style: "Regular" },
            fills: [{ type: "SOLID", visible: true, color: { r: 1, g: 1, b: 1 } }],
          },
          {
            fontName: { family: "Inter", style: "Bold" },
            fills: [{ type: "SOLID", visible: true, color: { r: 1, g: 1, b: 1 } }],
          },
        ],
      },
    ],
  };

  const stats = analyzeSubtree(nodeWithDuplicates);
  // White should only be counted once for the text node, not 3 times (1 node fill + 2 segment fills)
  assert.equal(stats.colors.get("#FFFFFF"), 1);
  // Black has 1 fill + 1 stroke
  assert.equal(stats.colors.get("#000000"), 2);

  const pStats = extractPaletteStats(stats);
  const whiteStat = pStats.find((s) => s.hex === "#FFFFFF");
  assert.ok(whiteStat);
  assert.equal(whiteStat.count, 1);
  assert.equal(whiteStat.share, +(1 / 3).toFixed(2));
});

test("analyzeSubtree: transparency marks rounded frames and masked nodes as transparent", () => {
  const roundedFrame = {
    id: "rf-1",
    name: "Rounded Card",
    type: "FRAME",
    visible: true,
    cornerRadius: 16,
    fills: [{ type: "SOLID", visible: true, color: { r: 1, g: 1, b: 1 } }],
    children: [],
  };
  const statsRounded = analyzeSubtree(roundedFrame);
  assert.equal(statsRounded.isTransparent, true, "Rounded corners must be considered transparent");

  const maskedFrame = {
    id: "mf-1",
    name: "Masked Card",
    type: "FRAME",
    visible: true,
    fills: [{ type: "SOLID", visible: true, color: { r: 1, g: 1, b: 1 } }],
    children: [
      {
        id: "mf-2",
        name: "Mask Layer",
        type: "RECTANGLE",
        visible: true,
        isMask: true,
      },
    ],
  };
  const statsMasked = analyzeSubtree(maskedFrame);
  assert.equal(statsMasked.isTransparent, true, "Masked subtree must not be falsely non-transparent");
});

test("extractTextContent: does not falsely report text truncated when only structural/depth/font caps hit with short text", () => {
  const statsWithDepthCapOnly = makeStats({
    nodeCount: 20,
    textNodes: 1,
    vectorNodes: 5,
    maxDepth: 10,
    text: ["Short label text."],
    truncated: true, // structural cap hit
    textTruncated: false, // text itself was NOT capped
    warnings: ["Subtree depth limit (10) reached; deeper children skipped."],
  });

  const { truncated } = extractTextContent(statsWithDepthCapOnly, 4000);
  assert.equal(truncated, false, "Text under 4000 chars must not be reported as truncated due to structural caps");
});

test("collectSubtreeAnalysis: does not emit false text exceeded warning on depth cap with short text", () => {
  const root = frame(frame(frame(textNode("Hello"))));

  const analysis = collectSubtreeAnalysis(root, 200, 100, false, { maxDepth: 1 });
  assert.equal(analysis.truncated, true, "Structural depth cap must set analysis.truncated");
  assert.equal(analysis.tokens.textTruncated, false, "Short text must not have textTruncated=true");
  const textExceededWarn = analysis.warnings?.some((w) => /4000|exceeded/i.test(w));
  assert.equal(textExceededWarn, false, "Must not emit false 'Text content exceeded 4000 characters' warning");
});

test("determineTransparency: marks solid ELLIPSE node as transparent due to curved bounding area", () => {
  const solidEllipse = {
    id: "el-1",
    name: "Circle Avatar",
    type: "ELLIPSE",
    visible: true,
    fills: [{ type: "SOLID", visible: true, color: { r: 0.1, g: 0.2, b: 0.3 } }],
  };

  const stats = analyzeSubtree(solidEllipse);
  assert.equal(stats.isTransparent, true, "Solid ELLIPSE exported PNG has transparent corners");
});

test("extractFontUses: sorts families deterministically by uses then family name, and styles alphabetically", () => {
  const stats = makeStats({
    nodeCount: 5,
    textNodes: 2,
    fonts: new Map([
      [
        "ZetaFont",
        {
          family: "ZetaFont",
          styles: new Set(["Regular", "Bold", "Italic"]),
          weights: new Set([400, 700]),
          sizes: new Set([16]),
          uses: 2,
        },
      ],
      [
        "AlphaFont",
        {
          family: "AlphaFont",
          styles: new Set(["Light", "Bold"]),
          weights: new Set([300, 700]),
          sizes: new Set([14]),
          uses: 2,
        },
      ],
    ]),
  });

  const fontUses = extractFontUses(stats);
  // Uses are tied at 2, AlphaFont must sort before ZetaFont alphabetically
  assert.equal(fontUses[0].family, "AlphaFont");
  assert.equal(fontUses[1].family, "ZetaFont");
  // Styles in ZetaFont must be sorted alphabetically: Bold, Italic, Regular
  assert.deepEqual(fontUses[1].styles, ["Bold", "Italic", "Regular"]);
  // Styles in AlphaFont must be sorted alphabetically: Bold, Light
  assert.deepEqual(fontUses[0].styles, ["Bold", "Light"]);
});

test("analyzeSubtree: stops reading siblings after finding a visible node beyond the node budget", () => {
  const children = [
    textNode("Within budget"),
    { ...textNode("Hidden"), visible: false },
    textNode("Beyond budget"),
  ];
  Object.defineProperty(children, 3, {
    get() {
      assert.fail("Traversal should stop before reading this sibling");
    },
  });

  const bounded = analyzeSubtree({ ...frame(), children }, { maxNodes: 2 });
  assert.equal(bounded.nodeCount, 2);
  assert.deepEqual(bounded.text, ["Within budget"]);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.textTruncated, false);
});

test("analyzeSubtree: falls back to bound range methods when styled segment extraction throws", () => {
  const node = {
    ...textNode("ABC"),
    fontName: Symbol("mixed"),
    getStyledTextSegments() {
      throw new Error("Styled segments unavailable");
    },
    getRangeFontName(start: number) {
      assert.equal(this, node);
      return { family: start === 0 ? "Inter" : "Roboto", style: "Bold" };
    },
    getRangeFontSize() {
      assert.equal(this, node);
      return Symbol("mixed");
    },
  };

  const stats = analyzeSubtree(node, { maxFontFallbackChars: 2 });
  assert.deepEqual(extractFontUses(stats), [
    { family: "Inter", styles: ["Bold"], weights: [700], sizes: undefined, uses: 1 },
    { family: "Roboto", styles: ["Bold"], weights: [700], sizes: undefined, uses: 1 },
  ]);
  assert.equal(stats.truncated, true);
  assert.equal(stats.textTruncated, false);
});
