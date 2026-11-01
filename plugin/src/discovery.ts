// dez-Archive element discovery engine (plan §3, amended by §3.8).
//
// Pure functions over NodeLike scenes: boundary detection, evidence collection,
// nesting ownership, budget enforcement. No Figma API calls happen here —
// `scan.ts` adapts real Figma nodes into NodeLike and runs the same code that
// the offline tests exercise.
//
// Deviations from the original §3 pseudocode, each deliberate:
// - Walk uses an explicit parentOf map instead of node.parent (fixtures have no
//   parent links, and casting real nodes keeps structural typing useful).
// - Plain TEXT atoms are not seeded as standalone elements unless they carry
//   export settings — text is content, not an asset. (§3.4 lists TEXT as an
//   atom type; seeding every label produced pure noise in trials.)
// - User selection resolves to whole elements directly (no explosion) — the
//   selection is the user's boundary decision already (§3.2 precedence #1).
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
// Name vocabularies (§3.3)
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

/** Figma default names. A fragment cluster with a default name has no usable
 *  label, so it goes into the review pass. */
const GENERIC_NAME = /^(Group|Frame|Vector|Rectangle|Ellipse|Line|Path|Slice) \d+$/i;

// Names that imply "this node is a layout bucket, not an element".
const CONTAINER_NAME =
  /(^|[\s/_.-])(frame|artboard|page|layout|content|grid|row|col|column|stack|list|group|section|screen|board|canvas|template|guide|documentation|specs?)([\s/_.-]|$)/i;

// Page/section naming conventions (strategy D, §3.2).
export const ARCHIVE_NAME =
  /\b(archive|elements?|assets?|icons?|logos?|illustrations?|components?|library)\b/i;

// Additional corroboration that a node is a catalog of separate items (§3.8.5).
const COLLECTION_PARENT_NAME = /(^|[\s/_.-])(collections?|sets?|toolbars?|gallery|galleries|grids?|catalogs?)([\s/_.-]|$)/i;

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
// Size thresholds (§3.4)
// ---------------------------------------------------------------------------

function thresholdsFor(granularity: Granularity): { minSide: number; maxLong: number } {
  switch (granularity) {
    case "fine":
      return { minSide: 8, maxLong: 8192 };
    case "coarse":
      return { minSide: 32, maxLong: 4096 };
    default:
      return { minSide: 16, maxLong: 4096 };
  }
}

// ---------------------------------------------------------------------------
// Node helpers
// ---------------------------------------------------------------------------

function childrenOf(n: NodeLike): NodeLike[] {
  return Array.isArray(n.children) ? n.children : [];
}

function isExportMarked(n: NodeLike): boolean {
  return Array.isArray(n.exportSettings) && n.exportSettings.length > 0;
}

function hasMaskedChild(n: NodeLike): boolean {
  return childrenOf(n).some((c) => c.isMask === true);
}

function isAtom(n: NodeLike): boolean {
  if ((n.type === "COMPONENT" || n.type === "INSTANCE") && childrenOf(n).length === 0) {
    return true;
  }
  return ATOM_TYPES.has(n.type) && childrenOf(n).length === 0;
}

/** Visible atomic nodes anywhere in a subtree. Early exit at 2 — callers only
 *  distinguish "2+" from "fewer", and caps the walk for packed boards. */
function atomCountWithin(n: NodeLike): number {
  if (isAtom(n)) return 1;
  let count = 0;
  const stack: Array<{ node: NodeLike; depth: number }> = [{ node: n, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    for (const child of childrenOf(node)) {
      if (!child.visible) continue;
      if (isAtom(child)) {
        count += 1;
        if (count >= 2) return count;
      } else if (depth < 48) {
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return count;
}

/**
 * A catalog should be split even when its name matches ELEMENT_NAME.
 * Alignment alone is not evidence (§3.8.5): we need corroborating signals —
 * repeated child names, similar child dimensions, native auto layout, or a
 * collection-ish parent name.
 * Supports both 1D (rows/cols) and 2D catalogs with conservative evidence.
 */
export function looksLikeCollection(n: NodeLike): boolean {
  if (n.isMask || hasMaskedChild(n) || ["COMPONENT", "INSTANCE", "BOOLEAN_OPERATION"].includes(n.type)) return false;
  const kids = childrenOf(n).filter(k => k.visible && Number.isFinite(k.x) && Number.isFinite(k.y) && k.width > 0 && k.height > 0);
  if (kids.length < 6) return false;
  const catalogName = COLLECTION_PARENT_NAME.test(n.name) || /\b(icons|glyphs|assets|logos)\b/i.test(n.name);
  // Layout is supporting evidence, never permission to split explicitly named artwork.
  if (!catalogName && /\b(illustration|mascot|logo|icon|glyph|graphic|artwork|drawing)\b/i.test(n.name)) return false;
  const baseName = (name: string) => name.replace(/\d+/g, "").trim();
  const repeatedNames = kids.every(k => baseName(k.name) === baseName(kids[0].name));
  const widths = kids.map(k => k.width).sort((a,b) => a-b);
  const heights = kids.map(k => k.height).sort((a,b) => a-b);
  const medianWidth = widths[Math.floor(widths.length / 2)];
  const medianHeight = heights[Math.floor(heights.length / 2)];
  const uniformCount = kids.filter(k => k.width / medianWidth >= 0.8 && k.width / medianWidth <= 1.25 && k.height / medianHeight >= 0.8 && k.height / medianHeight <= 1.25).length;
  const similarSizes = uniformCount >= kids.length - 1;
  if (!(catalogName || (similarSizes && (repeatedNames || (n.layoutMode && n.layoutMode !== "NONE"))))) return false;

  // Sort siblings into rows or columns once. Adjacent intervals establish separation
  // without an all-pairs overlap test. Cross-axis bands prevent overlapping rows.
  const arranged = (axis: "x" | "y", cross: "x" | "y"): boolean => {
    const sorted = [...kids].sort((a,b) => a[cross]-b[cross] || a[axis]-b[axis]);
    const groups: NodeLike[][] = [];
    for (const k of sorted) {
      const last = groups[groups.length - 1];
      if (last && Math.abs(last[0][cross] - k[cross]) <= 2) last.push(k);
      else groups.push([k]);
    }
    const size = axis === "x" ? "width" : "height";
    const crossSize = cross === "x" ? "width" : "height";
    let priorBandEnd = -Infinity;
    let repeated = 0;
    let occupied = 0;
    for (const group of groups) {
      const bandStart = group[0][cross];
      if (bandStart < priorBandEnd - 0.5) return false;
      priorBandEnd = Math.max(...group.map(k => k[cross] + k[crossSize]));
      group.sort((a,b) => a[axis] - b[axis]);
      let previousEnd = -Infinity;
      for (const k of group) {
        if (k[axis] < previousEnd - 0.5) return false;
        previousEnd = k[axis] + k[size];
      }
      if (group.length >= 2) { repeated++; occupied += group.length; }
    }
    return (groups.length === 1 || repeated >= 2) && occupied >= kids.length - 1;
  };
  return arranged("x", "y") || arranged("y", "x");
}

// The memo belongs to one scan; WeakMap ownership avoids retaining prior documents.
const collectionMemos = new WeakMap<Map<string, boolean>, WeakMap<NodeLike, boolean>>();
function collectionFor(node: NodeLike, memo: Map<string, boolean>): boolean {
  let cache = collectionMemos.get(memo);
  if (!cache) { cache = new WeakMap(); collectionMemos.set(memo, cache); }
  const prior = cache.get(node);
  if (prior !== undefined) return prior;
  const result = looksLikeCollection(node);
  cache.set(node, result);
  return result;
}

// Small overlapping drawings can use their existing container as the export target.
// Never create synthetic source nodes or merge disconnected artwork.
function isCohesiveDrawing(node: NodeLike): boolean {
  if (node.type !== "FRAME" && node.type !== "GROUP") return false;
  const kids = childrenOf(node).filter(k => k.visible);
  if (kids.length < 2 || kids.length > 32 || kids.some(isExportMarked)) return false;
  const inspect = [...kids];
  let inspected = 0;
  while (inspect.length) {
    const child = inspect.pop()!;
    if (++inspected > 128 || child.type === "COMPONENT" || child.type === "INSTANCE" ||
        child.type === "COMPONENT_SET" || child.isMask || isExportMarked(child)) return false;
    const descendants = childrenOf(child);
    if (descendants.length + inspect.length + inspected > 128) return false;
    inspect.push(...descendants);
  }
  const vectors = kids.every(k => k.type === "VECTOR" || k.type === "BOOLEAN_OPERATION" || k.type === "GROUP");
  const overlays = kids.some(k => k.type === "TEXT") && kids.every(k => k.type === "TEXT" || k.type === "RECTANGLE");
  if (!vectors && !overlays) return false;
  const touches = (a: NodeLike, b: NodeLike) =>
    Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
    Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
  if (overlays && !kids.filter(k => k.type === "TEXT").every(text =>
    kids.some(k => k.type === "RECTANGLE" && text.x >= k.x && text.y >= k.y &&
      text.x + text.width <= k.x + k.width && text.y + text.height <= k.y + k.height))) return false;
  const reached = new Set([kids[0]]);
  const pending = [kids[0]];
  while (pending.length) {
    const current = pending.pop()!;
    for (const child of kids) {
      if (!reached.has(child) && touches(current, child)) { reached.add(child); pending.push(child); }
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
  if (n.type === "COMPONENT" || n.type === "INSTANCE") signals.push(n.type.toLowerCase());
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
    if (n.type === "COMPONENT" || n.type === "INSTANCE") {
      value = true;
    } else if (isExportMarked(n) && !collectionFor(n, memo)) {
      value = true;
    } else if (ELEMENT_NAME.test(n.name) && !collectionFor(n, memo)) {
      value = true;
    } else if (isAtom(n) || hasMaskedChild(n) || n.type === "BOOLEAN_OPERATION") {
      value = true;
    } else if ((n.type === "GROUP" || n.type === "FRAME") && childrenOf(n).length === 1) {
      value = isUnit(childrenOf(n)[0], memo);
    }
  }
  memo.set(n.id, value);
  return value;
}

/** Highest semantic ancestor below the scan root (§3.4). */
function unitRoot(
  start: NodeLike,
  scanRootId: string,
  parentOf: Map<string, NodeLike>,
  memo: Map<string, boolean>,
): NodeLike {
  let cur = start;
  for (;;) {
    // Atomic boundary rule (§3.8.3): Mask groups and BOOLEAN_OPERATION nodes
    // are hard atomic boundaries — unitRoot must not climb out into outer wrappers.
    if (hasMaskedChild(cur) || cur.type === "BOOLEAN_OPERATION") break;
    const parent = parentOf.get(cur.id);
    if (!parent || parent.id === scanRootId) break;
    if (parent.type === "PAGE" || parent.type === "SECTION" || parent.type === "COMPONENT_SET") break;
    if (!isUnit(parent, memo)) break;
    if (CONTAINER_NAME.test(parent.name) && !ELEMENT_NAME.test(parent.name)) break;
    if (hasMaskedChild(parent) || parent.type === "BOOLEAN_OPERATION") break;
    if (collectionFor(parent, memo)) break;
    cur = parent;
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Traversal
// ---------------------------------------------------------------------------

interface Seed {
  node: NodeLike;
  by: DiscoveredBy;
  signals: string[];
  depth: number;
  /** Ambiguous boundary (e.g. a generically named fragment cluster). */
  review?: boolean;
}

interface TraverseCtx {
  granularity: Granularity;
  /** Composite rescue pass: no fallback, no TEXT atoms, no descending into
   *  already-seeded named units except export/component ones. */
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

/** Calculate exact tree depth of a node relative to scanRoot. */
function depthOf(node: NodeLike, scanRootId: string, parentOf: Map<string, NodeLike>): number {
  let depth = 0;
  let cur: NodeLike | undefined = node;
  while (cur && cur.id !== scanRootId) {
    depth++;
    cur = parentOf.get(cur.id);
  }
  return depth;
}

function visitBudget(ctx: TraverseCtx, n: NodeLike): boolean {
  ctx.state.nodesVisited++;
  if (ctx.state.nodesVisited > ctx.budget.maxNodes) {
    if (!ctx.state.truncated) {
      ctx.state.truncated = true;
      ctx.state.warnings.push({
        code: "scan_truncated",
        message: `Node budget (${ctx.budget.maxNodes}) exhausted at "${n.name}". Results may be partial.`,
      });
    }
    return false;
  }
  return true;
}

function collectSeeds(
  scanRoot: NodeLike,
  scanRootId: string,
  ctx: TraverseCtx,
): { seeds: Seed[] } {
  const seeds: Seed[] = [];
  const seedIds = new Set<string>();
  const stack: Array<{ node: NodeLike; depth: number }> = [{ node: scanRoot, depth: 0 }];

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!visitBudget(ctx, node)) break;
    if (node !== scanRoot && !node.visible) continue;

    // Distinct designs first: NO deduping instances by main component.
    // Preserve source nodes including overrides.
    if (node.type === "INSTANCE") {
      if (node.mainComponentId) {
        const id = node.mainComponentId;
        const uses = (ctx.state.instanceUsages.get(id) ?? 0) + 1;
        ctx.state.instanceUsages.set(id, uses);
      }
      seeds.push({ node, by: "heuristic", signals: [...signalsFor(node), "instance"], depth });
      continue;
    }

    if (node.type === "COMPONENT") {
      seeds.push({ node, by: "component_library", signals: [...signalsFor(node), "component"], depth });
      continue;
    }

    // Component sets are catalogs of variants, never one blob (§3.2 #3).
    if (node.type === "COMPONENT_SET") {
      for (const variant of childrenOf(node)) {
        if (!variant.visible) continue;
        ctx.state.parentOf.set(variant.id, node);
        seeds.push({
          node: variant,
          by: "component_library",
          signals: [...signalsFor(variant), "component_variant"],
          depth: depth + 1,
        });
      }
      continue;
    }

    if (node.type === "TEXT" && (!isExportMarked(node) || ctx.compositePass)) continue;

    if (isCohesiveDrawing(node)) {
      seeds.push({ node, by: "heuristic", signals: [...signalsFor(node), "fragment_cluster", "overlapping_composite"], depth, review: GENERIC_NAME.test(node.name) || !childrenOf(node).every(isAtom) });
      continue;
    }

    if (isAtom(node)) {
      if (node.type === "TEXT") continue;
      // Fragment cluster guard: loose shape paths inside a generic wrapper
      // group are scraps of one drawing (real-file evidence: pasted SVG/logo
      // art under "Group N"). The nearest owning container becomes the
      // element instead of exploding it into paths. Aligned catalogs
      // (looksLikeCollection) still split. Atoms directly under a scan root
      // stay individual — asset boards like Frame 2 hold one whole PNG per
      // child, and collapsing one board's assets while splitting another's
      // paths needs evidence neither board provides.
      const carrier = ctx.state.parentOf.get(node.id);
      if (
        carrier &&
        carrier.id !== scanRootId &&
        !collectionFor(carrier, ctx.state.memo) &&
        atomCountWithin(carrier) >= 2
      ) {
        if (!seedIds.has(carrier.id)) {
          seedIds.add(carrier.id);
          const carrierDepth = depthOf(carrier, scanRootId, ctx.state.parentOf);
          seeds.push({
            node: carrier,
            by: "heuristic",
            signals: [...signalsFor(carrier), "fragment_cluster"],
            depth: carrierDepth,
            review: GENERIC_NAME.test(carrier.name),
          });
        }
        continue;
      }
      seedIds.add(node.id);
      seeds.push({
        node,
        by: "heuristic",
        signals: [...signalsFor(node), "atom"],
        depth: depthOf(node, scanRootId, ctx.state.parentOf),
      });
      continue;
    }

    // Mask locks and boolean ops render as one shape — atomic (§3.8.3).
    if (node.type === "BOOLEAN_OPERATION" || hasMaskedChild(node)) {
      seeds.push({ node, by: "heuristic", signals: [...signalsFor(node), "mask_locked"], depth });
      continue;
    }

    if (isExportMarked(node) && !collectionFor(node, ctx.state.memo)) {
      seeds.push({ node, by: "heuristic", signals: [...signalsFor(node), "exportSettings"], depth });
      continue;
    }

    if (node !== scanRoot && ELEMENT_NAME.test(node.name) && !collectionFor(node, ctx.state.memo)) {
      seeds.push({ node, by: "heuristic", signals: [...signalsFor(node), "named_unit"], depth });
      continue;
    }

    if (depth < 64) {
      for (const child of childrenOf(node)) {
        ctx.state.parentOf.set(child.id, node);
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }

  return { seeds };
}

// ---------------------------------------------------------------------------
// Boundary ownership (§3.4 dropNested, §3.8 review bucket)
// ---------------------------------------------------------------------------

interface Candidate {
  node: NodeLike;
  by: DiscoveredBy;
  signals: string[];
  depth: number;
  review?: boolean;
}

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
    if (child.type === "COMPONENT" || child.type === "INSTANCE") count++;
    count += countComponentDescendants(child);
  }
  return count;
}

function dropNested(candidates: Candidate[], parentOf: Map<string, NodeLike>): Candidate[] {
  const sorted = [...candidates].sort((a, b) => a.depth - b.depth || a.node.id.localeCompare(b.node.id));
  const kept: Candidate[] = [];

  for (const cand of sorted) {
    const ancestor = kept.find((k) => isAncestor(k, cand, parentOf));
    if (!ancestor) {
      kept.push(cand);
      continue;
    }
    // Components/instances are atomic: inner candidates are duplicates.
    if (ancestor.node.type === "COMPONENT" || ancestor.node.type === "INSTANCE") continue;

    // A generic wrapper holding several components gives way to the components.
    if (
      (cand.node.type === "COMPONENT" || cand.node.type === "INSTANCE") &&
      (ancestor.node.type === "GROUP" || ancestor.node.type === "FRAME") &&
      !ELEMENT_NAME.test(ancestor.node.name) &&
      countComponentDescendants(ancestor.node) >= 2
    ) {
      kept.splice(kept.indexOf(ancestor), 1);
      kept.push(cand);
      continue;
    }
    // Outermost element wins (§3.4 rule 2).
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
  extraSignals: string[],
  boundary: Decision["boundary"] = "complete_asset",
  reviewRequired = false,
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
      reviewRequired,
    },
    boundingBox: {
      x: Math.round(cand.node.x),
      y: Math.round(cand.node.y),
      width: Math.round(cand.node.width),
      height: Math.round(cand.node.height),
    },
  };
}

export function resolveElements(
  scanRoot: NodeLike,
  parentType: string | undefined,
  options: ResolveCtx,
): DiscoveredElement[] {
  const memo = options.state.memo;
  const parentOf = options.state.parentOf;
  const out: DiscoveredElement[] = [];

  const rootName = scanRoot.name;
  if (isCohesiveDrawing(scanRoot)) {
    return [elementFrom({ node: scanRoot, by: "heuristic", signals: ["overlapping_composite"], depth: 0, review: true }, rootName, scanRoot.id, [], "complete_asset", true)];
  }
  // Whole-frame deliverables are archived with their children unpicked (§3.4).
  if (isSocialPost(scanRoot, parentType)) {
    out.push(
      elementFrom(
        { node: scanRoot, by: "frame_fallback", signals: signalsFor(scanRoot), depth: 0 },
        rootName,
        scanRoot.id,
        ["social_post_whole"],
        "review",
        true,
      ),
    );
    if (options.deepScanComposites) {
      // Pass 2: rescue unique artwork inside the composite, skipping
      // text atoms (§3.8.6).
      const innerSeeds = collectSeeds(
        scanRoot,
        scanRoot.id,
        { ...options, compositePass: true },
      ).seeds;
      const innerCandidates = innerSeeds.map((s) => {
        const rootNode = unitRoot(s.node, scanRoot.id, parentOf, memo);
        return {
          node: rootNode,
          by: s.by,
          signals: s.signals,
          depth: depthOf(rootNode, scanRoot.id, parentOf),
          review: s.review,
        };
      });
      for (const cand of dropNested(innerCandidates, parentOf)) {
        out.push(elementFrom(cand, rootName, scanRoot.id, ["inside_composite"], "complete_asset", cand.review ?? false));
      }
    }
    return out;
  }

  const { seeds } = collectSeeds(scanRoot, scanRoot.id, options);
  const candidates = seeds.map((s) => {
    const rootNode = unitRoot(s.node, scanRoot.id, parentOf, memo);
    return {
      node: rootNode,
      by: s.by,
      signals: s.signals,
      depth: depthOf(rootNode, scanRoot.id, parentOf),
      review: s.review,
    };
  });

  const deduped = new Map<string, Candidate>();
  for (const c of candidates) if (!deduped.has(c.node.id)) deduped.set(c.node.id, c);

  const { minSide, maxLong } = thresholdsFor(options.granularity);
  const passed: Candidate[] = [];
  for (const cand of dropNested([...deduped.values()], parentOf)) {
    const n = cand.node;
    const long = Math.max(n.width, n.height);
    if (Math.min(n.width, n.height) < minSide && long <= maxLong) continue;
    if (long > maxLong) cand.signals = [...cand.signals, "oversize"];
    passed.push(cand);
  }

  if (passed.length > 0) {
    for (const cand of passed) {
      const el = elementFrom(cand, rootName, scanRoot.id, [], "complete_asset", cand.review ?? false);
      if (options.discoveredBy) {
        el.discoveredBy = options.discoveredBy;
        el.decision.signals.push(`discoveredBy:${options.discoveredBy}`);
      }
      out.push(el);
    }
    return out;
  }

  // Nothing survived the filters — archive the whole root rather than
  // silently returning zero (§3.4).
  const rootLong = Math.max(scanRoot.width, scanRoot.height);
  const rootSignals = [
    ...signalsFor(scanRoot),
    "no_children_survived",
    ...(rootLong > thresholdsFor(options.granularity).maxLong ? ["oversize"] : []),
  ];
  out.push(
    elementFrom(
      {
        node: scanRoot,
        by: "frame_fallback",
        signals: rootSignals,
        depth: 0,
      },
      rootName,
      scanRoot.id,
      [],
      "review",
      true,
    ),
  );
  return out;
}

// Resolution context shape shared by scanNodes.

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

export function resolveSelection(
  selected: NodeLike[],
  granularity: Granularity,
): ScanResult {
  const state: ScanState = createScanState();
  const elements: DiscoveredElement[] = [];
  const seenIds = new Set<string>();

  // Explicit selection always whole including overlapping selection sources
  // and duplicates sources unique by ID only.
  for (const node of selected) {
    if (!node.visible) continue;
    if (seenIds.has(node.id)) continue;
    seenIds.add(node.id);
    state.nodesVisited++;
    if (node.type === "INSTANCE" && node.mainComponentId) {
      const uses = (state.instanceUsages.get(node.mainComponentId) ?? 0) + 1;
      state.instanceUsages.set(node.mainComponentId, uses);
    }
    const signals = [...signalsFor(node), "user_selection"];
    elements.push({
      node,
      discoveredBy: "user_selection",
      rootName: node.name,
      scanRootId: node.id,
      depth: 0,
      decision: { boundary: "complete_asset", signals, reviewRequired: false },
      boundingBox: {
        x: Math.round(node.x),
        y: Math.round(node.y),
        width: Math.round(node.width),
        height: Math.round(node.height),
      },
    });
  }

  state.elementsCount = elements.length;

  return {
    elements,
    warnings: state.warnings,
    nodesVisited: state.nodesVisited,
    truncated: state.truncated,
    instanceUsages: Object.fromEntries(state.instanceUsages),
    structureSamples: ["(selection: each node archived whole)"],
  };
}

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

/** Describe a scan root's first level: how many children, what types, named
 *  samples with sizes. Used to answer "where do the loose vectors actually
 *  sit?" when a scan looks wrong. */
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
  const state: ScanState = options.state ?? createScanState();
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
      if (!state.truncated) {
        state.truncated = true;
        state.warnings.push({
          code: "element_budget_reached",
          message: `Element budget (${ctx.budget.maxElements}) reached; remaining roots skipped.`,
        });
      }
      break;
    }
    if (!child.visible) continue;

    // Handle sections (archive-named or nested)
    if (child.type === "SECTION") {
      const named = ARCHIVE_NAME.test(child.name);
      const subDiscoveredBy = options.discoveredBy ?? (named ? "section" : undefined);
      const subChildren = childrenOf(child).filter((c) => c.visible);
      const subResult = scanNodes(child, "SECTION", subChildren, {
        ...options,
        state,
        discoveredBy: subDiscoveredBy,
      });
      elements.push(...subResult.elements);
      structureSamples.push(...subResult.structureSamples);
      continue;
    }

    const resolved = resolveElements(child, parentType, { ...ctx });
    state.elementsCount += resolved.length;
    elements.push(...resolved);
    structureSamples.push(describeRootStructure(child));
  }

  return {
    elements,
    warnings: state.warnings,
    nodesVisited: state.nodesVisited,
    truncated: state.truncated,
    instanceUsages: Object.fromEntries(state.instanceUsages),
    structureSamples,
  };
}

export function scanPage(page: NodeLike, options: ScanOptions): ScanResult {
  return scanNodes(page, "PAGE", childrenOf(page), options);
}
