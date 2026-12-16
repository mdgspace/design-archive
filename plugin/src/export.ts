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

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR_TAG = [0x49, 0x48, 0x44, 0x52];
const DATA_IMAGE_BYTES = [100, 97, 116, 97, 58, 105, 109, 97, 103, 101, 47]; // "data:image/"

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

/** Parse PNG width and height from the IHDR chunk without TextDecoder. */
export function parsePngDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (!bytes || bytes.length < 24) return null;
  if (!PNG_SIG.every((b, i) => bytes[i] === b)) return null;
  if (!IHDR_TAG.every((b, i) => bytes[12 + i] === b)) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Plan PNG export resolution and scaling constraints per §4.2.
 * Guarantees >= 256px long side for 2x on small elements and clamps to 4096px / 16MP.
 */
export function planPng(
  node: { width: number; height: number },
  target: 1 | 2,
): PngPlan {
  const { width: w, height: h } = node;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    throw new Error(
      `Invalid node dimensions: width (${w}) and height (${h}) must be positive numbers`,
    );
  }

  const long = Math.max(w, h);
  if (target === 2 && long < MIN_LONG_SIDE_2X / 2) {
    const value = MIN_LONG_SIDE_2X;
    const ratio = value / long;
    return {
      constraint: w >= h ? { type: "WIDTH", value } : { type: "HEIGHT", value },
      width: w >= h ? value : Math.max(1, Math.round(w * ratio)),
      height: h > w ? value : Math.max(1, Math.round(h * ratio)),
      scale: +ratio.toFixed(3),
    };
  }

  const scale = +Math.min(
    target,
    MAX_SIDE / long,
    Math.sqrt(MAX_PIXELS / (w * h)),
  ).toFixed(3);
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
  const base = `${slug(name)}_${toClientElementId(id)}`;
  return {
    png1x: `${base}_1x.png`,
    png2x: `${base}_2x.png`,
    svg: `${base}.svg`,
  };
}

/** Scan bytes for embedded `data:image/...` payloads exceeding thresholdBytes (§4.4 Step 6). */
export function hasRasterHeavyBase64(
  bytes: Uint8Array,
  thresholdBytes = MAX_SVG_RASTER_BYTES,
): boolean {
  let totalRasterBytes = 0;
  const len = bytes.length;
  const patLen = DATA_IMAGE_BYTES.length;

  for (let i = 0; i < len - patLen; i++) {
    if (bytes[i] !== DATA_IMAGE_BYTES[0]) continue;
    if (!DATA_IMAGE_BYTES.every((b, j) => bytes[i + j] === b)) continue;

    let end = i + patLen;
    while (
      end < len &&
      bytes[end] !== 34 && // '"'
      bytes[end] !== 39 && // "'"
      bytes[end] !== 41 && // ')'
      bytes[end] > 32
    ) {
      end++;
    }
    totalRasterBytes += end - i;
    if (totalRasterBytes > thresholdBytes) return true;
    i = end;
  }

  return false;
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
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    timeoutPromise,
  ]);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Execute the SVG fallback ladder per §4.4. */
export async function executeSvgLadder(
  node: ExportableNode,
  elementType: ElementType,
  stats: SubtreeStats,
  timeoutMs = DEFAULT_EXPORT_TIMEOUT_MS,
): Promise<SvgLadderResult> {
  const warnings: Warning[] = [];

  if (elementType === "social-post" || elementType === "image" || elementType === "frame") {
    return { status: "skipped", reason: "not_applicable", warnings };
  }
  if (stats.nodeCount > 3000 || stats.hasBlur || stats.rasterNodes > 20) {
    return { status: "skipped", reason: "complex_effects", warnings };
  }

  const exportSvg = (svgOutlineText: boolean) =>
    withTimeout(
      node.exportAsync({
        format: "SVG",
        svgOutlineText,
        svgIdAttribute: false,
        svgSimplifyStroke: true,
      }),
      timeoutMs,
      "timeout",
    );

  const fail = (msg: string): SvgLadderResult => ({
    status: "failed",
    reason: /timeout/i.test(msg) ? "timeout" : msg,
    warnings,
  });

  let svgBytes: Uint8Array | null = null;
  try {
    svgBytes = await exportSvg(true);
  } catch (err) {
    const msg = errorMessage(err);
    if (/timeout/i.test(msg) || !/text|font/i.test(msg)) {
      return fail(msg);
    }
    try {
      svgBytes = await exportSvg(false);
      warnings.push({
        code: "svg_font_outline_fallback",
        message: "SVG exported without text outlines due to font issue",
      });
    } catch (retryErr) {
      return fail(errorMessage(retryErr));
    }
  }

  if (!svgBytes) return { status: "failed", reason: "empty_output", warnings };
  if (svgBytes.byteLength > MAX_SVG_BYTES) return { status: "skipped", reason: "too_large", warnings };
  if (hasRasterHeavyBase64(svgBytes, MAX_SVG_RASTER_BYTES)) {
    return { status: "skipped", reason: "raster_heavy", warnings };
  }

  return { status: "ok", reason: null, bytes: svgBytes, warnings };
}

async function exportPngAsset(
  node: ExportableNode,
  target: 1 | 2,
  filename: string,
  timeoutMs: number,
): Promise<ExportedAsset> {
  const kind: AssetKind = target === 1 ? "png1x" : "png2x";
  const plan = planPng(node, target);
  const bytes = await withTimeout(
    node.exportAsync({ format: "PNG", constraint: plan.constraint }),
    timeoutMs,
    `${kind}_timeout`,
  );
  const dims = parsePngDimensions(bytes);
  if (!dims) {
    throw new Error(`Invalid PNG ${target}x bytes: missing valid PNG IHDR dimensions`);
  }
  return {
    kind,
    bytes,
    filename,
    mime: "image/png",
    sha256: sha256Hex(bytes),
    render: { width: dims.width, height: dims.height, scale: plan.scale },
    status: "ok",
  };
}

function toPngAssetFileInfo(asset: ExportedAsset): AssetFileInfo {
  return {
    filename: asset.filename,
    mime: asset.mime,
    bytes: asset.bytes.byteLength,
    sha256: asset.sha256,
    status: "ok",
  };
}

/** Export a single element (PNG 1x, PNG 2x, SVG) with failure isolation (§4.5). */
export async function exportElement(
  node: ExportableNode,
  options: ElementExportOptions,
): Promise<ElementExportResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS;
  const warnings: Warning[] = [];
  const filenames = getAssetFilenames(node.name, node.id);

  const png1xAsset = await exportPngAsset(node, 1, filenames.png1x, timeoutMs);

  let png2xAsset: ExportedAsset | undefined;
  if (options.includePng2x !== false) {
    try {
      png2xAsset = await exportPngAsset(node, 2, filenames.png2x, timeoutMs);
    } catch (err) {
      warnings.push({
        code: "png2x_failed",
        message: `PNG 2x render failed: ${errorMessage(err)}`,
      });
    }
  }

  const renders: Renders = { png1x: png1xAsset.render };
  if (png2xAsset) renders.png2x = png2xAsset.render;

  const assetFiles: AssetFiles = { png1x: toPngAssetFileInfo(png1xAsset) };
  if (png2xAsset) assetFiles.png2x = toPngAssetFileInfo(png2xAsset);

  let svgAsset: ElementExportResult["svg"];
  if (options.includeSvg !== false) {
    const svgRes = await executeSvgLadder(node, options.elementType, options.stats, timeoutMs);
    warnings.push(...svgRes.warnings);

    const svgBytes = svgRes.status === "ok" ? svgRes.bytes : undefined;
    const svgHash = svgBytes ? sha256Hex(svgBytes) : undefined;
    const svgRender = svgBytes
      ? {
          width: Math.max(1, Math.round(node.width)),
          height: Math.max(1, Math.round(node.height)),
          scale: 1, // SVG is always 1x (plan §4.3)
        }
      : undefined;

    svgAsset = {
      filename: filenames.svg,
      mime: "image/svg+xml",
      status: svgRes.status,
      reason: svgRes.reason,
      ...(svgBytes && svgHash && svgRender ? { bytes: svgBytes, sha256: svgHash, render: svgRender } : {}),
    };
    if (svgRender) renders.svg = svgRender;

    assetFiles.svg = {
      filename: svgAsset.filename,
      mime: svgAsset.mime,
      status: svgAsset.status,
      reason: svgAsset.reason,
      ...(svgBytes && svgHash ? { bytes: svgBytes.byteLength, sha256: svgHash } : {}),
    };
  }

  return {
    id: node.id,
    png1x: png1xAsset,
    png2x: png2xAsset,
    svg: svgAsset,
    renders,
    assetFiles,
    contentHash: contentHash(png1xAsset.bytes),
    warnings,
  };
}
