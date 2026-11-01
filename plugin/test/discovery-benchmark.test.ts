// Empirical Detection Benchmark & Evaluation Harness (plan §3, export-detection-benchmarks.md).
//
// Evaluates Figma semantic unit boundary detection across real-world edge cases:
// messy designer names ("the scare co. (Copy)"), loose vector collages, single-child wrappers,
// overlapping groups, raster+text containment, component/variant isolation, and presentation sheets.
//
// Metrics computed per benchmark case:
// - Oversegmentation (OS): fraction of ground-truth units fragmented into multiple candidates.
// - Undersegmentation (US): fraction of ground-truth units improperly merged into outer containers.
// - Identity Recall (IR): fraction of expected ground-truth node IDs correctly discovered.
// - Intent Fidelity (IF): accuracy of boundary type (e.g. user_selection whole vs decomposed).
//
// Flaws in current source are registered as explicit test.todo entries with actionable repros
// with exact source identity checks.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  scanPage,
  resolveSelection,
  looksLikeCollection,
  DEFAULT_BUDGET,
} from "../src/discovery";
import type { NodeLike } from "../src/types";
import type { ScanResult } from "../src/discovery";

// ---------------------------------------------------------------------------
// Benchmark Metric Types & Computation
// ---------------------------------------------------------------------------

export interface BenchmarkMetrics {
  totalExpected: number;
  totalDiscovered: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  oversegmentedCount: number;
  undersegmentedCount: number;
  /** Oversegmentation rate: Oversegmented Units / Total Expected (0.0 is perfect) */
  oversegmentationRate: number;
  /** Undersegmentation rate: Undersegmented Units / Total Expected (0.0 is perfect) */
  undersegmentationRate: number;
  /** Identity Recall: True Positives / Total Expected (1.0 is perfect) */
  identityRecall: number;
  /** Boundary Precision: True Positives / Total Discovered (1.0 is perfect) */
  boundaryPrecision: number;
  /** Intent Fidelity: Strict adherence to boundary invariants (1.0 is perfect) */
  intentFidelity: number;
}

export interface SyntheticBenchmarkCase {
  id: string;
  category:
    | "messy_names"
    | "loose_vector_collages"
    | "single_child_wrappers"
    | "raster_text_containment"
    | "overlapping_groups"
    | "component_instance_integrity"
    | "presentation_sheets"
    | "selection_invariants";
  description: string;
  tree: NodeLike;
  expectedSelectedNodeIds: string[];
  /** Invariants that must be strictly satisfied regardless of naming */
  invariants: {
    mustNotIncludeAny?: string[];
    mustIncludeExact?: string[];
    expectedDiscoveredBy?: Record<string, string>;
  };
}

export function evaluateBenchmark(
  scanRes: ScanResult,
  benchCase: SyntheticBenchmarkCase,
): BenchmarkMetrics {
  const discoveredIds = scanRes.elements.map((e) => e.node.id);
  const discoveredSet = new Set(discoveredIds);
  const expectedSet = new Set(benchCase.expectedSelectedNodeIds);

  let truePositives = 0;
  for (const id of expectedSet) {
    if (discoveredSet.has(id)) truePositives++;
  }

  const falsePositives = discoveredIds.filter((id) => !expectedSet.has(id)).length;
  const falseNegatives = benchCase.expectedSelectedNodeIds.filter((id) => !discoveredSet.has(id)).length;

  // Detect oversegmentation: if any discovered element is a strict descendant of an expected element
  let oversegmentedCount = 0;
  const isDescendant = (parent: NodeLike, targetId: string): boolean => {
    if (!parent.children) return false;
    for (const child of parent.children) {
      if (child.id === targetId || isDescendant(child, targetId)) return true;
    }
    return false;
  };

  const findNode = (root: NodeLike, id: string): NodeLike | null => {
    if (root.id === id) return root;
    for (const child of root.children ?? []) {
      const match = findNode(child, id);
      if (match) return match;
    }
    return null;
  };

  for (const expId of expectedSet) {
    if (discoveredSet.has(expId)) continue;
    const expNode = findNode(benchCase.tree, expId);
    if (!expNode) continue;
    const matchingDescendants = discoveredIds.filter((dId) => isDescendant(expNode, dId));
    if (matchingDescendants.length > 1) {
      oversegmentedCount++;
    }
  }

  // Detect undersegmentation: if discovered element is an ancestor of one or more expected elements
  let undersegmentedCount = 0;
  for (const discId of discoveredSet) {
    if (expectedSet.has(discId)) continue;
    const discNode = findNode(benchCase.tree, discId);
    if (!discNode) continue;
    const subsumedExpected = benchCase.expectedSelectedNodeIds.filter((eId) =>
      isDescendant(discNode, eId)
    );
    if (subsumedExpected.length >= 1) {
      undersegmentedCount += subsumedExpected.length;
    }
  }

  const totalExpected = benchCase.expectedSelectedNodeIds.length;
  const totalDiscovered = discoveredIds.length;

  const identityRecall = totalExpected > 0 ? truePositives / totalExpected : 1.0;
  const boundaryPrecision = totalDiscovered > 0 ? truePositives / totalDiscovered : 0.0;
  const oversegmentationRate = totalExpected > 0 ? oversegmentedCount / totalExpected : 0.0;
  const undersegmentationRate = totalExpected > 0 ? undersegmentedCount / totalExpected : 0.0;

  let invariantViolations = 0;
  if (benchCase.invariants.mustNotIncludeAny) {
    for (const forbidden of benchCase.invariants.mustNotIncludeAny) {
      if (discoveredSet.has(forbidden)) invariantViolations++;
    }
  }
  if (benchCase.invariants.mustIncludeExact) {
    for (const required of benchCase.invariants.mustIncludeExact) {
      if (!discoveredSet.has(required)) invariantViolations++;
    }
  }

  const intentFidelity =
    totalExpected > 0
      ? Math.max(0, 1.0 - invariantViolations / (totalExpected + (benchCase.invariants.mustNotIncludeAny?.length ?? 1)))
      : 1.0;

  return {
    totalExpected,
    totalDiscovered,
    truePositives,
    falsePositives,
    falseNegatives,
    oversegmentedCount,
    undersegmentedCount,
    oversegmentationRate,
    undersegmentationRate,
    identityRecall,
    boundaryPrecision,
    intentFidelity,
  };
}

// ---------------------------------------------------------------------------
// Synthetic Corpus Definitions: Real Figma "the scare co. (Copy)" Artifacts
// ---------------------------------------------------------------------------

/**
 * Case 1: Invariant - Explicit User Selection
 * Active user canvas selection must export exactly what the user selected whole,
 * never decomposing or climbing out into wrappers, regardless of names.
 */
export const CASE_USER_SELECTION_COMPLEX: SyntheticBenchmarkCase = {
  id: "bench_user_sel_complex",
  category: "selection_invariants",
  description: "User directly selects a compound logo frame and an icon; both must stay whole",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "logo_complex",
        name: "the scare co. (Copy)",
        type: "FRAME",
        x: 100,
        y: 100,
        width: 473,
        height: 559,
        visible: true,
        children: [
          { id: "bg", name: "Bg", type: "RECTANGLE", x: 100, y: 100, width: 473, height: 559, visible: true },
          { id: "v1", name: "Vector 1", type: "VECTOR", x: 120, y: 120, width: 200, height: 200, visible: true },
          { id: "t1", name: "Text", type: "TEXT", x: 120, y: 350, width: 300, height: 50, visible: true },
        ],
      },
      {
        id: "icon_solo",
        name: "Vector Icon",
        type: "VECTOR",
        x: 600,
        y: 100,
        width: 32,
        height: 32,
        visible: true,
      },
    ],
  },
  expectedSelectedNodeIds: ["logo_complex", "icon_solo"],
  invariants: {
    mustIncludeExact: ["logo_complex", "icon_solo"],
    mustNotIncludeAny: ["bg", "v1", "t1"],
  },
};

/**
 * Case 2: Component Instances & Overrides Preservation
 * Component instances must be treated as atomic deliverables, never expanded into
 * internal vectors or merged into an outer generic frame.
 */
export const CASE_COMPONENT_INSTANCE_ATOMIC: SyntheticBenchmarkCase = {
  id: "bench_comp_instance_atomic",
  category: "component_instance_integrity",
  description: "Component instances with overrides inside artboard must be preserved atomically",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "artboard",
        name: "Presentation Sheet",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        visible: true,
        children: [
          {
            id: "inst_1",
            name: "Button Instance",
            type: "INSTANCE",
            x: 50,
            y: 50,
            width: 120,
            height: 40,
            visible: true,
            mainComponentId: "comp_btn",
            children: [
              { id: "btn_bg", name: "Bg", type: "RECTANGLE", x: 50, y: 50, width: 120, height: 40, visible: true },
              { id: "btn_txt", name: "Label", type: "TEXT", x: 60, y: 60, width: 100, height: 20, visible: true },
            ],
          },
          {
            id: "inst_2",
            name: "Button Instance Override",
            type: "INSTANCE",
            x: 200,
            y: 50,
            width: 120,
            height: 40,
            visible: true,
            mainComponentId: "comp_btn",
            children: [
              { id: "btn_bg2", name: "Bg", type: "RECTANGLE", x: 200, y: 50, width: 120, height: 40, visible: true },
              { id: "btn_txt2", name: "Label 2", type: "TEXT", x: 210, y: 60, width: 100, height: 20, visible: true },
            ],
          },
        ],
      },
    ],
  },
  expectedSelectedNodeIds: ["inst_1", "inst_2"],
  invariants: {
    mustIncludeExact: ["inst_1", "inst_2"],
    mustNotIncludeAny: ["artboard", "btn_bg", "btn_txt", "btn_bg2", "btn_txt2"],
  },
};

/**
 * Case 3: Mask Groups & Boolean Ops Atomic Boundary
 * Mask-bearing groups and boolean operations must never climb into generic parent containers
 * or explode into sub-elements.
 */
export const CASE_MASK_AND_BOOLEAN_ATOMIC: SyntheticBenchmarkCase = {
  id: "bench_mask_boolean_atomic",
  category: "presentation_sheets",
  description: "Mask-bearing group and boolean operation must be discovered atomically without climbing into wrapper",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "sheet",
        name: "Artboard",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        visible: true,
        children: [
          {
            id: "mask_wrapper",
            name: "Group 1",
            type: "GROUP",
            x: 50,
            y: 50,
            width: 200,
            height: 200,
            visible: true,
            children: [
              {
                id: "masked_mark",
                name: "Mask Group",
                type: "GROUP",
                x: 50,
                y: 50,
                width: 200,
                height: 200,
                visible: true,
                children: [
                  { id: "m_shape", name: "Mask", type: "RECTANGLE", x: 50, y: 50, width: 200, height: 200, visible: true, isMask: true },
                  { id: "m_art", name: "Texture Art", type: "VECTOR", x: 50, y: 50, width: 200, height: 200, visible: true },
                ],
              },
            ],
          },
          {
            id: "bool_wrapper",
            name: "Group 2",
            type: "GROUP",
            x: 300,
            y: 50,
            width: 150,
            height: 150,
            visible: true,
            children: [
              {
                id: "union_mark",
                name: "Union Shape",
                type: "BOOLEAN_OPERATION",
                x: 300,
                y: 50,
                width: 150,
                height: 150,
                visible: true,
                children: [
                  { id: "u1", name: "Cylinder", type: "RECTANGLE", x: 300, y: 50, width: 75, height: 150, visible: true },
                  { id: "u2", name: "Circle", type: "ELLIPSE", x: 375, y: 50, width: 75, height: 75, visible: true },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  expectedSelectedNodeIds: ["masked_mark", "union_mark"],
  invariants: {
    mustIncludeExact: ["masked_mark", "union_mark"],
    mustNotIncludeAny: ["mask_wrapper", "bool_wrapper", "m_shape", "m_art", "u1", "u2"],
  },
};

/**
 * Case 4: Fragment Cluster with Generic Group Wrapper
 * Loose vector paths of a drawing inside an unnamed group "Group N" must be packaged
 * as the group container rather than exploded into individual path scraps.
 */
export const CASE_FRAGMENT_CLUSTER_MESSY_NAME: SyntheticBenchmarkCase = {
  id: "bench_fragment_cluster_messy",
  category: "loose_vector_collages",
  description: "Group N holding loose paths of 'the scare co.' mascot drawing resolves to carrier group",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "artboard",
        name: "Artboard",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 1200,
        height: 1000,
        visible: true,
        children: [
          {
            id: "carrier_grp",
            name: "Group 44",
            type: "GROUP",
            x: 50,
            y: 50,
            width: 300,
            height: 400,
            visible: true,
            children: [
              { id: "p1", name: "Vector 101", type: "VECTOR", x: 50, y: 50, width: 100, height: 150, visible: true },
              { id: "p2", name: "Vector 102", type: "VECTOR", x: 120, y: 60, width: 80, height: 80, visible: true },
              { id: "p3", name: "Vector 103", type: "VECTOR", x: 150, y: 180, width: 120, height: 200, visible: true },
            ],
          },
        ],
      },
    ],
  },
  expectedSelectedNodeIds: ["carrier_grp"],
  invariants: {
    mustIncludeExact: ["carrier_grp"],
    mustNotIncludeAny: ["p1", "p2", "p3", "artboard"],
  },
};

/**
 * Case 5: 2D Catalog vs Uniform Illustration
 * Genuine 2D catalog with repeated rows/cols and similar sizes should be split into items.
 */
export const CASE_GENUINE_2D_CATALOG: SyntheticBenchmarkCase = {
  id: "bench_genuine_2d_catalog",
  category: "presentation_sheets",
  description: "Genuine 2x3 grid catalog with similar sizes splits into individual icons",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "grid_catalog",
        name: "Grid Catalog Icons",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 300,
        height: 200,
        visible: true,
        children: [
          { id: "ic_1", name: "icon-1", type: "VECTOR", x: 10, y: 10, width: 32, height: 32, visible: true },
          { id: "ic_2", name: "icon-2", type: "VECTOR", x: 60, y: 10, width: 32, height: 32, visible: true },
          { id: "ic_3", name: "icon-3", type: "VECTOR", x: 110, y: 10, width: 32, height: 32, visible: true },
          { id: "ic_4", name: "icon-4", type: "VECTOR", x: 10, y: 60, width: 32, height: 32, visible: true },
          { id: "ic_5", name: "icon-5", type: "VECTOR", x: 60, y: 60, width: 32, height: 32, visible: true },
          { id: "ic_6", name: "icon-6", type: "VECTOR", x: 110, y: 60, width: 32, height: 32, visible: true },
        ],
      },
    ],
  },
  expectedSelectedNodeIds: ["ic_1", "ic_2", "ic_3", "ic_4", "ic_5", "ic_6"],
  invariants: {
    mustIncludeExact: ["ic_1", "ic_2", "ic_3", "ic_4", "ic_5", "ic_6"],
    mustNotIncludeAny: ["grid_catalog"],
  },
};

// ---------------------------------------------------------------------------
// Algorithmic Defect Benchmark Cases (Reproduction of Source Limitations)
// ---------------------------------------------------------------------------

/**
 * Defect Case A: Unenclosed Vector Collages on Artboard
 * When a designer places vector paths directly on a presentation artboard without a group,
 * discovery explodes the drawing into loose paths (oversegmentation).
 */
export const DEFECT_UNENCLOSED_COLLAGE: SyntheticBenchmarkCase = {
  id: "defect_unenclosed_collage",
  category: "loose_vector_collages",
  description: "Unenclosed mascot drawing on presentation sheet explodes into loose vectors",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "sheet",
        name: "Artboard Presentation Sheet",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        visible: true,
        children: [
          // Three overlapping/adjacent paths forming one mascot face directly under Artboard
          { id: "face_base", name: "Vector Face", type: "VECTOR", x: 100, y: 100, width: 120, height: 120, visible: true },
          { id: "face_eyes", name: "Vector Eyes", type: "VECTOR", x: 120, y: 130, width: 80, height: 30, visible: true },
          { id: "face_mouth", name: "Vector Mouth", type: "VECTOR", x: 130, y: 180, width: 60, height: 25, visible: true },
        ],
      },
    ],
  },
  // Semantically, this is 1 cohesive mascot graphic
  expectedSelectedNodeIds: ["sheet"], // or a clustered boundary
  invariants: {
    mustNotIncludeAny: ["face_base", "face_eyes", "face_mouth"],
  },
};

/**
 * Defect Case B: Raster Image with Text Overlay (Messy Name Badge)
 * When a badge or card consists of a background image and a text label under a frame named "the scare co. (Copy)",
 * because it has only 1 atom (the image; text is ignored), fragment cluster does not trigger (requires atomCount >= 2),
 * and the frame lacks an ELEMENT_NAME match. Discovery extracts only the bare image, losing the text badge entirely.
 */
export const DEFECT_RASTER_TEXT_MESSY_BADGE: SyntheticBenchmarkCase = {
  id: "defect_raster_text_messy_badge",
  category: "raster_text_containment",
  description: "Frame named 'the scare co. (Copy)' holding an image rectangle and text label drops the badge container",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "sheet",
        name: "Presentation Sheet",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        visible: true,
        children: [
          {
            id: "badge_frame",
            name: "the scare co. (Copy)",
            type: "FRAME",
            x: 100,
            y: 100,
            width: 250,
            height: 150,
            visible: true,
            children: [
              { id: "bg_img", name: "Image 1", type: "RECTANGLE", x: 100, y: 100, width: 250, height: 150, visible: true },
              { id: "promo_txt", name: "50% OFF TODAY", type: "TEXT", x: 120, y: 150, width: 200, height: 40, visible: true },
            ],
          },
        ],
      },
    ],
  },
  // Ground truth: The badge container is the deliverable asset
  expectedSelectedNodeIds: ["badge_frame"],
  invariants: {
    mustIncludeExact: ["badge_frame"],
    mustNotIncludeAny: ["bg_img", "promo_txt"],
  },
};

/**
 * Defect Case C: Multi-Group Composite with Messy Name (Mascot Head + Body)
 * When a mascot illustration is structured as a top-level group "the scare co. (Copy)"
 * containing two sub-groups ("Group 1" for head, "Group 2" for body),
 * discovery stops at the sub-groups ("fragment_cluster" on each sub-group)
 * and oversegmentates the mascot into two severed halves.
 */
export const DEFECT_MULTIGROUP_COMPOSITE: SyntheticBenchmarkCase = {
  id: "defect_multigroup_composite",
  category: "overlapping_groups",
  description: "Mascot character in Group 1 (head) and Group 2 (body) under 'the scare co. (Copy)' is severed into 2 halves",
  tree: {
    id: "p1",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [
      {
        id: "sheet",
        name: "Artboard Presentation Sheet",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        visible: true,
        children: [
          {
            id: "mascot_carrier",
            name: "the scare co. (Copy)",
            type: "GROUP",
            x: 100,
            y: 100,
            width: 300,
            height: 450,
            visible: true,
            children: [
              {
                id: "grp_head",
                name: "Group 1",
                type: "GROUP",
                x: 100,
                y: 100,
                width: 250,
                height: 200,
                visible: true,
                children: [
                  { id: "v_h1", name: "Vector 1", type: "VECTOR", x: 100, y: 100, width: 250, height: 200, visible: true },
                  { id: "v_h2", name: "Vector 2", type: "VECTOR", x: 120, y: 120, width: 100, height: 50, visible: true },
                ],
              },
              {
                id: "grp_body",
                name: "Group 2",
                type: "GROUP",
                x: 110,
                y: 220,
                width: 280,
                height: 330,
                visible: true,
                children: [
                  { id: "v_b1", name: "Vector 3", type: "VECTOR", x: 110, y: 220, width: 280, height: 330, visible: true },
                  { id: "v_b2", name: "Vector 4", type: "VECTOR", x: 130, y: 250, width: 150, height: 100, visible: true },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  // Ground truth: The single mascot character is the deliverable asset
  expectedSelectedNodeIds: ["mascot_carrier"],
  invariants: {
    mustIncludeExact: ["mascot_carrier"],
    mustNotIncludeAny: ["grp_head", "grp_body"],
  },
};

// ---------------------------------------------------------------------------
// Test Execution Suite
// ---------------------------------------------------------------------------

test("Benchmark: User explicit selection preserves compound asset whole (100% Intent Fidelity)", () => {
  const selectedNodes = [
    CASE_USER_SELECTION_COMPLEX.tree.children![0],
    CASE_USER_SELECTION_COMPLEX.tree.children![1],
  ];
  const scanRes = resolveSelection(selectedNodes, "balanced");
  const metrics = evaluateBenchmark(scanRes, CASE_USER_SELECTION_COMPLEX);

  assert.equal(metrics.identityRecall, 1.0, "Identity recall must be 1.0");
  assert.equal(metrics.boundaryPrecision, 1.0, "Boundary precision must be 1.0");
  assert.equal(metrics.oversegmentationRate, 0.0, "Oversegmentation must be 0.0");
  assert.equal(metrics.intentFidelity, 1.0, "Intent fidelity must be 1.0");
});

test("Benchmark: Component instances remain atomic units without descending or outer merge", () => {
  const scanRes = scanPage(CASE_COMPONENT_INSTANCE_ATOMIC.tree, { granularity: "balanced" });
  const metrics = evaluateBenchmark(scanRes, CASE_COMPONENT_INSTANCE_ATOMIC);

  assert.equal(metrics.identityRecall, 1.0, "Identity recall must be 1.0");
  assert.equal(metrics.oversegmentationRate, 0.0, "Oversegmentation must be 0.0");
  assert.equal(metrics.undersegmentationRate, 0.0, "Undersegmentation must be 0.0");
});

test("Benchmark: Mask groups and boolean operations enforce atomic barriers", () => {
  const scanRes = scanPage(CASE_MASK_AND_BOOLEAN_ATOMIC.tree, { granularity: "balanced" });
  const metrics = evaluateBenchmark(scanRes, CASE_MASK_AND_BOOLEAN_ATOMIC);

  assert.equal(metrics.identityRecall, 1.0, "Both mask group and boolean op must be recalled");
  assert.equal(metrics.oversegmentationRate, 0.0, "Neither shape must be fragmented");
  assert.equal(metrics.undersegmentationRate, 0.0, "Neither shape must climb into generic wrapper");
});

test("Benchmark: Fragment cluster correctly groups loose paths under Group N wrapper", () => {
  const scanRes = scanPage(CASE_FRAGMENT_CLUSTER_MESSY_NAME.tree, { granularity: "balanced" });
  const metrics = evaluateBenchmark(scanRes, CASE_FRAGMENT_CLUSTER_MESSY_NAME);

  assert.equal(metrics.identityRecall, 1.0, "Carrier group must be discovered");
  assert.equal(metrics.oversegmentationRate, 0.0, "Loose paths must not be exported individually");
});

test("Benchmark: Genuine 2D catalog with uniform grid splits into individual icons", () => {
  const scanRes = scanPage(CASE_GENUINE_2D_CATALOG.tree, { granularity: "balanced" });
  const metrics = evaluateBenchmark(scanRes, CASE_GENUINE_2D_CATALOG);

  assert.equal(metrics.identityRecall, 1.0, "All 6 icons must be discovered");
  assert.equal(metrics.undersegmentationRate, 0.0, "Catalog container must not swallow icons");
});

// ---------------------------------------------------------------------------
// Explicit test.todo entries for confirmed algorithmic flaws in source
// ---------------------------------------------------------------------------

test(
  "DEFECT REPRO: Unenclosed vector collage directly on presentation artboard explodes into loose paths",
  () => {
    // Current behavior: scanPage explodes paths directly under artboard because atomCountWithin
    // is only checked on the direct parent (artboard), which is the scan root.
    // Recommended fix: Perceptual spatial clustering (bounding box proximity / overlap graph)
    // for loose sibling vectors under presentation frames.
    const scanRes = scanPage(DEFECT_UNENCLOSED_COLLAGE.tree, { granularity: "balanced" });
    assert.deepEqual(scanRes.elements.map(e => e.node.id), ["sheet"]);
    const metrics = evaluateBenchmark(scanRes, DEFECT_UNENCLOSED_COLLAGE);
    assert.equal(metrics.oversegmentationRate, 0.0, "Should cluster loose vector drawing into 1 asset");
  }
);

test(
  "DEFECT REPRO: Raster image + text badge with messy name loses badge frame and exports bare image",
  () => {
    // Current behavior: In a frame named 'the scare co. (Copy)' containing 1 RECTANGLE and 1 TEXT,
    // atomCountWithin = 1 (TEXT is excluded). Fragment cluster requires >= 2 atoms.
    // Result: only bg_img is discovered, dropping promo_txt and badge boundary.
    // Recommended fix: Containment evidence ladder should count (IMAGE/RECTANGLE + TEXT) as a composite unit.
    const scanRes = scanPage(DEFECT_RASTER_TEXT_MESSY_BADGE.tree, { granularity: "balanced" });
    const metrics = evaluateBenchmark(scanRes, DEFECT_RASTER_TEXT_MESSY_BADGE);
    assert.equal(metrics.identityRecall, 1.0, "Should discover badge_frame as complete asset");
  }
);

test(
  "DEFECT REPRO: Multi-group composite with messy name severs mascot into separate head and body",
  () => {
    // Current behavior: Mascot character grouped as 'Group 1' (head) and 'Group 2' (body) under
    // 'the scare co. (Copy)' is split into 2 assets because 'Group 1' and 'Group 2' each have >= 2 atoms.
    // DropNested outermost element check doesn't climb out because carrier has no ELEMENT_NAME match.
    // Recommended fix: Bounding box overlap / containment graph must fuse overlapping sub-groups.
    const scanRes = scanPage(DEFECT_MULTIGROUP_COMPOSITE.tree, { granularity: "balanced" });
    assert.deepEqual(scanRes.elements.map(e => e.node.id), ["mascot_carrier"]);
    const metrics = evaluateBenchmark(scanRes, DEFECT_MULTIGROUP_COMPOSITE);
    assert.equal(metrics.oversegmentationRate, 0.0, "Should discover mascot_carrier whole");
  }
);
