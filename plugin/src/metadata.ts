// Canonical schema v3 metadata builder and projections.
// Implements canonical schema v3, additive v1 projections, and snake_case pipeline.

import { SCHEMA_VERSION, PLUGIN_VERSION } from "./version";
import type {
  ArchiveStatus,
  AssetFiles,
  Classification,
  ComponentRef,
  Decision,
  Dimensions,
  ElementFlags,
  ElementSource,
  ElementV3,
  Envelope,
  ExportReport,
  FontUse,
  Granularity,
  IndexDocument,
  PaletteStat,
  Renders,
  Scope,
  TokensV1,
  UserRef,
  Warning,
} from "./types";
import { extractCategoryTags } from "./classify";
import {
  extractElementFlags,
  extractFontUses,
  extractPalette,
  extractPaletteStats,
  extractTextContent,
  extractTokensV1,
  type SubtreeStats,
} from "./stats";
import { toClientElementId, decodeClientElementId } from "./utils";

export { toClientElementId, decodeClientElementId };

export interface BuildElementInput {
  id: string;
  clientElementId?: string;
  name: string;
  nodeType: string;
  width: number;
  height: number;
  boundingBox: { x: number; y: number; width: number; height: number };
  pageName: string;
  fileKey: string | null;
  fileName: string;
  creator: UserRef | null;
  source: ElementSource;
  decision: Decision;
  stats: SubtreeStats;
  classification: {
    elementType: ElementV3["elementType"];
    classification: Classification;
  };
  renders: Renders;
  assetFiles: AssetFiles;
  contentHash: string;
  component?: ComponentRef | null;
  nodePath?: string[];
  nodePathIds?: string[];
  archiveStatus?: ArchiveStatus;
  exportedAt?: string;
  extraWarnings?: Warning[];
  isTopLevel?: boolean;
  flagsUncertain?: boolean;
}

export interface BuildEnvelopeInput {
  batchId?: string;
  fileKey: string | null;
  fileKeySource?: string;
  fileName: string;
  pluginVersion?: string;
  exportedAt?: string;
  exportedBy: UserRef | null;
  scope: Scope;
  granularity: Granularity;
  elements: ElementV3[];
  warnings?: Warning[];
  exportReport?: ExportReport;
}

export interface LegacyArtboardV1 {
  id: string;
  name: string;
  dimensions: Dimensions;
  tokens: TokensV1;
  deepLink: string | null;
}

export interface LegacyEnvelopeV1 {
  fileName: string;
  fileKey?: string | null;
  exportedBy: UserRef | null;
  exportedAt: string;
  artboardCount: number;
  artboards: LegacyArtboardV1[];
}

export interface LegacySnakeCaseArtboard {
  id: string;
  name: string;
  dimensions: {
    width: number;
    height: number;
  };
  typography: {
    fonts: string[];
    text: string;
  };
  palette: string[];
  deep_link: string | null;
}

export interface LegacySnakeCaseEnvelope {
  file_name: string;
  file_key?: string | null;
  exported_at: string;
  exported_by?: UserRef | null;
  artboard_count: number;
  artboards: LegacySnakeCaseArtboard[];
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

const REQUIRED_ELEMENT_FIELDS = [
  "id",
  "clientElementId",
  "name",
  "elementType",
  "classification",
  "categoryTags",
  "dimensions",
  "renders",
  "fonts",
  "palette",
  "textContent",
  "textTruncated",
  "tokens",
  "nodeType",
  "nodePath",
  "nodePathIds",
  "deepLink",
  "pageName",
  "fileKey",
  "creator",
  "exportedAt",
  "contentHash",
  "contentHashScope",
  "assetFiles",
  "flags",
  "source",
  "decision",
  "boundingBox",
  "archiveStatus",
  "warnings",
] as const;

/** Construct canonical deep link per plan §15.2. */
export function buildDeepLink(
  fileKey: string | null,
  fileName: string,
  nodeId: string,
): string | null {
  const key = fileKey?.trim();
  if (!key) return null;
  const slug = encodeURIComponent(fileName.trim().replace(/\s+/g, "-").toLowerCase());
  const nodeParam = encodeURIComponent(nodeId.replace(/:/g, "-"));
  return `https://www.figma.com/design/${encodeURIComponent(key)}/${slug}?node-id=${nodeParam}`;
}

/** Parse file key from a user-provided Figma file/design URL per plan §15.3. */
export function parseFileKey(url: string): string | null {
  return url.match(/figma\.com\/(?:design|file)\/([A-Za-z0-9]+)/)?.[1] ?? null;
}

function statsWarningCode(message: string): string {
  if (/subtree|node.*limit/i.test(message)) return "stats_subtree_truncated";
  if (/font.*fallback/i.test(message)) return "stats_font_fallback_truncated";
  if (/text/i.test(message)) return "text_truncated";
  return "stats_warning";
}

/** Build a canonical ElementV3 object conforming to Schema Version 3. */
export function buildElementV3(input: BuildElementInput): ElementV3 {
  const w = Math.max(1, Math.round(input.width));
  const h = Math.max(1, Math.round(input.height));
  const dimensions: Dimensions = { width: w, height: h, aspectRatio: +(w / h).toFixed(3) };

  const fonts: FontUse[] = extractFontUses(input.stats, 24);
  const palette: string[] = extractPalette(input.stats, 8);
  const paletteStats: PaletteStat[] = extractPaletteStats(input.stats, 8);
  const { text: textContent, truncated: textTruncated } = extractTextContent(input.stats, 4000);
  const tokens: TokensV1 = extractTokensV1(input.stats);
  const flags: ElementFlags = extractElementFlags(input.stats, w, h, input.isTopLevel ?? false);

  const isUncertain = Boolean(
    input.flagsUncertain ||
      input.stats.truncated ||
      (input.stats as unknown as { uncertain?: boolean }).uncertain,
  );
  if (isUncertain) flags.uncertain = true;

  const categoryTags = extractCategoryTags({
    elementType: input.classification.elementType,
    name: input.name,
    componentSetName: input.component?.setName,
    variantProperties: input.component?.variantProperties,
    pageOrSectionNames: [input.pageName, ...(input.nodePath || [])],
    flags: {
      hasText: input.stats.textNodes > 0,
      vectorOnly: input.stats.vectorNodes > 0 && input.stats.rasterNodes === 0,
      hasRaster: flags.hasRaster,
      isTransparent: flags.isTransparent,
      hasEffects: flags.hasEffects,
    },
    palette,
  });

  const warnings: Warning[] = [];
  if (flags.oversize) {
    warnings.push({
      code: "oversize_element",
      message: `Element dimensions (${w}×${h}) exceed 4096px threshold; clamped scale applied.`,
    });
  }

  if (textTruncated) {
    const rawTextLength = (input.stats.text || []).join(" ").replace(/\s+/g, " ").trim().length;
    const hasTextLimitWarning = input.stats.warnings?.some((msg) =>
      /text.*limit|text.*truncat/i.test(msg),
    );
    if (rawTextLength > 4000 || hasTextLimitWarning) {
      warnings.push({
        code: "text_truncated",
        message: "Text content exceeded 4000 characters and was truncated.",
      });
    }
  }

  if (flags.hasMissingFont) {
    warnings.push({
      code: "missing_font",
      message: "One or more text layers reference fonts not available in the runtime.",
    });
  }

  if (isUncertain) {
    warnings.push({
      code: "bounded_stats_uncertain",
      message:
        "Subtree statistics and flags are bounded by single-pass traversal and may contain heuristic or uncertain values.",
    });
  }

  for (const msg of input.stats.warnings ?? []) {
    if (typeof msg !== "string" || !msg.trim()) continue;
    if (/text.*limit|text.*truncat/i.test(msg) && warnings.some((e) => e.code === "text_truncated")) {
      continue;
    }
    if (!warnings.some((e) => e.message === msg)) {
      warnings.push({ code: statsWarningCode(msg), message: msg });
    }
  }

  for (const ew of input.extraWarnings ?? []) {
    if (!warnings.some((e) => e.code === ew.code && e.message === ew.message)) {
      warnings.push(ew);
    }
  }

  const { x, y, width, height } = input.boundingBox;

  return {
    id: input.id,
    clientElementId: input.clientElementId || toClientElementId(input.id),
    name: input.name,
    elementType: input.classification.elementType,
    classification: input.classification.classification,
    categoryTags,
    dimensions,
    renders: input.renders,
    fonts,
    palette,
    paletteStats,
    textContent,
    textTruncated,
    tokens,
    nodeType: input.nodeType,
    nodePath: input.nodePath || [input.pageName, input.name],
    nodePathIds: input.nodePathIds || [input.id],
    component: input.component ?? null,
    deepLink: buildDeepLink(input.fileKey, input.fileName, input.id),
    pageName: input.pageName,
    fileKey: input.fileKey,
    creator: input.creator,
    exportedAt: input.exportedAt || new Date().toISOString(),
    contentHash: input.contentHash,
    contentHashScope: "png_1x",
    assetFiles: input.assetFiles,
    flags,
    source: input.source,
    decision: input.decision,
    boundingBox: {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    },
    archiveStatus: input.archiveStatus || "new",
    warnings,
  };
}

function createBatchId(): string {
  const rand = Math.random().toString(36).slice(2, 10).toUpperCase();
  return `btc_${Date.now().toString(36).toUpperCase()}${rand}`;
}

/** Build canonical batch Envelope object conforming to Schema Version 3. */
export function buildEnvelope(input: BuildEnvelopeInput): Envelope {
  return {
    schemaVersion: SCHEMA_VERSION,
    batchId: input.batchId || createBatchId(),
    fileKey: input.fileKey,
    fileKeySource: input.fileKeySource || (input.fileKey ? "figma.fileKey" : "unknown"),
    fileName: input.fileName,
    pluginVersion: input.pluginVersion || PLUGIN_VERSION,
    exportedAt: input.exportedAt || new Date().toISOString(),
    exportedBy: input.exportedBy,
    scope: input.scope,
    granularity: input.granularity,
    elementCount: input.elements.length,
    warnings: input.warnings || [],
    elements: input.elements,
    ...(input.exportReport ? { exportReport: input.exportReport } : {}),
  };
}

/** Project ElementV3 to the frozen v1 artboard shape (§5.6). */
export function toLegacyV1(e: ElementV3): LegacyArtboardV1 {
  return {
    id: e.id,
    name: e.name,
    dimensions: e.dimensions,
    tokens: e.tokens,
    deepLink: e.deepLink,
  };
}

/** Project Envelope to the v1 envelope shape used in legacy consumers. */
export function toLegacyV1Envelope(envelope: Envelope): LegacyEnvelopeV1 {
  return {
    fileName: envelope.fileName,
    fileKey: envelope.fileKey,
    exportedBy: envelope.exportedBy,
    exportedAt: envelope.exportedAt,
    artboardCount: envelope.elementCount,
    artboards: envelope.elements.map(toLegacyV1),
  };
}

/** Project Envelope to the legacy snake_case format (the_scare_co_search_ready.json). */
export function toSnakeCase(envelope: Envelope): LegacySnakeCaseEnvelope {
  return {
    file_name: envelope.fileName,
    file_key: envelope.fileKey,
    exported_at: envelope.exportedAt,
    exported_by: envelope.exportedBy,
    artboard_count: envelope.elementCount,
    artboards: envelope.elements.map((e) => ({
      id: e.id,
      name: e.name,
      dimensions: { width: e.dimensions.width, height: e.dimensions.height },
      typography: {
        fonts: e.fonts.map((f) => `${f.family} ${f.styles[0] || "Regular"}`.trim()),
        text: e.textContent,
      },
      palette: e.palette,
      deep_link: e.deepLink,
    })),
  };
}

/**
 * Project a canonical ElementV3 into a lean indexing document.
 * Omits creator PII, operational state, and export payloads; performs no embedding inference.
 */
export function toIndexDocument(
  element: ElementV3,
  context?: { fileName?: string },
): IndexDocument {
  return {
    id: element.id,
    clientElementId: element.clientElementId,
    name: element.name,
    elementType: element.elementType,
    categoryTags: [...element.categoryTags],
    dimensions: { ...element.dimensions },
    textContent: element.textContent,
    textTruncated: element.textTruncated,
    palette: [...element.palette],
    fonts: Array.from(new Set(element.fonts.map((f) => f.family).filter(Boolean))),
    pageName: element.pageName,
    fileName: context?.fileName ?? "",
    fileKey: element.fileKey,
    deepLink: element.deepLink,
    contentHash: element.contentHash,
    componentSetName: element.component?.setName ?? null,
  };
}

/** Validate an element object against Schema Version 3 rules. */
export function validateElementV3(data: unknown): ValidationResult {
  if (!data || typeof data !== "object") {
    return { valid: false, errors: ["element must be a non-null object"] };
  }

  const errors: string[] = [];
  const el = data as Record<string, unknown>;

  for (const field of REQUIRED_ELEMENT_FIELDS) {
    if (el[field] === undefined) errors.push(`missing required field: ${field}`);
  }

  if (typeof el.id !== "string" || !el.id.trim()) {
    errors.push("id must be an opaque non-empty string");
  }

  if (typeof el.clientElementId !== "string" || !/^[a-zA-Z0-9_]+$/.test(el.clientElementId)) {
    errors.push(`clientElementId "${el.clientElementId}" does not match pattern ^[a-zA-Z0-9_]+$`);
  }

  if (el.dimensions && typeof el.dimensions === "object") {
    const { width, height } = el.dimensions as Dimensions;
    if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) {
      errors.push("dimensions width and height must be positive numbers");
    }
  }

  if (el.renders && typeof el.renders === "object") {
    const r = el.renders as Record<string, unknown>;
    if (!r.png1x || typeof r.png1x !== "object") {
      errors.push("renders must contain png1x render info");
    }
  }

  if (el.assetFiles && typeof el.assetFiles === "object") {
    const af = el.assetFiles as Record<string, unknown>;
    if (!af.png1x || typeof af.png1x !== "object") {
      errors.push("assetFiles must contain png1x file info");
    }
    for (const [kind, info] of Object.entries(af)) {
      const status = info && typeof info === "object" ? (info as { status?: string }).status : undefined;
      if (status !== undefined && status !== "ok" && status !== "skipped" && status !== "failed") {
        errors.push(`asset ${kind} status must be "ok", "skipped", or "failed", got "${status}"`);
      }
    }
  }

  if (typeof el.contentHash === "string" && !/^sha256:[a-f0-9]{64}$/.test(el.contentHash)) {
    errors.push(`contentHash "${el.contentHash}" does not match pattern ^sha256:[a-f0-9]{64}$`);
  }

  if (el.contentHashScope !== "png_1x") {
    errors.push('contentHashScope must be "png_1x"');
  }

  const checkStringArray = (
    arr: unknown,
    max: number,
    pattern: RegExp,
    overMsg: string,
    itemMsg: (v: unknown) => string,
  ) => {
    if (!Array.isArray(arr)) return;
    if (arr.length > max) errors.push(overMsg);
    for (const item of arr) {
      if (typeof item !== "string" || !pattern.test(item)) errors.push(itemMsg(item));
    }
  };

  checkStringArray(
    el.categoryTags,
    16,
    /^[a-z0-9][a-z0-9-]*$/,
    `categoryTags exceeds 16 items (${Array.isArray(el.categoryTags) ? el.categoryTags.length : 0})`,
    (tag) => `invalid categoryTag format: "${tag}"`,
  );

  checkStringArray(
    el.palette,
    8,
    /^#[0-9A-Fa-f]{6}$/,
    `palette exceeds 8 colors (${Array.isArray(el.palette) ? el.palette.length : 0})`,
    (color) => `invalid palette color: "${color}"`,
  );

  if (typeof el.textContent === "string" && el.textContent.length > 4000) {
    errors.push(`textContent exceeds 4000 chars (${el.textContent.length})`);
  }

  return { valid: errors.length === 0, errors };
}
