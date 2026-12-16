// Rule-based element classification and category tag normalization.

import type { SubtreeStats } from "./stats";
import type { ElementType } from "./types";
import { matchesSocialPostSizeOrName } from "./social-post";

export interface ClassificationOutput {
  elementType: ElementType;
  classification: {
    reason: string;
    /** Best-effort 0..1; omitted for heuristic rules to avoid fake probability calibration. */
    confidence?: number;
  };
}

export interface ClassifiableNode {
  id?: string;
  name: string;
  type: string;
  width: number;
  height: number;
  parentType?: string;
  parent?: { type: string } | null;
}

export interface ExtractCategoryTagsInput {
  elementType: ElementType;
  name: string;
  componentSetName?: string | null;
  variantProperties?: Record<string, string> | null;
  pageOrSectionNames?: string[];
  flags?: {
    hasText?: boolean;
    vectorOnly?: boolean;
    hasRaster?: boolean;
    isTransparent?: boolean;
    hasEffects?: boolean;
  };
  palette?: string[];
  stats?: Partial<SubtreeStats>;
  component?: {
    setName?: string | null;
    variantProperties?: Record<string, string> | null;
  } | null;
  pageName?: string | null;
  sectionName?: string | null;
  nodePath?: string[];
}

const LOGO_NAME = /\b(logos?|wordmarks?|logotypes?|marks?|brandmarks?)\b/i;
const ICON_NAME = /\b(icons?|glyphs?|symbols?)\b/i;
const COMPONENT_ICON_NAME = /\b(icon|glyph|symbol|mark)s?\b/i;
const ILLUSTRATION_NAME = /\b(illustrations?|artworks?|scenes?|drawings?)\b/i;

const STOPWORDS = new Set([
  "frame",
  "frames",
  "group",
  "groups",
  "copy",
  "copies",
  "final",
  "page",
  "pages",
  "artboard",
  "artboards",
  "element",
  "elements",
  "archive",
  "archives",
  "asset",
  "assets",
]);

function isCanvasType(type?: string): boolean {
  return type === "PAGE" || type === "SECTION";
}

function makeClassification(elementType: ElementType, reason: string): ClassificationOutput {
  return { elementType, classification: { reason } };
}

/**
 * Determine whether a node is a whole-frame social post.
 * Supports canvas-level artboards on PAGE as well as inside SECTION containers.
 */
export function isSocialPostNode(
  n: { width: number; height: number; name?: string; parentType?: string; parent?: { type: string } | null },
  isTopLevel?: boolean,
): boolean {
  const isCanvasContainer =
    n.parentType !== undefined
      ? isCanvasType(n.parentType)
      : !n.parent || isCanvasType(n.parent.type);
  return (isTopLevel ?? isCanvasContainer) && matchesSocialPostSizeOrName(n);
}

/**
 * Rule-based element classifier using node type, name and subtree evidence.
 * Explains classification reasons without fabricating numerical probabilities.
 */
export function classifyElement(
  n: ClassifiableNode,
  stats: SubtreeStats,
  isTopLevel = false,
): ClassificationOutput {
  const { name } = n;
  const long = Math.max(n.width, n.height);
  const hasText = stats.textNodes > 0;
  const vectorOnly = stats.vectorNodes > 0 && stats.rasterNodes === 0;
  const isCanvasTop = isTopLevel || isCanvasType(n.parentType) || isCanvasType(n.parent?.type);

  if (isSocialPostNode(n, isCanvasTop)) {
    return makeClassification("social-post", "social dimensions + top-level frame");
  }

  if (n.type === "COMPONENT" || n.type === "INSTANCE") {
    if (COMPONENT_ICON_NAME.test(name) && long <= 128) {
      return makeClassification("icon", "component + icon name + <=128px");
    }
    if (LOGO_NAME.test(name)) {
      return makeClassification("logo", "component + logo name");
    }
    return makeClassification("component", `${n.type} root`);
  }

  if (LOGO_NAME.test(name)) return makeClassification("logo", "logo name");
  if (ICON_NAME.test(name)) return makeClassification("icon", "icon name");
  if (ILLUSTRATION_NAME.test(name)) return makeClassification("illustration", "illustration name");

  if (!hasText && vectorOnly) {
    return long <= 256
      ? makeClassification("icon", "vector-only + <=256px")
      : makeClassification("illustration", "vector-only + >256px");
  }

  if (stats.rasterNodes > 0 && stats.vectorNodes < 5 && !hasText) {
    return makeClassification("image", "raster-dominant");
  }

  // Pure TEXT nodes or elements without shapes are never composite components.
  if (n.type !== "TEXT" && hasText && stats.vectorNodes > 0 && stats.vectorNodes <= 40 && long <= 1024) {
    return makeClassification("component", "text + shapes, UI-sized");
  }

  if (n.type !== "TEXT" && (n.type === "FRAME" || n.type === "SECTION" || isCanvasTop)) {
    return makeClassification("frame", "artboard/frame fallback");
  }

  return makeClassification("unknown", n.type === "TEXT" ? "pure text node" : "no rule matched");
}

/** Compute mood descriptors from palette colors (luminance and saturation). */
export function computePaletteMood(palette: string[]): string[] {
  if (!Array.isArray(palette) || palette.length === 0) return [];

  let totalLum = 0;
  let totalSat = 0;
  let validColors = 0;
  let warmCount = 0;
  let coolCount = 0;

  for (const hex of palette) {
    const clean = hex.replace(/^#/, "");
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) continue;

    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;

    totalLum += 0.2126 * r + 0.7152 * g + 0.0722 * b;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    const lightness = (max + min) / 2;
    const sat = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
    totalSat += sat;

    if (sat >= 0.15) {
      let hue = 0;
      if (delta > 0) {
        const raw =
          max === r
            ? ((g - b) / delta) % 6
            : max === g
              ? (b - r) / delta + 2
              : (r - g) / delta + 4;
        hue = Math.round(raw * 60);
        if (hue < 0) hue += 360;
      }
      if (hue <= 80 || hue > 300) warmCount++;
      else coolCount++;
    }

    validColors++;
  }

  if (validColors === 0) return [];

  const avgLum = totalLum / validColors;
  const avgSat = totalSat / validColors;
  const moods: string[] = [];

  if (avgSat < 0.12) moods.push("monochrome");

  if (avgLum < 0.4) moods.push("dark");
  else if (avgLum > 0.65) moods.push("light");

  if (avgSat >= 0.12) {
    if (warmCount > 0 && warmCount >= coolCount) moods.push("warm");
    else if (coolCount > 0) moods.push("cool");
  }

  return moods;
}

/** Generate normalized category tags (capped at 16, kebab-case, stopwords dropped). */
export function extractCategoryTags(input: ExtractCategoryTagsInput): string[] {
  const tags = new Set<string>();

  const addTag = (raw: string) => {
    if (tags.size >= 16) return;
    const norm = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (/^[a-z0-9][a-z0-9-]*$/.test(norm)) {
      tags.add(norm);
    }
  };

  const addTokens = (text: string) => {
    if (!text || tags.size >= 16) return;
    for (const token of text.split(/[/_\-\s,.:;=]+/)) {
      const lower = token.toLowerCase().trim();
      if (!lower || STOPWORDS.has(lower) || /^(?:\d+|v\d+)$/.test(lower)) continue;
      addTag(lower);
    }
  };

  if (input.elementType && input.elementType !== "unknown") {
    addTag(input.elementType);
  }

  addTokens(input.name);

  const compSetName = input.componentSetName ?? input.component?.setName;
  if (compSetName) addTokens(compSetName);

  const variants = input.variantProperties ?? input.component?.variantProperties;
  if (variants) {
    for (const [key, value] of Object.entries(variants)) {
      if (key && value) {
        addTag(`${key}-${value}`);
        addTag(value);
      }
    }
  }

  const contextTexts = [
    ...(Array.isArray(input.pageOrSectionNames) ? input.pageOrSectionNames : []),
    input.pageName,
    input.sectionName,
    ...(Array.isArray(input.nodePath) ? input.nodePath : []),
  ];
  for (const text of contextTexts) {
    if (text) addTokens(text);
  }

  const { flags, stats } = input;
  const hasText = flags?.hasText ?? (stats?.textNodes ?? 0) > 0;
  const vectorOnly =
    flags?.vectorOnly ?? ((stats?.vectorNodes ?? 0) > 0 && (stats?.rasterNodes ?? 0) === 0);
  const hasRaster = flags?.hasRaster ?? (stats?.rasterNodes ?? 0) > 0;
  const isTransparent = flags?.isTransparent ?? stats?.isTransparent ?? false;
  const hasEffects = flags?.hasEffects ?? (stats?.hasEffects || (stats?.effectNodes ?? 0) > 0);

  if (hasText) addTag("has-text");
  if (vectorOnly) addTag("vector-only");
  if (hasRaster) addTag("raster");
  if (isTransparent) addTag("transparent");
  if (hasEffects) addTag("has-effects");

  if (Array.isArray(input.palette) && input.palette.length > 0) {
    for (const mood of computePaletteMood(input.palette)) {
      addTag(mood);
    }
  }

  return Array.from(tags);
}
