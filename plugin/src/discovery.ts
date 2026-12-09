// dez-Archive element discovery engine (plan §3, amended by §3.8).
//
// Pure functions over NodeLike scenes: boundary detection, evidence collection,
// nesting ownership, budget enforcement. No Figma API calls happen here —
// `scan.ts` adapts real Figma nodes into NodeLike and runs the same code that
// the offline tests exercise.
//
// Deliberate deviations from §3 pseudocode:
// - Walk uses an explicit parentOf map instead of node.parent (fixtures omit
//   parent links, and casting real nodes keeps structural typing useful).
// - Plain TEXT atoms are not seeded standalone unless export-marked (text is
//   content, not an asset).
// - User selection resolves to whole elements directly (§3.2 precedence #1).
// - BOOLEAN_OPERATION and mask-bearing containers are atomic (§3.8.3).

import type { Decision, Granularity, NodeLike, Warning } from "./types";
import { matchesSocialPostSizeOrName } from "./social-post";

export type DiscoveredBy =
  | "user_selection"
  | "section"
  | "component_library"
  | "heuristic"
  | "frame_fallback";

// ---------------------------------------------------------------------------
// Name vocabularies & thresholds (§3.3, §3.4)
// ---------------------------------------------------------------------------

const ATOM_TYPES = new Set([
  "VECTOR",
  "BOOLEAN_OPERATION",
  "RECTANGLE",
  "ELLIPSE",
  "POLYGON",
  "STAR",
  "LINE",
  "SLICE",
]);

// Names that imply "this node is one deliverable".
const ELEMENT_NAME =
  /(^|[\s/_.-])(icon|logo|logotype|wordmark|mark|glyph|illustration|illu|avatar|badge|button|btn|card|panel|modal|dialog|navbar|nav|toolbar|alert|toast|tab|accordion|dropdown|input|checkbox|radio|toggle|slider|table|pagination|tooltip|popover|menu|chip|tag|pill|sticker|emoji|symbol|pattern|graphic|hero|cover|banner|mascot)([\s/_.-]|$)/i;

/** Figma default names. Fragment clusters with default names go to review. */
const GENERIC_NAME = /^(Group|Frame|Vector|Rectangle|Ellipse|Line|Path|Slice) \d+$/i;

// Names that imply "this node is a layout bucket, not an element".
const CONTAINER_NAME =
  /(^|[\s/_.-])(frame|artboard|page|layout|content|grid|row|col|column|stack|list|group|section|screen|board|canvas|template|guide|documentation|specs?)([\s/_.-]|$)/i;

// Page/section naming conventions (strategy D, §3.2).
export const ARCHIVE_NAME =
  /\b(archive|elements?|assets?|icons?|logos?|illustrations?|components?|library)\b/i;

// Additional corroboration that a node is a catalog of separate items (§3.8.5).
const COLLECTION_PARENT_NAME =
  /(^|[\s/_.-])(collections?|sets?|toolbars?|gallery|galleries|grids?|catalogs?)([\s/_.-]|$)/i;

const CATALOG_PLURAL_NAME = /\b(icons|glyphs|assets|logos)\b/i;
const ARTWORK_NAME = /\b(illustration|mascot|logo|icon|glyph|graphic|artwork|drawing)\b/i;

const GRANULARITY_THRESHOLDS: Record<Granularity, { minSide: number; maxLong: number }> = {
  fine: { minSide: 8, maxLong: 8192 },
  balanced: { minSide: 16, maxLong: 4096 },
  coarse: { minSide: 32, maxLong: 4096 },
};

// ---------------------------------------------------------------------------
// Budgets (§3.7)
// ---------------------------------------------------------------------------

export interface ScanBudget {
  maxNodes: number;
  maxElements: number;
}

export const DEFAULT_BUDGET: ScanBudget = {
  maxNodes: 20_000,
  maxElements: 2_000,
};

// ---------------------------------------------------------------------------
// Node helpers
// ---------------------------------------------------------------------------

const childrenOf = (n: NodeLike): NodeLike[] => (Array.isArray(n.children) ? n.children : []);

const isExportMarked = (n: NodeLike): boolean =>
  Array.isArray(n.exportSettings) && n.exportSettings.length > 0;

const hasMaskedChild = (n: NodeLike): boolean => childrenOf(n).some((c) => c.isMask === true);

const isComponentLike = (n: NodeLike): boolean =>
  n.type === "COMPONENT" || n.type === "INSTANCE";

const isContainerNode = (n: NodeLike): boolean => n.type === "GROUP" || n.type === "FRAME";

const isAtomicBoundary = (n: NodeLike): boolean =>
  n.type === "BOOLEAN_OPERATION" || hasMaskedChild(n);

const isAtom = (n: NodeLike): boolean =>
  childrenOf(n).length === 0 && (isComponentLike(n) || ATOM_TYPES.has(n.type));

/** True when a subtree contains at least 2 visible atomic nodes (capped walk). */
function hasMultipleAtoms(n: NodeLike): boolean {
  if (isAtom(n)) return false;
  let count = 0;
  const stack: Array<{ node: NodeLike; depth: number }> = [{ node: n, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    for (const child of childrenOf(node)) {
      if (!child.visible) continue;
      if (isAtom(child)) {
        if (++count >= 2) return true;
      } else if (depth < 48) {
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return false;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function isArrangedInBands(kids: NodeLike[], axis: "x" | "y", cross: "x" | "y"): boolean {
  const size = axis === "x" ? "width" : "height";
  const crossSize = cross === "x" ? "width" : "height";
  const sorted = [...kids].sort((a, b) => a[cross] - b[cross] || a[axis] - b[axis]);

  const groups: NodeLike[][] = [];
  for (const k of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(last[0][cross] - k[cross]) <= 2) last.push(k);
    else groups.push([k]);
  }

  let priorBandEnd = -Infinity;
  let repeated = 0;
  let occupied = 0;
  for (const group of groups) {
    if (group[0][cross] < priorBandEnd - 0.5) return false;
    priorBandEnd = Math.max(...group.map((k) => k[cross] + k[crossSize]));
    group.sort((a, b) => a[axis] - b[axis]);

    let previousEnd = -Infinity;
    for (const k of group) {
      if (k[axis] < previousEnd - 0.5) return false;
      previousEnd = k[axis] + k[size];
    }
    if (group.length >= 2) {
      repeated++;
      occupied += group.length;
    }
  }
  return (groups.length === 1 || repeated >= 2) && occupied >= kids.length - 1;
}

/**
 * A catalog should be split even when its name matches ELEMENT_NAME.
 * Alignment alone is not evidence (§3.8.5): we require corroborating signals —
 * repeated child names, similar child dimensions, native auto layout, or a
 * collection-ish parent name. Supports 1D (rows/cols) and 2D catalogs.
 */
export function looksLikeCollection(n: NodeLike): boolean {
  if (n.isMask || isAtomicBoundary(n) || isComponentLike(n)) return false;
  const kids = childrenOf(n).filter(
    (k) => k.visible && Number.isFinite(k.x) && Number.isFinite(k.y) && k.width > 0 && k.height > 0,
  );
  if (kids.length < 6) return false;

  const catalogName = COLLECTION_PARENT_NAME.test(n.name) || CATALOG_PLURAL_NAME.test(n.name);
  // Layout is supporting evidence, never permission to split explicitly named artwork.
  if (!catalogName && ARTWORK_NAME.test(n.name)) return false;

  const baseName = (name: string) => name.replace(/\d+/g, "").trim();
  const repeatedNames = kids.every((k) => baseName(k.name) === baseName(kids[0].name));
  const midW = median(kids.map((k) => k.width));
  const midH = median(kids.map((k) => k.height));
  const uniformCount = kids.filter(
    (k) =>
      k.width / midW >= 0.8 &&
      k.width / midW <= 1.25 &&
      k.height / midH >= 0.8 &&
      k.height / midH <= 1.25,
  ).length;
  const similarSizes = uniformCount >= kids.length - 1;
  const hasAutoLayout = Boolean(n.layoutMode && n.layoutMode !== "NONE");

  if (!(catalogName || (similarSizes && (repeatedNames || hasAutoLayout)))) return false;
  return isArrangedInBands(kids, "x", "y") || isArrangedInBands(kids, "y", "x");
}

// Per-scan memo keyed by state.memo avoids retaining prior documents across scans.
const collectionMemos = new WeakMap<Map<string, boolean>, WeakMap<NodeLike, boolean>>();

function collectionFor(node: NodeLike, memo: Map<string, boolean>): boolean {
  let cache = collectionMemos.get(memo);
  if (!cache) {
    cache = new WeakMap();
    collectionMemos.set(memo, cache);
  }
  const prior = cache.get(node);
  if (prior !== undefined) return prior;
  const result = looksLikeCollection(node);
  cache.set(node, result);
  return result;
}

function boxesOverlap(a: NodeLike, b: NodeLike): boolean {
  return (
    Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
    Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y)
  );
}

function boxContains(outer: NodeLike, inner: NodeLike): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

// Small overlapping drawings can use their existing container as the export target
// without creating synthetic nodes or merging disconnected artwork.
function isCohesiveDrawing(node: NodeLike): boolean {
  if (!isContainerNode(node)) return false;
  const kids = childrenOf(node).filter((k) => k.visible);
  if (kids.length < 2 || kids.length > 32) return false;

  const inspect = [...kids];
  let queued = inspect.length;
  while (inspect.length) {
    const child = inspect.pop()!;
    if (
      isComponentLike(child) ||
      child.type === "COMPONENT_SET" ||
      child.isMask ||
      isExportMarked(child)
    ) {
      return false;
    }
    const descendants = childrenOf(child);
    queued += descendants.length;
    if (queued > 128) return false;
    inspect.push(...descendants);
  }

  const vectors = kids.every(
    (k) => k.type === "VECTOR" || k.type === "BOOLEAN_OPERATION" || k.type === "GROUP",
  );
  const overlays =
    kids.some((k) => k.type === "TEXT") &&
    kids.every((k) => k.type === "TEXT" || k.type === "RECTANGLE");
  if (!vectors && !overlays) return false;

  if (
    overlays &&
    !kids
      .filter((k) => k.type === "TEXT")
      .every((text) => kids.some((k) => k.type === "RECTANGLE" && boxContains(k, text)))
  ) {
    return false;
  }

  const reached = new Set([kids[0]]);
  const pending = [kids[0]];
  while (pending.length) {
    const current = pending.pop()!;
    for (const child of kids) {
      if (!reached.has(child) && boxesOverlap(current, child)) {
        reached.add(child);
        pending.push(child);
      }
    }
  }
  return reached.size === kids.length;
}

function isSocialPost(n: NodeLike, parentType?: string): boolean {
  return (parentType === "PAGE" || parentType === "SECTION") && matchesSocialPostSizeOrName(n);
}

function signalsFor(n: NodeLike): string[] {
  const signals: string[] = [];
  if (isExportMarked(n)) signals.push("exportSettings");
  const nameMatch = n.name.match(ELEMENT_NAME);
  if (nameMatch) signals.push(`name_match:${nameMatch[2].toLowerCase()}`);
  if (isComponentLike(n)) signals.push(n.type.toLowerCase());
  if (n.devStatus?.type === "READY_FOR_DEV") signals.push("ready_for_dev");
  return signals;
}

// ---------------------------------------------------------------------------
// Semantic-unit tests (§3.3, §3.8.3)
// ---------------------------------------------------------------------------

export function isUnit(n: NodeLike, memo: Map<string, boolean>): boolean {
  if (n.type === "COMPONENT_SET") return false; // variants are the elements
  const hit = memo.get(n.id);
  if (hit !== undefined) return hit;

  let value = false;
  if (n.visible && n.width >= 2 && n.height >= 2) {
    if (isComponentLike(n) || isAtom(n) || isAtomicBoundary(n)) {
      value = true;
    } else if ((isExportMarked(n) || ELEMENT_NAME.test(n.name)) && !collectionFor(n, memo)) {
      value = true;
    } else if (isContainerNode(n) && childrenOf(n).length === 1) {
      value = isUnit(childrenOf(n)[0], memo);
    }
  }
  memo.set(n.id, value);
  return value;
}

/** Highest semantic ancestor below the scan root (§3.4). */
function unitRoot(
  start: NodeLike,
  startDepth: number,
  scanRootId: string,
  parentOf: Map<string, NodeLike>,
  memo: Map<string, boolean>,
): { node: NodeLike; depth: number } {
  // Mask groups and BOOLEAN_OPERATION nodes are hard atomic boundaries (§3.8.3).
  if (isAtomicBoundary(start)) return { node: start, depth: startDepth };

  let cur = start;
  let depth = startDepth;
  for (;;) {
    const parent = parentOf.get(cur.id);
    if (!parent || parent.id === scanRootId) break;
    if (parent.type === "PAGE" || parent.type === "SECTION" || parent.type === "COMPONENT_SET") break;
    if (!isUnit(parent, memo)) break;
    if (CONTAINER_NAME.test(parent.name) && !ELEMENT_NAME.test(parent.name)) break;
    if (isAtomicBoundary(parent)) break;
    if (collectionFor(parent, memo)) break;
    cur = parent;
    depth--;
  }
  return { node: cur, depth };
}

// ---------------------------------------------------------------------------
// Traversal & budget
// ---------------------------------------------------------------------------

interface Candidate {
  node: NodeLike;
  by: DiscoveredBy;
  signals: string[];
  depth: number;
  /** Ambiguous boundary (e.g. a generically named fragment cluster). */
  review?: boolean;
}

interface TraverseCtx {
  granularity: Granularity;
  /** Composite rescue pass: skip TEXT atoms. */
  compositePass: boolean;
  budget: ScanBudget;
  state: ScanState;
}

export interface ScanState {
  nodesVisited: number;
  truncated: boolean;
  warnings: Warning[];
  parentOf: Map<string, NodeLike>;
  memo: Map<string, boolean>;
  /** instance usages: mainComponentId -> usage count. */
  instanceUsages: Map<string, number>;
  elementsCount: number;
}

export function createScanState(): ScanState {
  return {
    nodesVisited: 0,
    truncated: false,
    warnings: [],
    parentOf: new Map(),
    memo: new Map(),
    instanceUsages: new Map(),
    elementsCount: 0,
  };
}

function recordInstanceUsage(state: ScanState, node: NodeLike): void {
  if (!node.mainComponentId) return;
  const id = node.mainComponentId;
  state.instanceUsages.set(id, (state.instanceUsages.get(id) ?? 0) + 1);
}

function warnTruncated(state: ScanState, code: Warning["code"], message: string): void {
  if (state.truncated) return;
  state.truncated = true;
  state.warnings.push({ code, message });
}

function visitBudget(ctx: TraverseCtx, n: NodeLike): boolean {
  ctx.state.nodesVisited++;
  if (ctx.state.nodesVisited > ctx.budget.maxNodes) {
    warnTruncated(
      ctx.state,
      "scan_truncated",
      `Node budget (${ctx.budget.maxNodes}) exhausted at "${n.name}". Results may be partial.`,
    );
    return false;
  }
  return true;
}

function collectSeeds(scanRoot: NodeLike, scanRootId: string, ctx: TraverseCtx): Candidate[] {
  const seeds: Candidate[] = [];
  const carrierSeedIds = new Set<string>();
  const stack: Array<{ node: NodeLike; depth: number }> = [{ node: scanRoot, depth: 0 }];

  const addSeed = (
    node: NodeLike,
    by: DiscoveredBy,
    extraSignals: string[],
    depth: number,
    review?: boolean,
  ) => {
    seeds.push({ node, by, signals: [...signalsFor(node), ...extraSignals], depth, review });
  };

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!visitBudget(ctx, node)) break;
    if (node !== scanRoot && !node.visible) continue;

    // Distinct designs first: preserve all instances including overrides.
    if (node.type === "INSTANCE") {
      recordInstanceUsage(ctx.state, node);
      addSeed(node, "heuristic", ["instance"], depth);
      continue;
    }

    if (node.type === "COMPONENT") {
      addSeed(node, "component_library", ["component"], depth);
      continue;
    }

    // Component sets are catalogs of variants, never one blob (§3.2 #3).
    if (node.type === "COMPONENT_SET") {
      for (const variant of childrenOf(node)) {
        if (!variant.visible) continue;
        ctx.state.parentOf.set(variant.id, node);
        addSeed(variant, "component_library", ["component_variant"], depth + 1);
      }
      continue;
    }

    if (node.type === "TEXT" && (!isExportMarked(node) || ctx.compositePass)) continue;

    if (isCohesiveDrawing(node)) {
      const review = GENERIC_NAME.test(node.name) || !childrenOf(node).every(isAtom);
      addSeed(node, "heuristic", ["fragment_cluster", "overlapping_composite"], depth, review);
      continue;
    }

    if (isAtom(node)) {
      // Loose shape paths inside a wrapper container collapse to the carrier unless
      // it is an aligned catalog or the atom sits directly under the scan root.
      const carrier = ctx.state.parentOf.get(node.id);
      if (
        carrier &&
        carrier.id !== scanRootId &&
        !collectionFor(carrier, ctx.state.memo) &&
        hasMultipleAtoms(carrier)
      ) {
        if (!carrierSeedIds.has(carrier.id)) {
          carrierSeedIds.add(carrier.id);
          addSeed(
            carrier,
            "heuristic",
            ["fragment_cluster"],
            depth - 1,
            GENERIC_NAME.test(carrier.name),
          );
        }
        continue;
      }
      addSeed(node, "heuristic", ["atom"], depth);
      continue;
    }

    // Mask locks and boolean ops render as one shape — atomic (§3.8.3).
    if (isAtomicBoundary(node)) {
      addSeed(node, "heuristic", ["mask_locked"], depth);
      continue;
    }

    if (isExportMarked(node) && !collectionFor(node, ctx.state.memo)) {
      addSeed(node, "heuristic", ["exportSettings"], depth);
      continue;
    }

    if (node !== scanRoot && ELEMENT_NAME.test(node.name) && !collectionFor(node, ctx.state.memo)) {
      addSeed(node, "heuristic", ["named_unit"], depth);
      continue;
    }

    if (depth < 64) {
      for (const child of childrenOf(node)) {
        ctx.state.parentOf.set(child.id, node);
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }

  return seeds;
}

// ---------------------------------------------------------------------------
// Boundary ownership (§3.4 dropNested, §3.8 review bucket)
// ---------------------------------------------------------------------------

function isAncestor(a: Candidate, b: Candidate, parentOf: Map<string, NodeLike>): boolean {
  let cur: NodeLike | undefined = b.node;
  while (cur) {
    if (cur.id === a.node.id) return true;
    cur = parentOf.get(cur.id);
  }
  return false;
}

function countComponentDescendants(n: NodeLike): number {
  let count = 0;
  for (const child of childrenOf(n)) {
    if (!child.visible) continue;
    if (isComponentLike(child)) count++;
    count += countComponentDescendants(child);
  }
  return count;
}

function dropNested(candidates: Candidate[], parentOf: Map<string, NodeLike>): Candidate[] {
  const sorted = [...candidates].sort(
    (a, b) => a.depth - b.depth || a.node.id.localeCompare(b.node.id),
  );
  const kept: Candidate[] = [];

  for (const cand of sorted) {
    const ancestor = kept.find((k) => isAncestor(k, cand, parentOf));
    if (!ancestor) {
      kept.push(cand);
      continue;
    }
    // Components/instances are atomic: inner candidates are duplicates.
    if (isComponentLike(ancestor.node)) continue;

    // A generic wrapper holding several components gives way to the components.
    if (
      isComponentLike(cand.node) &&
      isContainerNode(ancestor.node) &&
      !ELEMENT_NAME.test(ancestor.node.name) &&
      countComponentDescendants(ancestor.node) >= 2
    ) {
      kept.splice(kept.indexOf(ancestor), 1);
      kept.push(cand);
    }
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface DiscoveredElement {
  node: NodeLike;
  discoveredBy: DiscoveredBy;
  /** Name of the top-level root (artboard/section) this element was found under. */
  rootName: string;
  scanRootId: string;
  depth: number;
  decision: Decision;
  boundingBox: { x: number; y: number; width: number; height: number };
}

export interface ScanOptions {
  granularity: Granularity;
  budget?: ScanBudget;
  /** Rescue unique artwork inside top-level social/composite frames (§3.8.6). */
  deepScanComposites?: boolean;
  /** Override discoveredBy for all candidates from these roots (e.g. "section"). */
  discoveredBy?: DiscoveredBy;
  /** Shared scan state across file/pages/nested sections. */
  state?: ScanState;
}

interface ResolveCtx extends TraverseCtx {
  deepScanComposites: boolean;
  discoveredBy?: DiscoveredBy;
}

function elementFrom(
  cand: Candidate,
  rootName: string,
  scanRootId: string,
  extraSignals: string[] = [],
  boundary: Decision["boundary"] = "complete_asset",
): DiscoveredElement {
  return {
    node: cand.node,
    discoveredBy: cand.by,
    rootName,
    scanRootId,
    depth: cand.depth,
    decision: {
      boundary,
      signals: [...cand.signals, ...extraSignals],
      reviewRequired: cand.review ?? boundary === "review",
    },
    boundingBox: {
      x: Math.round(cand.node.x),
      y: Math.round(cand.node.y),
      width: Math.round(cand.node.width),
      height: Math.round(cand.node.height),
    },
  };
}

function resolveCandidates(scanRoot: NodeLike, ctx: TraverseCtx): Candidate[] {
  const { memo, parentOf } = ctx.state;
  const deduped = new Map<string, Candidate>();
  for (const seed of collectSeeds(scanRoot, scanRoot.id, ctx)) {
    const root = unitRoot(seed.node, seed.depth, scanRoot.id, parentOf, memo);
    if (!deduped.has(root.node.id)) {
      deduped.set(root.node.id, { ...seed, node: root.node, depth: root.depth });
    }
  }
  return dropNested([...deduped.values()], parentOf);
}

export function resolveElements(
  scanRoot: NodeLike,
  parentType: string | undefined,
  options: ResolveCtx,
): DiscoveredElement[] {
  const rootName = scanRoot.name;
  if (scanRoot.type === "TEXT" && !isExportMarked(scanRoot)) return [];
  if (isCohesiveDrawing(scanRoot)) {
    return [
      elementFrom(
        { node: scanRoot, by: "heuristic", signals: ["overlapping_composite"], depth: 0, review: true },
        rootName,
        scanRoot.id,
      ),
    ];
  }

  // Whole-frame deliverables are archived with their children unpicked (§3.4).
  if (isSocialPost(scanRoot, parentType)) {
    const out = [
      elementFrom(
        { node: scanRoot, by: "frame_fallback", signals: signalsFor(scanRoot), depth: 0 },
        rootName,
        scanRoot.id,
        ["social_post_whole"],
        "review",
      ),
    ];
    if (options.deepScanComposites) {
      // Pass 2: rescue unique artwork inside the composite, skipping text atoms (§3.8.6).
      for (const cand of resolveCandidates(scanRoot, { ...options, compositePass: true })) {
        if (cand.node.id === scanRoot.id) continue;
        out.push(elementFrom(cand, rootName, scanRoot.id, ["inside_composite"]));
      }
    }
    return out;
  }

  const { minSide, maxLong } = GRANULARITY_THRESHOLDS[options.granularity] ?? GRANULARITY_THRESHOLDS.balanced;
  const passed: DiscoveredElement[] = [];
  for (const cand of resolveCandidates(scanRoot, options)) {
    const long = Math.max(cand.node.width, cand.node.height);
    if (Math.min(cand.node.width, cand.node.height) < minSide && long <= maxLong) continue;
    const extraSignals = [
      ...(long > maxLong ? ["oversize"] : []),
      ...(options.discoveredBy ? [`discoveredBy:${options.discoveredBy}`] : []),
    ];
    const el = elementFrom(cand, rootName, scanRoot.id, extraSignals);
    if (options.discoveredBy) el.discoveredBy = options.discoveredBy;
    passed.push(el);
  }

  if (passed.length > 0) return passed;

  // Nothing survived the filters — archive the whole root rather than silently returning zero (§3.4).
  const rootLong = Math.max(scanRoot.width, scanRoot.height);
  return [
    elementFrom(
      {
        node: scanRoot,
        by: "frame_fallback",
        signals: [
          ...signalsFor(scanRoot),
          "no_children_survived",
          ...(rootLong > maxLong ? ["oversize"] : []),
        ],
        depth: 0,
      },
      rootName,
      scanRoot.id,
      [],
      "review",
    ),
  ];
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

export interface ScanResult {
  elements: DiscoveredElement[];
  warnings: Warning[];
  nodesVisited: number;
  truncated: boolean;
  /** mainComponentId -> instance usage count in this scan (§3.8.2). */
  instanceUsages: Record<string, number>;
  /** One line per top-level root: type tally and named samples of its
   *  first-level children. Diagnosis aid for boundary QA. */
  structureSamples: string[];
}

function buildScanResult(
  elements: DiscoveredElement[],
  state: ScanState,
  structureSamples: string[],
): ScanResult {
  return {
    elements,
    warnings: state.warnings,
    nodesVisited: state.nodesVisited,
    truncated: state.truncated,
    instanceUsages: Object.fromEntries(state.instanceUsages),
    structureSamples,
  };
}

export function resolveSelection(
  selected: NodeLike[],
  granularity: Granularity,
): ScanResult {
  void granularity;
  const state = createScanState();
  const elements: DiscoveredElement[] = [];
  const seenIds = new Set<string>();

  // Explicit selection stays whole even for overlapping nodes; dedupe by ID only.
  for (const node of selected) {
    if (!node.visible || seenIds.has(node.id)) continue;
    seenIds.add(node.id);
    state.nodesVisited++;
    if (node.type === "INSTANCE") recordInstanceUsage(state, node);
    elements.push(
      elementFrom(
        { node, by: "user_selection", signals: [...signalsFor(node), "user_selection"], depth: 0 },
        node.name,
        node.id,
      ),
    );
  }

  state.elementsCount = elements.length;
  return buildScanResult(elements, state, ["(selection: each node archived whole)"]);
}

/** Describe a scan root's first level: child count, type tally, and named samples. */
function describeRootStructure(root: NodeLike): string {
  const kids = childrenOf(root).filter((k) => k.visible);
  if (kids.length === 0) return `${root.name}: (no visible first-level children)`;
  const byType = new Map<string, number>();
  for (const k of kids) byType.set(k.type, (byType.get(k.type) ?? 0) + 1);
  const tally = [...byType.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t, n]) => `${n} ${t}`)
    .join(", ");
  const samples = kids
    .slice(0, 3)
    .map((k) => `"${k.name}" (${k.type} ${Math.round(k.width)}×${Math.round(k.height)})`)
    .join(" · ");
  return `${root.name}: ${kids.length} first-level — ${tally} | e.g. ${samples}`;
}

/** Scan a page (or a section container): PAGE/SECTION followed by its children. */
export function scanNodes(
  parent: NodeLike,
  parentType: "PAGE" | "SECTION",
  children: NodeLike[],
  options: ScanOptions,
): ScanResult {
  const state = options.state ?? createScanState();
  const ctx: ResolveCtx = {
    granularity: options.granularity,
    compositePass: false,
    budget: options.budget ?? DEFAULT_BUDGET,
    state,
    deepScanComposites: options.deepScanComposites ?? true,
    discoveredBy: options.discoveredBy,
  };
  const elements: DiscoveredElement[] = [];
  const structureSamples: string[] = [];

  for (const child of children) {
    if (state.truncated || state.elementsCount >= ctx.budget.maxElements) {
      warnTruncated(
        state,
        "element_budget_reached",
        `Element budget (${ctx.budget.maxElements}) reached; remaining roots skipped.`,
      );
      break;
    }
    if (!child.visible) continue;

    if (child.type === "SECTION") {
      const subDiscoveredBy =
        options.discoveredBy ?? (ARCHIVE_NAME.test(child.name) ? "section" : undefined);
      const subResult = scanNodes(
        child,
        "SECTION",
        childrenOf(child).filter((c) => c.visible),
        { ...options, state, discoveredBy: subDiscoveredBy },
      );
      elements.push(...subResult.elements);
      structureSamples.push(...subResult.structureSamples);
      continue;
    }

    const resolved = resolveElements(child, parentType, ctx);
    const remaining = Math.max(0, ctx.budget.maxElements - state.elementsCount);
    const accepted = resolved.slice(0, remaining);
    state.elementsCount += accepted.length;
    elements.push(...accepted);
    if (accepted.length < resolved.length) {
      warnTruncated(state, "element_budget_reached", `Element budget (${ctx.budget.maxElements}) reached; remaining candidates skipped.`);
    }
    structureSamples.push(describeRootStructure(child));
  }

  return buildScanResult(elements, state, structureSamples);
}

export function scanPage(page: NodeLike, options: ScanOptions): ScanResult {
  return scanNodes(page, "PAGE", childrenOf(page), options);
}
