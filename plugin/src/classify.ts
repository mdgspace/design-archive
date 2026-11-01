// Rule-based element classification and category tag normalization.

import type { SubtreeStats } from "./stats";
import type { ElementFlags, ElementType } from "./types";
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

const LOGO_NAME = /\b(logos?|wordmarks?|logotypes?|marks?|brandmarks?)\b/i;
const ICON_NAME = /\b(icons?|glyphs?|symbols?)\b/i;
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
  "v1",
  "v2",
  "v3",
  "v4",
  "v5",
  "v6",
  "v7",
  "v8",
  "v9",
  "v10",
]);

// Determine whether a node is a whole-frame social post.
// Supports canvas-level artboards on PAGE as well as inside SECTION containers.
export function isSocialPostNode(
  n: { width: number; height: number; name?: string; parentType?: string; parent?: { type: string } | null },
  isTopLevel?: boolean,
): boolean {
  const isCanvasContainer =
    n.parentType !== undefined
      ? n.parentType === "PAGE" || n.parentType === "SECTION"
      : n.parent?.type === "PAGE" || n.parent?.type === "SECTION" || !n.parent;

  const isTop = isTopLevel !== undefined ? isTopLevel : isCanvasContainer;

  return isTop && matchesSocialPostSizeOrName(n);
}

// Rule-based element classifier using node type, name and subtree evidence.
// Explains classification reasons without fabricating numerical probabilities.
export function classifyElement(
  n: ClassifiableNode,
  stats: SubtreeStats,
  isTopLevel = false,
): ClassificationOutput {
  const name = n.name.toLowerCase();
  const long = Math.max(n.width, n.height);
  const hasText = stats.textNodes > 0;
  const vectorOnly = stats.vectorNodes > 0 && stats.rasterNodes === 0;

  const isCanvasTop =
    isTopLevel ||
    n.parentType === "PAGE" ||
    n.parentType === "SECTION" ||
    n.parent?.type === "PAGE" ||
    n.parent?.type === "SECTION";

  // 1. Social post check (top-level on PAGE or within canvas SECTION)
  if (isSocialPostNode(n, isCanvasTop)) {
    return {
      elementType: "social-post",
      classification: {
        reason: "social dimensions + top-level frame",
      },
    };
  }

  // 2. Component or instance root
  if (n.type === "COMPONENT" || n.type === "INSTANCE") {
    if (/\b(icon|glyph|symbol|mark)s?\b/i.test(name) && long <= 128) {
      return {
        elementType: "icon",
        classification: {
          reason: "component + icon name + <=128px",
        },
      };
    }
    if (LOGO_NAME.test(name)) {
      return {
        elementType: "logo",
        classification: {
          reason: "component + logo name",
        },
      };
    }
    return {
      elementType: "component",
      classification: {
        reason: `${n.type} root`,
      },
    };
  }

  // 3. Name matches for standard elements
  if (LOGO_NAME.test(name)) {
    return {
      elementType: "logo",
      classification: {
        reason: "logo name",
      },
    };
  }
  if (ICON_NAME.test(name)) {
    return {
      elementType: "icon",
      classification: {
        reason: "icon name",
      },
    };
  }
  if (ILLUSTRATION_NAME.test(name)) {
    return {
      elementType: "illustration",
      classification: {
        reason: "illustration name",
      },
    };
  }

  // 4. Vector-only heuristics by size
  if (!hasText && vectorOnly) {
    return long <= 256
      ? {
          elementType: "icon",
          classification: {
            reason: "vector-only + <=256px",
          },
        }
      : {
          elementType: "illustration",
          classification: {
            reason: "vector-only + >256px",
          },
        };
  }

  // 5. Raster dominant
  if (stats.rasterNodes > 0 && stats.vectorNodes < 5 && !hasText) {
    return {
      elementType: "image",
      classification: {
        reason: "raster-dominant",
      },
    };
  }

  // 6. UI-sized composite with text and shapes
  // Pure TEXT nodes or elements without shapes are never composite components
  if (
    n.type !== "TEXT" &&
    hasText &&
    stats.vectorNodes > 0 &&
    stats.vectorNodes <= 40 &&
    long <= 1024
  ) {
    return {
      elementType: "component",
      classification: {
        reason: "text + shapes, UI-sized",
      },
    };
  }

  // 7. Frame fallback (pure TEXT is never a frame)
  if (n.type !== "TEXT" && (n.type === "FRAME" || n.type === "SECTION" || isCanvasTop)) {
    return {
      elementType: "frame",
      classification: {
        reason: "artboard/frame fallback",
      },
    };
  }

  // 8. Default
  return {
    elementType: "unknown",
    classification: {
      reason: n.type === "TEXT" ? "pure text node" : "no rule matched",
    },
  };
}

// Compute mood descriptors from palette colors (luminance and saturation).
export function computePaletteMood(palette: string[]): string[] {
  if (!Array.isArray(palette) || palette.length === 0) {
    return [];
  }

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

    // Relative luminance
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    totalLum += lum;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;

    // HSL saturation
    const lightness = (max + min) / 2;
    const sat = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
    totalSat += sat;

    // Hue angle
    let hue = 0;
    if (delta > 0) {
      if (max === r) {
        hue = ((g - b) / delta) % 6;
      } else if (max === g) {
        hue = (b - r) / delta + 2;
      } else {
        hue = (r - g) / delta + 4;
      }
      hue = Math.round(hue * 60);
      if (hue < 0) hue += 360;
    }

    if (sat >= 0.15) {
      if (hue <= 80 || hue >= 330) {
        warmCount++;
      } else if (hue >= 90 && hue <= 275) {
        coolCount++;
      } else {
        // Purples (275-330): red-leaning purple counts towards warm
        if (hue > 300) warmCount++;
        else coolCount++;
      }
    }

    validColors++;
  }

  if (validColors === 0) return [];

  const avgLum = totalLum / validColors;
  const avgSat = totalSat / validColors;
  const moods: string[] = [];

  if (avgSat < 0.12) {
    moods.push("monochrome");
  }

  if (avgLum < 0.4) {
    moods.push("dark");
  } else if (avgLum > 0.65) {
    moods.push("light");
  }

  if (avgSat >= 0.12) {
    if (warmCount > 0 && warmCount >= coolCount) {
      moods.push("warm");
    } else if (coolCount > 0) {
      moods.push("cool");
    }
  }

  return moods;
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
  // Support CategoryTagsInput alternative property names
  stats?: Partial<SubtreeStats>;
  component?: {
    setName?: string | null;
    variantProperties?: Record<string, string> | null;
  } | null;
  pageName?: string | null;
  sectionName?: string | null;
  nodePath?: string[];
}

function normalizeTag(raw: string): string | null {
  const norm = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (/^[a-z0-9][a-z0-9-]*$/.test(norm)) {
    return norm;
  }
  return null;
}

// Generate normalized category tags (capped at 16, kebab-case, stopwords dropped).
export function extractCategoryTags(input: ExtractCategoryTagsInput): string[] {
  const tags = new Set<string>();

  const addTag = (raw: string) => {
    if (tags.size >= 16) return;
    const norm = normalizeTag(raw);
    if (norm && !tags.has(norm)) {
      tags.add(norm);
    }
  };

  const addTokens = (text: string) => {
    if (!text || tags.size >= 16) return;
    const tokens = text.split(/[/_\-\s,.:;=]+/);
    for (const token of tokens) {
      const lower = token.toLowerCase().trim();
      if (!lower) continue;
      if (STOPWORDS.has(lower)) continue;
      if (/^\d+$/.test(lower)) continue;
      if (/^v\d+$/.test(lower)) continue;
      addTag(lower);
    }
  };

  // 1. Element type
  if (input.elementType && input.elementType !== "unknown") {
    addTag(input.elementType);
  }

  // 2. Name tokens
  addTokens(input.name);

  // 3. Component set name and variant properties
  const compSetName = input.componentSetName ?? input.component?.setName;
  if (compSetName) {
    addTokens(compSetName);
  }

  const variants = input.variantProperties ?? input.component?.variantProperties;
  if (variants) {
    for (const [key, value] of Object.entries(variants)) {
      if (key && value) {
        addTag(`${key}-${value}`);
        addTag(value);
      }
    }
  }

  // 4. Page and section tokens
  if (Array.isArray(input.pageOrSectionNames)) {
    for (const p of input.pageOrSectionNames) {
      if (p) addTokens(p);
    }
  }
  if (input.pageName) addTokens(input.pageName);
  if (input.sectionName) addTokens(input.sectionName);
  if (Array.isArray(input.nodePath)) {
    for (const segment of input.nodePath) {
      if (segment) addTokens(segment);
    }
  }

  // 5. Content flags
  const flags = input.flags;
  const stats = input.stats;

  const hasText = flags?.hasText ?? (stats?.textNodes ?? 0) > 0;
  const vectorOnly =
    flags?.vectorOnly ??
    ((stats?.vectorNodes ?? 0) > 0 && (stats?.rasterNodes ?? 0) === 0);
  const hasRaster = flags?.hasRaster ?? (stats?.rasterNodes ?? 0) > 0;
  const isTransparent = flags?.isTransparent ?? stats?.isTransparent ?? false;
  const hasEffects =
    flags?.hasEffects ?? (stats?.hasEffects || (stats?.effectNodes ?? 0) > 0);

  if (hasText) addTag("has-text");
  if (vectorOnly) addTag("vector-only");
  if (hasRaster) addTag("raster");
  if (isTransparent) addTag("transparent");
  if (hasEffects) addTag("has-effects");

  // 6. Palette mood
  if (Array.isArray(input.palette) && input.palette.length > 0) {
    const moods = computePaletteMood(input.palette);
    for (const mood of moods) {
      addTag(mood);
    }
  }

  return Array.from(tags).slice(0, 16);
}
