// dez-Archive PNG & SVG Export Engine.
// Implements PNG clamp/upscale rules, SVG fallback ladder, filename slugging,
// and per-element failure isolation.

import { sha256Hex, contentHash } from "./hash";
import { toClientElementId } from "./utils";
import type { SubtreeStats } from "./stats";
import type {
  AssetFiles,
  AssetFileInfo,
  AssetKind,
  AssetStatus,
  ElementType,
  RenderInfo,
  Renders,
  Warning,
} from "./types";

export const MAX_SIDE = 4096;
export const MAX_PIXELS = 16_000_000;
export const MIN_LONG_SIDE_2X = 256;
export const MAX_SVG_BYTES = 1_000_000;
export const MAX_SVG_RASTER_BYTES = 300_000;
export const DEFAULT_EXPORT_TIMEOUT_MS = 20_000;

export type ExportConstraint =
  | { type: "SCALE"; value: number }
  | { type: "WIDTH"; value: number }
  | { type: "HEIGHT"; value: number };

export interface PngPlan {
  constraint: ExportConstraint;
  width: number;
  height: number;
  scale: number;
}

/**
 * Attempt to parse PNG width and height from the IHDR chunk.
 * Uses plain byte inspection (no TextDecoder).
 * Returns null if the buffer is not a valid PNG with an IHDR chunk.
 */
export function parsePngDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (!bytes || bytes.length < 24) return null;
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  // IHDR chunk type at offset 12: 'I', 'H', 'D', 'R' (0x49, 0x48, 0x44, 0x52)
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width =
    ((bytes[16] << 24) |
      (bytes[17] << 16) |
      (bytes[18] << 8) |
      bytes[19]) >>>
    0;
  const height =
    ((bytes[20] << 24) |
      (bytes[21] << 16) |
      (bytes[22] << 8) |
      bytes[23]) >>>
    0;
  if (width > 0 && height > 0) {
    return { width, height };
  }
  return null;
}

/**
 * Plan PNG export resolution and scaling constraints per §4.2.
 * - Guarantees >= 256px long side for 2x on small icons/elements.
 * - Clamps scales to never exceed 4096px side or 16MP area.
 * - Rejects non-positive or invalid dimensions.
 * - Operates accurately on fractional sizes without premature rounding.
 */
export function planPng(
  node: { width: number; height: number },
  target: 1 | 2,
): PngPlan {
  const w = node.width;
  const h = node.height;

  if (
    typeof w !== "number" ||
    typeof h !== "number" ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    throw new Error(
      `Invalid node dimensions: width (${w}) and height (${h}) must be positive numbers`,
    );
  }

  const long = Math.max(w, h);

  // Small elements: guarantee 256 px long side instead of literal 2x
  if (target === 2 && long < MIN_LONG_SIDE_2X / 2) {
    const value = MIN_LONG_SIDE_2X;
    const constraint: ExportConstraint =
      w >= h ? { type: "WIDTH", value } : { type: "HEIGHT", value };
    const scale = +(value / long).toFixed(3);
    const scaledW = w >= h ? value : Math.max(1, Math.round(w * (value / long)));
    const scaledH = h > w ? value : Math.max(1, Math.round(h * (value / long)));
    return {
      constraint,
      width: scaledW,
      height: scaledH,
      scale,
    };
  }

  // Never exceed Figma's side/pixel ceilings
  let scale: number = target;
  scale = Math.min(scale, MAX_SIDE / long);
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (w * h)));
  scale = +scale.toFixed(3);

  return {
    constraint: { type: "SCALE", value: scale },
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    scale,
  };
}

/** Sanitize and slugify layer names for stable filenames (§4.6). */
export function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "element"
  );
}

/** Generate deterministic, collision-resistant asset filenames (§4.6). */
export function getAssetFilenames(
  name: string,
  id: string,
): { png1x: string; png2x: string; svg: string } {
  const transportId = toClientElementId(id);
  const base = `${slug(name)}_${transportId}`;
  return {
    png1x: `${base}_1x.png`,
    png2x: `${base}_2x.png`,
    svg: `${base}.svg`,
  };
}

/**
 * Scan bytes for embedded base64 data images (e.g. `data:image/...`) without
 * full UTF-8 decoding and check if it exceeds thresholdBytes (§4.4 Step 6).
 */
export function hasRasterHeavyBase64(
  bytes: Uint8Array,
  thresholdBytes = MAX_SVG_RASTER_BYTES,
): boolean {
  // "data:image/" in ASCII
  const pattern = [100, 97, 116, 97, 58, 105, 109, 97, 103, 101, 47];
  let totalRasterBytes = 0;
  const len = bytes.length;
  const patLen = pattern.length;

  for (let i = 0; i < len - patLen; i++) {
    let match = true;
    for (let j = 0; j < patLen; j++) {
      if (bytes[i + j] !== pattern[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      // Find end of base64 sequence (usually closing quote `"` or `'` or `)` or whitespace)
      let end = i + patLen;
      while (
        end < len &&
        bytes[end] !== 34 && // '"'
        bytes[end] !== 39 && // "'"
        bytes[end] !== 41 && // ')'
        bytes[end] > 32 // space or control char
      ) {
        end++;
      }
      totalRasterBytes += end - i;
      if (totalRasterBytes > thresholdBytes) {
        return true;
      }
      i = end;
    }
  }

  return false;
}

export interface ExportableNode {
  id: string;
  name: string;
  width: number;
  height: number;
  exportAsync: (settings: unknown) => Promise<Uint8Array>;
}

export interface SvgLadderResult {
  status: AssetStatus;
  reason: string | null;
  bytes?: Uint8Array;
  warnings: Warning[];
}

/** Wrap an async call with a timeout. */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  errorMessage = "timeout",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(errorMessage)), ms);
    const unrefTimer = timer as unknown as { unref?: () => void };
    if (typeof unrefTimer?.unref === "function") {
      unrefTimer.unref();
    }
  });
  return Promise.race([
    promise.finally(() => {
      clearTimeout(timer);
    }),
    timeoutPromise,
  ]);
}

/**
 * Execute the SVG fallback ladder per §4.4.
 * Returns status, reason, bytes (if ok), and any non-fatal warnings.
 */
export async function executeSvgLadder(
  node: ExportableNode,
  elementType: ElementType,
  stats: SubtreeStats,
  timeoutMs = DEFAULT_EXPORT_TIMEOUT_MS,
): Promise<SvgLadderResult> {
  const warnings: Warning[] = [];

  // Step 1: elementType is social-post, image, or frame
  if (
    elementType === "social-post" ||
    elementType === "image" ||
    elementType === "frame"
  ) {
    return { status: "skipped", reason: "not_applicable", warnings };
  }

  // Step 2: complex effects, blur, or heavy rasters
  if (
    stats.nodeCount > 3000 ||
    stats.hasBlur ||
    stats.rasterNodes > 20
  ) {
    return { status: "skipped", reason: "complex_effects", warnings };
  }

  // Step 3 & Step 4: Export with svgOutlineText, retry once without if font throws
  let svgBytes: Uint8Array | null = null;
  try {
    svgBytes = await withTimeout(
      node.exportAsync({
        format: "SVG",
        svgOutlineText: true,
        svgIdAttribute: false,
        svgSimplifyStroke: true,
      }),
      timeoutMs,
      "timeout",
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (/timeout/i.test(message)) {
      return { status: "failed", reason: "timeout", warnings };
    }

    // Step 4: Check if font-related and retry once with svgOutlineText: false
    if (/text|font/i.test(message)) {
      try {
        svgBytes = await withTimeout(
          node.exportAsync({
            format: "SVG",
            svgOutlineText: false,
            svgIdAttribute: false,
            svgSimplifyStroke: true,
          }),
          timeoutMs,
          "timeout",
        );
        warnings.push({
          code: "svg_font_outline_fallback",
          message: "SVG exported without text outlines due to font issue",
        });
      } catch (retryErr: unknown) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        if (/timeout/i.test(retryMsg)) {
          return { status: "failed", reason: "timeout", warnings };
        }
        return { status: "failed", reason: retryMsg, warnings };
      }
    } else {
      // Step 7: other throw
      return { status: "failed", reason: message, warnings };
    }
  }

  if (!svgBytes) {
    return { status: "failed", reason: "empty_output", warnings };
  }

  // Step 5: Size > 1,000,000 bytes
  if (svgBytes.byteLength > MAX_SVG_BYTES) {
    return { status: "skipped", reason: "too_large", warnings };
  }

  // Step 6: Contains more than 300 KB base64 raster
  if (hasRasterHeavyBase64(svgBytes, MAX_SVG_RASTER_BYTES)) {
    return { status: "skipped", reason: "raster_heavy", warnings };
  }

  return {
    status: "ok",
    reason: null,
    bytes: svgBytes,
    warnings,
  };
}

export interface ExportedAsset {
  kind: AssetKind;
  bytes: Uint8Array;
  filename: string;
  mime: string;
  sha256: string;
  render: RenderInfo;
  status: AssetStatus;
  reason?: string | null;
}

export interface ElementExportResult {
  id: string;
  png1x: ExportedAsset;
  png2x?: ExportedAsset;
  svg?: {
    filename: string;
    mime: string;
    bytes?: Uint8Array;
    sha256?: string;
    render?: RenderInfo;
    status: AssetStatus;
    reason?: string | null;
  };
  renders: Renders;
  assetFiles: AssetFiles;
  contentHash: string;
  warnings: Warning[];
}

export interface ElementExportOptions {
  includePng2x?: boolean;
  includeSvg?: boolean;
  elementType: ElementType;
  stats: SubtreeStats;
  timeoutMs?: number;
}

/**
 * Export a single element (PNG 1x, PNG 2x, SVG) with full failure isolation (§4.5).
 */
export async function exportElement(
  node: ExportableNode,
  options: ElementExportOptions,
): Promise<ElementExportResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS;
  const warnings: Warning[] = [];
  const filenames = getAssetFilenames(node.name, node.id);

  // 1. Plan & Export PNG 1x
  const plan1x = planPng(node, 1);
  const png1xBytes = await withTimeout(
    node.exportAsync({
      format: "PNG",
      constraint: plan1x.constraint,
    }),
    timeoutMs,
    "png1x_timeout",
  );
  const actualDims1x = parsePngDimensions(png1xBytes);
  if (!actualDims1x) throw new Error("Invalid PNG 1x bytes: missing valid PNG IHDR dimensions");
  const png1xHash = sha256Hex(png1xBytes);
  const png1xAsset: ExportedAsset = {
    kind: "png1x",
    bytes: png1xBytes,
    filename: filenames.png1x,
    mime: "image/png",
    sha256: png1xHash,
    render: {
      width: actualDims1x.width,
      height: actualDims1x.height,
      scale: plan1x.scale,
    },
    status: "ok",
  };

  // 2. Plan & Export PNG 2x (strictly optional; no fake bytes or entry when disabled)
  let png2xAsset: ExportedAsset | undefined;
  if (options.includePng2x !== false) {
    const plan2x = planPng(node, 2);
    let png2xBytes: Uint8Array | undefined;
    try {
      png2xBytes = await withTimeout(
        node.exportAsync({
          format: "PNG",
          constraint: plan2x.constraint,
        }),
        timeoutMs,
        "png2x_timeout",
      );
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      warnings.push({ code: "png2x_failed", message: `PNG 2x render failed: ${reason}` });
    }
    if (png2xBytes) {
      const actualDims2x = parsePngDimensions(png2xBytes);
      if (!actualDims2x) {
        warnings.push({
          code: "png2x_failed",
          message:
            "PNG 2x render failed: Invalid PNG 2x bytes: missing valid PNG IHDR dimensions",
        });
      } else {
        const png2xHash = sha256Hex(png2xBytes);
        png2xAsset = {
          kind: "png2x",
          bytes: png2xBytes,
          filename: filenames.png2x,
          mime: "image/png",
          sha256: png2xHash,
          render: {
            width: actualDims2x.width,
            height: actualDims2x.height,
            scale: plan2x.scale,
          },
          status: "ok",
        };
      }
    }
  }

  // 3. SVG fallback ladder
  let svgAsset: ElementExportResult["svg"] | undefined;
  if (options.includeSvg !== false) {
    const svgResult = await executeSvgLadder(
      node,
      options.elementType,
      options.stats,
      timeoutMs,
    );
    warnings.push(...svgResult.warnings);

    if (svgResult.status === "ok" && svgResult.bytes) {
      const svgHash = sha256Hex(svgResult.bytes);
      svgAsset = {
        filename: filenames.svg,
        mime: "image/svg+xml",
        bytes: svgResult.bytes,
        sha256: svgHash,
        render: {
          width: Math.max(1, Math.round(node.width)),
          height: Math.max(1, Math.round(node.height)),
          scale: 1, // SVG is always 1x (plan §4.3)
        },
        status: "ok",
        reason: null,
      };
    } else {
      svgAsset = {
        filename: filenames.svg,
        mime: "image/svg+xml",
        status: svgResult.status,
        reason: svgResult.reason,
      };
    }
  }

  const renders: Renders = {
    png1x: png1xAsset.render,
  };
  if (png2xAsset) {
    renders.png2x = png2xAsset.render;
  }
  if (svgAsset && svgAsset.render) {
    renders.svg = svgAsset.render;
  }

  const assetFiles: AssetFiles = {
    png1x: {
      filename: png1xAsset.filename,
      mime: png1xAsset.mime,
      bytes: png1xAsset.bytes.byteLength,
      sha256: png1xAsset.sha256,
      status: "ok",
    },
  };

  if (png2xAsset) {
    assetFiles.png2x = {
      filename: png2xAsset.filename,
      mime: png2xAsset.mime,
      bytes: png2xAsset.bytes.byteLength,
      sha256: png2xAsset.sha256,
      status: "ok",
    };
  }

  if (svgAsset) {
    const fileInfo: AssetFileInfo = {
      filename: svgAsset.filename,
      mime: svgAsset.mime,
      status: svgAsset.status,
      reason: svgAsset.reason,
    };
    if (svgAsset.bytes && svgAsset.sha256) {
      fileInfo.bytes = svgAsset.bytes.byteLength;
      fileInfo.sha256 = svgAsset.sha256;
    }
    assetFiles.svg = fileInfo;
  }

  return {
    id: node.id,
    png1x: png1xAsset,
    png2x: png2xAsset,
    svg: svgAsset,
    renders,
    assetFiles,
    contentHash: contentHash(png1xBytes),
    warnings,
  };
}
