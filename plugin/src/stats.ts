// Subtree stats, typography tokens, palette extraction, and flags.

import type { ElementFlags, FontUse, PaletteStat, TokensV1 } from "./types";

export interface FontUsageAccumulator {
  family: string;
  styles: Set<string>;
  weights: Set<number>;
  sizes: Set<number>;
  uses: number;
}

export interface SubtreeStats {
  nodeCount: number;
  textNodes: number;
  vectorNodes: number;
  rasterNodes: number;
  effectNodes: number;
  maxDepth: number;
  fonts: Map<string, FontUsageAccumulator>;
  colors: Map<string, number>;
  text: string[];
  hasMissingFont: boolean;
  hasEffects: boolean;
  hasBlur: boolean;
  isMasked: boolean;
  isTransparent: boolean;
  /**
   * Optional backward-compatible signal indicating whether subtree traversal,
   * text content extraction, or font fallback inspection hit budget limits.
   */
  truncated?: boolean;
  /**
   * Optional signal specifically indicating whether text accumulation was capped.
   */
  textTruncated?: boolean;
  /**
   * Explanatory warnings recorded when traversal/token caps are encountered.
   */
  warnings?: string[];
}

export interface SubtreeTokens {
  fonts: FontUse[];
  palette: string[];
  paletteStats: PaletteStat[];
  textContent: string;
  textTruncated: boolean;
  tokensV1: TokensV1;
}

export interface SubtreeAnalysis {
  stats: SubtreeStats;
  tokens: SubtreeTokens;
  flags: ElementFlags;
  /** Backward-compatible signal if traversal or text was truncated. */
  truncated?: boolean;
  /** Explanatory warning messages when caps are hit. */
  warnings?: string[];
}

export interface SubtreeAnalysisOptions {
  parentType?: string;
  isTopLevel?: boolean;
  maxLong?: number;
}

export interface AnalyzeSubtreeOptions {
  maxNodes?: number;
  maxDepth?: number;
  maxTextChars?: number;
  maxFontFallbackChars?: number;
}

export const DEFAULT_MAX_SUBTREE_NODES = 10_000;
export const DEFAULT_MAX_SUBTREE_DEPTH = 100;
export const DEFAULT_MAX_TEXT_CHARS = 20_000;
export const DEFAULT_MAX_FONT_FALLBACK_CHARS = 1_000;

const ATOM_VECTOR_TYPES = new Set([
  "VECTOR",
  "BOOLEAN_OPERATION",
  "RECTANGLE",
  "ELLIPSE",
  "POLYGON",
  "STAR",
  "LINE",
]);

// Map Figma font style name to numeric weight (100-950).
export function styleToNumericWeight(style: string): number {
  if (!style) return 400;
  const raw = style.trim();

  // Explicit numeric weight: e.g. "600", "Inter 600", "Weight 300"
  const numMatch = raw.match(/\b(100|200|300|400|500|600|700|800|900|950)\b/);
  if (numMatch) {
    return parseInt(numMatch[1], 10);
  }

  // CJK W-weight notation: W1 to W9 (Hiragino, etc.)
  const wMatch = raw.match(/\bW([1-9])\b/i);
  if (wMatch) {
    return parseInt(wMatch[1], 10) * 100;
  }

  const s = raw.toLowerCase().replace(/[-_\s]+/g, "");
  if (s.includes("extrablack") || s.includes("ultrablack")) return 950;
  if (s.includes("black") || s.includes("heavy")) return 900;
  if (s.includes("extrabold") || s.includes("ultrabold")) return 800;
  if (s.includes("semibold") || s.includes("demibold")) return 600;
  if (s.includes("bold")) return 700;
  if (s.includes("medium")) return 500;
  if (s.includes("extralight") || s.includes("ultralight")) return 200;
  if (s.includes("light")) return 300;
  if (s.includes("thin") || s.includes("hairline")) return 100;
  return 400;
}

// Convert 0..1 RGB object to uppercase #RRGGBB.
export function toHex(color: { r: number; g: number; b: number }): string {
  const channel = (value: number) =>
    Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, "0");
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`.toUpperCase();
}

// Normalize color object or hex string to uppercase #RRGGBB.
export function colorToHex(color: unknown): string | null {
  if (typeof color === "string") {
    const clean = color.trim().replace(/^#/, "");
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
      return `#${clean.toUpperCase()}`;
    }
    if (/^[0-9a-fA-F]{3}$/.test(clean)) {
      const r = clean[0] + clean[0];
      const g = clean[1] + clean[1];
      const b = clean[2] + clean[2];
      return `#${r}${g}${b}`.toUpperCase();
    }
    return null;
  }
  if (
    typeof color === "object" &&
    color !== null &&
    "r" in color &&
    "g" in color &&
    "b" in color &&
    typeof (color as { r: number }).r === "number" &&
    typeof (color as { g: number }).g === "number" &&
    typeof (color as { b: number }).b === "number"
  ) {
    return toHex(color as { r: number; g: number; b: number });
  }
  return null;
}

function recordFont(
  fontMap: Map<string, FontUsageAccumulator>,
  fontName: { family?: string; style?: string } | null | undefined,
  fontSize?: number,
  fontWeight?: number,
): void {
  if (!fontName || typeof fontName.family !== "string" || !fontName.family.trim()) {
    return;
  }
  const family = fontName.family.trim();
  let acc = fontMap.get(family);
  if (!acc) {
    acc = {
      family,
      styles: new Set(),
      weights: new Set(),
      sizes: new Set(),
      uses: 0,
    };
    fontMap.set(family, acc);
  }
  acc.uses++;

  const style =
    typeof fontName.style === "string" && fontName.style.trim()
      ? fontName.style.trim()
      : "Regular";
  acc.styles.add(style);

  if (typeof fontWeight === "number" && Number.isFinite(fontWeight) && fontWeight > 0) {
    acc.weights.add(Math.round(fontWeight));
  } else {
    acc.weights.add(styleToNumericWeight(style));
  }

  if (typeof fontSize === "number" && Number.isFinite(fontSize) && fontSize > 0) {
    acc.sizes.add(Math.round(fontSize));
  }
}

type NodeProperties = Record<string, unknown>;

interface StyledSegment {
  fontName?: { family?: string; style?: string };
  fontSize?: number;
  fontWeight?: number;
  fills?: unknown[];
}

function isVisibleObject(value: unknown): value is NodeProperties {
  return value !== null && typeof value === "object" &&
    (value as NodeProperties).visible !== false;
}

function collectPaints(paints: unknown, colors: Set<string>): boolean {
  let hasImage = false;
  if (Array.isArray(paints)) {
    for (const paint of paints) {
      if (!isVisibleObject(paint)) continue;
      if (paint.type === "IMAGE") hasImage = true;
      if (paint.type === "SOLID" && paint.color) {
        const hex = colorToHex(paint.color);
        if (hex) colors.add(hex);
      }
    }
  }
  return hasImage;
}

function recordFontFallback(
  node: NodeProperties,
  characters: string,
  fonts: SubtreeStats["fonts"],
  maxChars: number,
): boolean {
  const { fontName } = node;
  const fontSize = typeof node.fontSize === "number" ? node.fontSize : undefined;
  if (fontName && typeof fontName === "object" && "family" in fontName) {
    recordFont(fonts, fontName as StyledSegment["fontName"], fontSize);
    return false;
  }

  const { getRangeFontName, getRangeFontSize } = node;
  if (typeof getRangeFontName !== "function") return false;
  for (let i = 0; i < Math.min(characters.length, maxChars); i++) {
    const name = getRangeFontName.call(node, i, i + 1);
    if (name && typeof name === "object" && "family" in name) {
      const size = typeof getRangeFontSize === "function"
        ? getRangeFontSize.call(node, i, i + 1)
        : fontSize;
      recordFont(fonts, name, size);
    }
  }
  return characters.length > maxChars;
}

function recordSegments(
  segments: StyledSegment[],
  fonts: SubtreeStats["fonts"],
  colors: Set<string>,
  limit = segments.length,
): void {
  for (let i = 0; i < limit; i++) {
    const segment = segments[i];
    if (!segment || typeof segment !== "object") continue;
    recordFont(fonts, segment.fontName, segment.fontSize, segment.fontWeight);
    collectPaints(segment.fills, colors);
  }
}

/**
 * Heuristic transparency assessment.
 * Avoids falsely claiming definitiveness: corner radii, layer masks, non-normal blend modes,
 * or non-solid/partial fills inherently indicate potential transparency in rendered output.
 */
function determineTransparency(rootNode: unknown, hasMask = false): boolean {
  if (!rootNode || typeof rootNode !== "object") return true;
  const n = rootNode as Record<string, unknown>;

  if (n.visible === false) {
    return true;
  }
  if (typeof n.opacity === "number" && n.opacity < 1) {
    return true;
  }
  if (hasMask) {
    return true;
  }
  if (n.type === "GROUP") {
    return true;
  }
  if (
    n.type === "VECTOR" ||
    n.type === "LINE" ||
    n.type === "STAR" ||
    n.type === "POLYGON" ||
    n.type === "ELLIPSE" ||
    n.type === "TEXT"
  ) {
    return true;
  }
  // Check corner radii: rounded frames produce transparent pixels at corners
  if (
    (typeof n.cornerRadius === "number" && n.cornerRadius > 0) ||
    (typeof n.topLeftRadius === "number" && n.topLeftRadius > 0) ||
    (typeof n.topRightRadius === "number" && n.topRightRadius > 0) ||
    (typeof n.bottomLeftRadius === "number" && n.bottomLeftRadius > 0) ||
    (typeof n.bottomRightRadius === "number" && n.bottomRightRadius > 0)
  ) {
    return true;
  }
  // Check blend modes
  if (
    typeof n.blendMode === "string" &&
    n.blendMode !== "NORMAL" &&
    n.blendMode !== "PASS_THROUGH"
  ) {
    return true;
  }
  return !Array.isArray(n.fills) || !n.fills.some(
    (fill) => isVisibleObject(fill) && fill.type === "SOLID" &&
      (fill.opacity === undefined || fill.opacity === 1),
  );
}

// Single-pass traversal over a subtree to extract stats, tokens, and flags.
// Bounded traversal limits memory and time; completely skips invisible subtrees.
export function analyzeSubtree(
  rootNode: unknown,
  options?: AnalyzeSubtreeOptions,
): SubtreeStats {
  const stats: SubtreeStats = {
    nodeCount: 0,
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
    truncated: false,
  };
  if (!isVisibleObject(rootNode)) return { ...stats, warnings: [] };
  stats.textTruncated = false;

  const maxNodes = options?.maxNodes ?? DEFAULT_MAX_SUBTREE_NODES;
  const maxDepthLimit = options?.maxDepth ?? DEFAULT_MAX_SUBTREE_DEPTH;
  const maxTextChars = options?.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const maxFontFallbackChars =
    options?.maxFontFallbackChars ?? DEFAULT_MAX_FONT_FALLBACK_CHARS;

  const warnings = new Set<string>();
  const warnTruncated = (warning: string) => {
    stats.truncated = true;
    warnings.add(warning);
  };
  const warnTextTruncated = () => {
    stats.textTruncated = true;
    warnTruncated(
      `Text character limit (${maxTextChars}) reached; text accumulation truncated.`,
    );
  };
  const { fonts, colors, text } = stats;
  let accumulatedTextLength = 0;

  // Keep one iterator per ancestor so wide subtrees do not grow the pending stack.
  const stack = [visibleNodes([rootNode])];
  while (stack.length > 0) {
    const depth = stack.length - 1;
    const next = stack[depth].next();
    if (next.done) {
      stack.pop();
      continue;
    }
    if (stats.nodeCount >= maxNodes) {
      warnTruncated(`Subtree node limit (${maxNodes}) exceeded; traversal truncated.`);
      break;
    }

    const current = next.value;
    stats.nodeCount++;
    stats.maxDepth = Math.max(stats.maxDepth, depth);
    stats.isMasked ||= current.isMask === true;

    if (Array.isArray(current.effects)) {
      let hasVisibleEffect = false;
      for (const effect of current.effects) {
        if (!isVisibleObject(effect)) continue;
        hasVisibleEffect = true;
        stats.hasBlur ||= effect.type === "LAYER_BLUR" || effect.type === "BACKGROUND_BLUR";
      }
      if (hasVisibleEffect) stats.effectNodes++;
    }

    const fillColors = new Set<string>();
    const strokeColors = new Set<string>();
    const hasRasterFill = collectPaints(current.fills, fillColors);
    const hasRasterStroke = collectPaints(current.strokes, strokeColors);
    if (hasRasterFill || hasRasterStroke) stats.rasterNodes++;

    let contentColors = fillColors;
    if (current.type === "TEXT") {
      stats.textNodes++;
      stats.hasMissingFont ||= current.hasMissingFont === true;

      const characters = typeof current.characters === "string" ? current.characters : "";
      const trimmed = characters.trim();
      const remaining = maxTextChars - accumulatedTextLength;
      if ((trimmed && trimmed.length > remaining) || characters.length > maxTextChars) {
        warnTextTruncated();
      }
      if (trimmed) {
        const length = trimmed.length > remaining ? remaining : trimmed.length;
        if (length > 0) {
          text.push(trimmed.slice(0, length));
          accumulatedTextLength += length;
        }
      }

      const textColors = new Set<string>();
      const { getStyledTextSegments } = current;
      let usedSegments = false;
      if (typeof getStyledTextSegments === "function") {
        try {
          const fields = ["fontName", "fontSize", "fontWeight", "fills"];
          const segments = characters.length > 0
            ? getStyledTextSegments.call(current, fields, 0, Math.min(characters.length, maxTextChars))
            : getStyledTextSegments.call(current, fields);
          if (Array.isArray(segments) && segments.length > 0) {
            recordSegments(segments, fonts, textColors);
            usedSegments = true;
          }
        } catch {
          // Fall back to the node's font properties or range methods.
        }
      } else if (Array.isArray(current.styledTextSegments)) {
        const styledTextSegments = current.styledTextSegments;
        const limit = 200;
        if (styledTextSegments.length > limit) {
          warnTruncated("Styled text segments limit exceeded; segment iteration truncated.");
        }
        recordSegments(styledTextSegments, fonts, textColors, Math.min(styledTextSegments.length, limit));
        usedSegments = true;
      }

      if (!usedSegments && recordFontFallback(current, characters, fonts, maxFontFallbackChars)) {
        warnTruncated(`Font fallback iteration limit (${maxFontFallbackChars}) reached.`);
      }
      if (textColors.size > 0) contentColors = textColors;
    } else if (!hasRasterFill && typeof current.type === "string" && ATOM_VECTOR_TYPES.has(current.type)) {
      stats.vectorNodes++;
    }

    // Count a color once per node in each role.
    for (const role of [contentColors, strokeColors]) {
      for (const hex of role) colors.set(hex, (colors.get(hex) ?? 0) + 1);
    }

    if (Array.isArray(current.children)) {
      if (depth >= maxDepthLimit) {
        if (current.children.some(isVisibleObject)) {
          warnTruncated(`Subtree depth limit (${maxDepthLimit}) reached; deeper children skipped.`);
        }
      } else {
        stack.push(visibleNodes(current.children));
      }
    }
  }

  stats.hasEffects = stats.effectNodes > 0;
  stats.isTransparent = determineTransparency(rootNode, stats.isMasked);
  stats.warnings = warnings.size > 0 ? [...warnings] : undefined;
  return stats;
}

function* visibleNodes(nodes: readonly unknown[]): Generator<NodeProperties, void> {
  for (const node of nodes) {
    if (isVisibleObject(node)) yield node;
  }
}

// Extract FontUse array from SubtreeStats.
// Highest frequency first; ties broken deterministically by family name.
// Styles within each font are sorted alphabetically.
export function extractFontUses(stats: SubtreeStats, limit = 24): FontUse[] {
  const result: FontUse[] = [];
  const entries = Array.from(stats.fonts.values()).sort(
    (a, b) => b.uses - a.uses || a.family.localeCompare(b.family),
  );
  for (const entry of entries.slice(0, limit)) {
    result.push({
      family: entry.family,
      styles: Array.from(entry.styles).sort((a, b) => a.localeCompare(b)),
      weights: Array.from(entry.weights).sort((a, b) => a - b),
      sizes:
        entry.sizes.size > 0 ? Array.from(entry.sizes).sort((a, b) => a - b) : undefined,
      uses: entry.uses,
    });
  }
  return result;
}

// Extract distinct hex palette strings from SubtreeStats.
// Highest occurrence count first; ties broken deterministically by lowercase hex.
export function extractPalette(stats: SubtreeStats, limit = 8): string[] {
  return sortedColors(stats, limit).map(([hex]) => hex);
}

function sortedColors(stats: SubtreeStats, limit: number): [string, number][] {
  return [...stats.colors]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);
}

/** Share measures layer-occurrence frequency, regardless of pixel area. */
export function extractPaletteStats(stats: SubtreeStats, limit = 8): PaletteStat[] {
  let total = 0;
  for (const count of stats.colors.values()) total += count;
  return sortedColors(stats, limit).map(([hex, count]) => ({
    hex,
    count,
    share: total > 0 ? +(count / total).toFixed(2) : 0,
  }));
}

// Extract normalized and capped text content from SubtreeStats.
export function extractTextContent(
  stats: SubtreeStats,
  limit = 4000,
): { text: string; truncated: boolean } {
  const joined = stats.text.join(" ").replace(/\s+/g, " ").trim();
  const truncated = (stats.textTruncated === true) || joined.length > limit;
  const text = joined.length > limit ? joined.slice(0, limit) : joined;
  return { text, truncated };
}

// Extract frozen v1 TokensV1 object from SubtreeStats.
export function extractTokensV1(stats: SubtreeStats): TokensV1 {
  return makeTokensV1(extractFontUses(stats), extractPalette(stats), extractTextContent(stats).text);
}

function makeTokensV1(fonts: FontUse[], palette: string[], text: string): TokensV1 {
  return {
    fonts: fonts.map((font) => font.family),
    fontWeights: [...new Set(fonts.flatMap((font) => font.styles))],
    palette: [...palette],
    aggregatedText: text,
  };
}

// Extract element flags from SubtreeStats and dimensions.
export function extractElementFlags(
  stats: SubtreeStats,
  width: number,
  height: number,
  isTopLevel = false,
): ElementFlags {
  const longSide = Math.max(width, height);
  return {
    hasRaster: stats.rasterNodes > 0,
    hasEffects: stats.hasEffects || stats.effectNodes > 0,
    hasMissingFont: stats.hasMissingFont,
    isMasked: stats.isMasked,
    isTopLevel,
    isTransparent: stats.isTransparent,
    oversize: longSide > 4096,
  };
}

// Convenience wrapper for complete extraction.
export function collectSubtreeAnalysis(
  rootNode: unknown,
  width: number,
  height: number,
  isTopLevel = false,
  options?: AnalyzeSubtreeOptions,
): SubtreeAnalysis {
  const stats = analyzeSubtree(rootNode, options);
  const fonts = extractFontUses(stats);
  const paletteStats = extractPaletteStats(stats);
  const palette = paletteStats.map(({ hex }) => hex);
  const { text: textContent, truncated: textTruncated } = extractTextContent(stats);
  const tokensV1 = makeTokensV1(fonts, palette, textContent);
  const flags = extractElementFlags(stats, width, height, isTopLevel);

  const warnings = [
    ...(stats.warnings || []),
    ...(textTruncated && !stats.warnings?.some((w) => w.includes("Text"))
      ? ["Text content exceeded 4000 characters and was truncated."]
      : []),
  ];

  return {
    stats,
    tokens: {
      fonts,
      palette,
      paletteStats,
      textContent,
      textTruncated,
      tokensV1,
    },
    flags,
    truncated: stats.truncated || textTruncated,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}
