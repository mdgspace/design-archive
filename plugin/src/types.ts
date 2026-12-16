// dez-Archive shared types.
// Shared types for metadata schema v3 and the UI ↔ main message protocol.
//
// Rules:
// - Every field that can be unknown is explicitly nullable; required identity
//   fields are never omitted.
// - `TokensV1` is FROZEN at the v1 shape (deprecated); new code reads the
//   top-level `fonts` / `palette` / `textContent` fields.
// - Elements reference assets by filename; bytes never live in this shape.

// Enums

export type ElementType =
  | "icon"
  | "logo"
  | "illustration"
  | "component"
  | "social-post"
  | "image"
  | "frame"
  | "unknown";

export type Granularity = "fine" | "balanced" | "coarse";

export type ScopeKind = "selection" | "page" | "sections" | "file";

export type ArchiveStatus = "new" | "unchanged" | "updated" | "unknown";

export type AssetKind = "png1x" | "png2x" | "svg";

export type AssetStatus = "ok" | "skipped" | "failed";

export type ElementStatus =
  | "discovered"
  | "queued"
  | "exporting"
  | "uploading"
  | "uploaded"
  | "archived"
  | "skipped"
  | "failed"
  | "partial";

// Primitives

export interface UserRef {
  id: string;
  name: string;
  photoUrl: string | null;
}

export interface Classification {
  /** Explainability for QA; populated for every classified element. */
  reason: string;
  /** Best-effort 0..1; may be omitted for trivial rules. */
  confidence?: number;
}

export interface FontUse {
  family: string;
  styles: string[];
  weights: number[];
  sizes?: number[];
  uses: number;
}

export interface PaletteStat {
  hex: string;
  count: number;
  share: number;
}

export interface Dimensions {
  width: number;
  height: number;
  aspectRatio: number;
}

export interface RenderInfo {
  width: number;
  height: number;
  scale: number;
}

export interface Renders {
  png1x: RenderInfo;
  /** PNG 2x render information; omitted when 2x export is disabled. */
  png2x?: RenderInfo;
  /** SVG is 1x by Figma design; omitted when skipped/failed or disabled. */
  svg?: RenderInfo;
}

/** v1 token object — FROZEN shape. Deprecated; kept for backward compatibility. */
export interface TokensV1 {
  fonts: string[];
  fontWeights: string[];
  palette: string[];
  aggregatedText: string;
}

export interface ComponentRef {
  key: string | null;
  setId: string | null;
  setName: string | null;
  variantProperties: Record<string, string> | null;
  description: string | null;
}

export interface AssetFileInfo {
  filename: string;
  mime: string;
  bytes?: number;
  sha256?: string;
  /** Asset render status: "ok" for rendered files, "skipped" or "failed" for missing/partial assets. */
  status?: AssetStatus;
  /** Reason for skip or failure. */
  reason?: string | null;
}

export interface AssetFiles {
  png1x: AssetFileInfo;
  /** PNG 2x asset manifest; omitted when 2x export is disabled. */
  png2x?: AssetFileInfo;
  svg?: AssetFileInfo;
}

export interface ElementFlags {
  hasRaster: boolean;
  hasEffects: boolean;
  hasMissingFont: boolean;
  isMasked: boolean;
  isTopLevel: boolean;
  isTransparent: boolean;
  oversize: boolean;
  /** Transparent caveat: true when single-pass traversal heuristics are bounded or uncertain. */
  uncertain?: boolean;
  notes?: string[];
  [key: string]: unknown;
}

export interface ElementSource {
  discoveredBy:
    | "user_selection"
    | "section"
    | "component_library"
    | "heuristic"
    | "frame_fallback";
  scanRootId: string;
  granularity: Granularity;
}

/** Why this node/boundary was chosen (plan §3.8.7). */
export interface Decision {
  /** complete_asset = whole node kept; review = ambiguous, needs user confirmation. */
  boundary: "complete_asset" | "split" | "container" | "review";
  /** Evidence trail, e.g. ["name_match:logo", "exportSettings", "mask_locked"]. */
  signals: string[];
  /** Ambiguous nodes are included AND flagged for the user's checkbox pass. */
  reviewRequired: boolean;
}

export interface Warning {
  code: string;
  message: string;
}

// Element v3

/**
 * Element v3 metadata schema.
 * Breaking changes from v2:
 * - Envelope schemaVersion is 3.
 * - png2x is optional in renders and assetFiles; disabled export emits no fake entry or bytes.
 * - AssetStatus restricted to "ok" | "skipped" | "failed".
 * - IDs are opaque non-empty strings; clientElementId uses collision-safe encoding.
 * - Subtree stats support transparent bounded-data caveat flag.
 */
export interface ElementV3 {
  /** Figma node id, unique within a file. Opaque non-empty string. */
  id: string;
  /** Stable URL/header/filesystem-safe key. */
  clientElementId: string;
  /** Raw Figma layer name. */
  name: string;
  elementType: ElementType;
  classification: Classification;
  /** ≤ 16 tags, lowercase kebab. */
  categoryTags: string[];
  /** 1x, rounded; same shape as v1. */
  dimensions: Dimensions;
  renders: Renders;
  /** ≤ 24 families. */
  fonts: FontUse[];
  /** #RRGGBB, ≤ 8; same as v1 tokens.palette. */
  palette: string[];
  paletteStats?: PaletteStat[];
  /** Joined text, normalized whitespace, ≤ 4000 chars. */
  textContent: string;
  textTruncated: boolean;
  tokens: TokensV1;
  nodeType: string;
  nodePath: string[];
  nodePathIds: string[];
  component: ComponentRef | null;
  /** null when the fileKey is unknown; never a fake link. */
  deepLink: string | null;
  pageName: string;
  fileKey: string | null;
  /** Exporter, not layer author (Figma exposes no node authorship). */
  creator: UserRef | null;
  /** ISO 8601 per-element timestamp. */
  exportedAt: string;
  /** "sha256:<hex>" of PNG 1x. */
  contentHash: string;
  contentHashScope: "png_1x";
  /** Manifest only; no bytes. */
  assetFiles: AssetFiles;
  flags: ElementFlags;
  source: ElementSource;
  /** Why this node/boundary was chosen (§3.8.7). */
  decision: Decision;
  /** absoluteBoundingBox at export time; feeds later vision-assisted review. */
  boundingBox: { x: number; y: number; width: number; height: number };
  /** Set from the backend lookup, not guessed locally. */
  archiveStatus: ArchiveStatus;
  warnings: Warning[];
}

// Envelope

export interface Scope {
  kind: ScopeKind;
  pageIds: string[];
  pageNames: string[];
}

export interface ExportReport {
  requestedIds: string[];
  failed: Array<{ id: string; error: string }>;
  skippedIds: string[];
  complete: boolean;
}

export interface Envelope {
  schemaVersion: 3;
  batchId: string;
  fileKey: string | null;
  fileKeySource: string;
  fileName: string;
  pluginVersion: string;
  exportedAt: string;
  exportedBy: UserRef | null;
  scope: Scope;
  granularity: Granularity;
  elementCount: number;
  warnings: Warning[];
  elements: ElementV3[];
  /** Optional selection-level account of all requested sources, failures, and completeness. */
  exportReport?: ExportReport;
}

// Lean Indexing Document

/**
 * Lean indexing document projection for search/retrieval index ingestion.
 * Privacy-safe and retrieval-focused:
 * - Omits creator personal identity (names, IDs, photo URLs).
 * - Omits operational runtime state (exportedAt, archiveStatus).
 * - Omits operational export payloads (assetFiles, renders, tokens v1, decision internals, boundingBox).
 * - Retains provenance source IDs, file/page/layer names, deepLink, dimensions, category tags,
 *   element type, text content, textTruncated flag, palette, font families, contentHash,
 *   and component context.
 * - Does not infer embeddings (vector database ingestion responsibility).
 */
export interface IndexDocument {
  id: string;
  clientElementId: string;
  name: string;
  elementType: ElementType;
  categoryTags: string[];
  dimensions: Dimensions;
  textContent: string;
  textTruncated: boolean;
  palette: string[];
  fonts: string[];
  pageName: string;
  fileName: string;
  fileKey: string | null;
  deepLink: string | null;
  contentHash: string;
  componentSetName: string | null;
}

// Scan-time summary — what the UI list renders. No bytes, no tokens.

export interface ElementSummary {
  id: string;
  name: string;
  elementType: ElementType;
  width: number;
  height: number;
  tags: string[];
  discoveredBy: string;
  /** Top-level artboard/section this element was found under. */
  sourceName?: string;
  archived: boolean;
  status: ElementStatus;
  /** Ambiguous boundary — show it prominently in the review pass. */
  reviewRequired?: boolean;
}

/** Minimal stand-in for SceneNode used by pure (testable) discovery logic. */
export interface NodeLike {
  id: string;
  name: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  children?: NodeLike[];
  /** main component id for COMPONENT/INSTANCE (dedupe signal). */
  mainComponentId?: string | null;
  /** Present when a designer marked this node for export (high-confidence asset). */
  exportSettings?: unknown[];
  /** FRAME auto-layout direction, when available. */
  layoutMode?: string;
  /** Auto-layout wrap behavior ("WRAP" | "NO_WRAP"), when available. */
  layoutWrap?: string;
  /** Dev-mode annotation; absent on Free plans. */
  devStatus?: { type: string } | null;
  isMask?: boolean;
}

// Export options & settings

export interface ExportOptions {
  includeSvg: boolean;
  includePng2x: boolean;
  granularity: Granularity;
  concurrency: number;
  reexportArchived: boolean;
}

export interface Settings {
  apiBaseUrl: string;
  apiToken: string;
  includeSvg: boolean;
  includePng2x: boolean;
  granularity: Granularity;
  concurrency: number;
  reexportArchived: boolean;
  thumbnails: boolean;
}

// Message protocol

export type ScopeSelection = {
  scope: ScopeKind;
  granularity: Granularity;
};

export interface ExportRunOptions {
  includeSvg: boolean;
  includePng2x: boolean;
  concurrency: number;
  localOnly?: boolean;
}

export type UiMessage =
  | { type: "INIT"; runId?: string }
  | ({ type: "SCAN"; runId?: string } & ScopeSelection)
  | ({ type: "EXPORT"; ids: string[]; localOnly?: boolean; runId?: string } & ExportRunOptions)
  | { type: "CANCEL"; runId?: string }
  | { type: "RETRY"; ids: string[]; localOnly?: boolean; runId?: string }
  | { type: "GET_ASSET"; id: string; kind: AssetKind; runId?: string }
  | { type: "SAVE_SETTINGS"; settings: Partial<Settings>; runId?: string }
  | { type: "RESOLVE_FILE_KEY"; url: string; runId?: string }
  | { type: "CLOSE"; runId?: string };

export type MainMessage =
  | {
      type: "INIT_STATE";
      fileKey: string | null;
      fileKeySource: string;
      fileName: string;
      pages: Array<{ id: string; name: string; loaded: boolean }>;
      user: UserRef | null;
      settings: Settings;
      capabilities: { fetch: boolean; fileKey: boolean };
      runId?: string;
    }
  | { type: "SCAN_PROGRESS"; scanned: number; total: number | null; runId?: string }
  | {
      type: "SCAN_RESULT";
      elements: ElementSummary[];
      warnings: Warning[];
      truncated: boolean;
      runId?: string;
    }
  | {
      type: "ARCHIVE_STATUS";
      byNodeId: Record<string, { hash: string; archivedAt: string }>;
      source: "server" | "cache";
      cachedAt?: string;
      runId?: string;
    }
  | { type: "ELEMENT_STATUS"; id: string; status: ElementStatus; stage?: string; error?: string; runId?: string }
  | { type: "PROGRESS"; done: number; total: number; currentId: string | null; stage: string | null; runId?: string }
  | {
      type: "BATCH_DONE";
      batchId: string;
      uploaded: number;
      failed: number;
      skipped: number;
      localOnly?: boolean;
      exportedCount?: number;
      runId?: string;
    }
  | {
      type: "ENVELOPE_READY";
      payload: {
        batchId: string;
        envelope: Envelope;
        legacyV1: unknown;
        snakeCase: unknown;
      };
      runId?: string;
    }
  | {
      type: "ASSET";
      id: string;
      kind: AssetKind;
      bytes: Uint8Array | null;
      error?: string;
      warnings?: Warning[];
      runId?: string;
    }
  | {
      type: "ERROR";
      scope: "scan" | "export" | "upload";
      message: string;
      retryable: boolean;
      code?: ErrorCode | string;
      runId?: string;
    }
  | { type: "SETTINGS_SAVED"; settings: Settings; runId?: string };

/** Standardized error codes (§11). */
export type ErrorCode =
  | "EXPORT_TIMEOUT"
  | "EXPORT_FAILED"
  | "SVG_TOO_LARGE"
  | "SVG_COMPLEX"
  | "UPLOAD_401"
  | "UPLOAD_413"
  | "UPLOAD_NETWORK"
  | "LOOKUP_FAILED"
  | "FILE_KEY_MISSING";
