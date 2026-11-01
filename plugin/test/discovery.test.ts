// Boundary-decision tests for the discovery engine (plan §3 + §3.8).
// Each fixture case asserts: element count, discoveredBy values, node identities,
// review flags, and the evidence recorded in `decision.signals`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { looksLikeCollection, resolveSelection, scanPage, type DiscoveredElement } from "../src/discovery";
import type { Granularity, NodeLike } from "../src/types";

// ---------------------------------------------------------------------------
// Fixture plumbing
// ---------------------------------------------------------------------------

interface FixtureCase {
  name: string;
  description: string;
  granularity: Granularity;
  tree: NodeLike;
  expected: { elementCount: number; discoveredBy: string[]; sampleType: string; flag?: string };
}

const fixtures: FixtureCase[] = (
  JSON.parse(readFileSync(new URL("./fixtures/trees.json", import.meta.url), "utf8")) as {
    cases: FixtureCase[];
  }
).cases;

function run(caseName: string, overrides?: Partial<Pick<FixtureCase, "granularity">>) {
  const fixture = fixtures.find((f) => f.name === caseName);
  assert.ok(fixture, `fixture ${caseName} missing`);
  const result = scanPage(fixture.tree, {
    granularity: overrides?.granularity ?? fixture.granularity,
  });
  return { fixture, result };
}

const ids = (els: DiscoveredElement[]) => els.map((e) => e.node.id).sort();

// ---------------------------------------------------------------------------
// Decisions per fixture
// ---------------------------------------------------------------------------

test("icon-row: each icon is its own element", () => {
  const { result } = run("icon-row");
  assert.equal(result.elements.length, 2);
  assert.deepEqual(ids(result.elements), ["2:1", "2:2"]);
  for (const el of result.elements) {
    assert.equal(el.discoveredBy, "heuristic");
    assert.equal(el.decision.boundary, "complete_asset");
    assert.equal(el.decision.reviewRequired, false);
    assert.ok(el.decision.signals.includes("atom"));
  }
});

test("component-set: variants are separate, duplicate instance is preserved with overrides", () => {
  const { result } = run("component-set");
  assert.deepEqual(ids(result.elements), ["10:2", "10:3", "11:2"]);
  const variant1 = result.elements.find((e) => e.node.id === "10:2")!;
  const variant2 = result.elements.find((e) => e.node.id === "10:3")!;
  const instance = result.elements.find((e) => e.node.id === "11:2")!;

  assert.equal(variant1.discoveredBy, "component_library");
  assert.ok(variant1.decision.signals.includes("component_variant"));
  assert.equal(variant2.discoveredBy, "component_library");
  assert.ok(variant2.decision.signals.includes("component_variant"));

  // The instance of btn-primary must be preserved to retain distinct design and overrides.
  assert.ok(instance, "instance must be preserved");
  assert.equal(instance.discoveredBy, "heuristic");
  assert.equal(result.instanceUsages["btn-primary"], 1);
});

test("component-set: multiple instances of unqueued components are preserved", () => {
  const { fixture } = run("component-set");
  // Add two instances of a component that is never queued in this scan.
  fixture.tree.children![1].children!.push({
    id: "11:9",
    name: "btn-primary/instance-2",
    type: "INSTANCE",
    x: 200,
    y: 24,
    width: 120,
    height: 40,
    visible: true,
    mainComponentId: "external-comp",
  });
  fixture.tree.children![1].children!.push({
    id: "11:10",
    name: "btn-primary/instance-3",
    type: "INSTANCE",
    x: 300,
    y: 24,
    width: 120,
    height: 40,
    visible: true,
    mainComponentId: "external-comp",
  });
  const result = scanPage(fixture.tree, { granularity: "balanced" });
  const external = result.elements.filter((e) => e.node.mainComponentId === "external-comp");
  assert.equal(external.length, 2, "both instances of external-comp are preserved");
  assert.equal(result.instanceUsages["external-comp"], 2);
});

test("nested-wrappers: containers stop the climb; the mark is the element", () => {
  const { result } = run("nested-wrappers");
  assert.deepEqual(ids(result.elements), ["20:4"]);
  const el = result.elements[0];
  assert.equal(el.discoveredBy, "heuristic");
  assert.equal(el.decision.reviewRequired, false);
  assert.equal(el.boundingBox.width, 100);
});

test("tiny-noise: nothing survives the size filter, the frame falls back with review", () => {
  const { result } = run("tiny-noise");
  assert.deepEqual(ids(result.elements), ["30:1"]);
  const el = result.elements[0];
  assert.equal(el.discoveredBy, "frame_fallback");
  assert.equal(el.decision.boundary, "review");
  assert.equal(el.decision.reviewRequired, true);
  assert.ok(el.decision.signals.includes("no_children_survived"));
});

test("section-named-archive: naming convention wins discoveredBy", () => {
  const { result } = run("section-named-archive");
  assert.deepEqual(ids(result.elements), ["41:1", "41:2"]);
  for (const el of result.elements) {
    assert.equal(el.discoveredBy, "section");
    assert.ok(el.decision.signals.includes("atom"));
  }
});

test("oversize-frame: whole frame fallback, oversize recorded, still exported", () => {
  const { result } = run("oversize-frame");
  assert.deepEqual(ids(result.elements), ["50:1"]);
  const el = result.elements[0];
  assert.equal(el.discoveredBy, "frame_fallback");
  assert.equal(el.decision.reviewRequired, true);
  assert.ok(el.decision.signals.includes("oversize"));
});

test("social-post: pass 1 archive whole + pass 2 rescues the logo instance", () => {
  const { result } = run("social-post");
  const post = result.elements.find((e) => e.node.id === "60:1");
  const logo = result.elements.find((e) => e.node.id === "60:3");
  assert.ok(post, "whole social post archived");
  assert.ok(logo, "unique artwork inside the post is rescued");
  assert.equal(post.discoveredBy, "frame_fallback");
  assert.equal(post.decision.reviewRequired, true);
  assert.ok(post.decision.signals.includes("social_post_whole"));
  assert.equal(logo.discoveredBy, "heuristic");
  assert.ok(logo.decision.signals.includes("inside_composite"));
  // The TEXT child is content, never a standalone element.
  assert.ok(!result.elements.some((e) => e.node.id === "60:2"));
});

test("social-post: deepScanComposites=false archives only the whole frame", () => {
  const { result } = run("social-post", { granularity: "balanced" });
  const only = scanPage(
    fixtures.find((f) => f.name === "social-post")!.tree,
    { granularity: "balanced", deepScanComposites: false },
  );
  assert.deepEqual(ids(only.elements), ["60:1"]);
  void result;
});

test("social-post: section accepts whole-post boundaries and ignores small platform icons", () => {
  const section: NodeLike = {
    id: "social-section", name: "Campaign", type: "SECTION", x: 0, y: 0,
    width: 1200, height: 900, visible: true,
    children: [
      {
        id: "section-post", name: "Campaign artwork", type: "FRAME", x: 0, y: 0,
        width: 1080, height: 1350, visible: true,
        children: [
          { id: "section-logo", name: "logo", type: "VECTOR", x: 20, y: 20, width: 80, height: 80, visible: true },
        ],
      },
      { id: "small-twitter", name: "Twitter Icon", type: "FRAME", x: 1100, y: 0, width: 24, height: 24, visible: true,
        children: [{ id: "small-twitter-shape", name: "shape", type: "VECTOR", x: 0, y: 0, width: 24, height: 24, visible: true }] },
    ],
  };

  const result = scanPage({
    id: "social-page", name: "Page", type: "PAGE", x: 0, y: 0, width: 0, height: 0,
    visible: true, children: [section],
  }, { granularity: "balanced" });

  assert.ok(result.elements.some((element) => element.node.id === "section-post"), "whole post is archived");
  assert.ok(result.elements.some((element) => element.node.id === "section-logo"), "artwork rescue remains enabled");
  assert.ok(!result.elements.some((element) => element.node.id === "small-twitter"), "small named icon is not a post");
});

test("masked-group: mask-bearing group is atomic and never split", () => {
  const { result } = run("masked-group");
  assert.deepEqual(ids(result.elements), ["70:2"]);
  const el = result.elements[0];
  assert.equal(el.decision.reviewRequired, false);
  assert.ok(el.decision.signals.includes("mask_locked"));
  assert.ok(!result.elements.some((e) => e.node.id === "70:4"));
});

test("atomic boundary: mask group does not climb out into single-child generic wrapper", () => {
  // Graph: PAGE -> ArtboardFRAME -> boxFRAME (single child) -> maskGROUP (mask ellipse + photo)
  const maskEllipse: NodeLike = {
    id: "mask-ellipse",
    name: "mask-shape",
    type: "ELLIPSE",
    x: 0,
    y: 0,
    width: 64,
    height: 64,
    visible: true,
    isMask: true,
  };
  const photo: NodeLike = {
    id: "photo-rect",
    name: "photo",
    type: "RECTANGLE",
    x: 0,
    y: 0,
    width: 64,
    height: 64,
    visible: true,
  };
  const maskGroup: NodeLike = {
    id: "mask-group-avatar",
    name: "AvatarMaskGroup",
    type: "GROUP",
    x: 0,
    y: 0,
    width: 64,
    height: 64,
    visible: true,
    children: [maskEllipse, photo],
  };
  const boxFrame: NodeLike = {
    id: "box-frame-1",
    name: "box",
    type: "FRAME",
    x: 10,
    y: 10,
    width: 64,
    height: 64,
    visible: true,
    children: [maskGroup],
  };
  const artboard: NodeLike = {
    id: "artboard-mask-test",
    name: "Artboard",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 400,
    height: 400,
    visible: true,
    children: [boxFrame],
  };
  const page: NodeLike = {
    id: "page-mask-test",
    name: "Page",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [artboard],
  };

  const result = scanPage(page, { granularity: "balanced" });

  // Expected boundary is maskGROUP (mask-group-avatar), NOT boxFRAME (box-frame-1)
  assert.equal(result.elements.length, 1);
  assert.equal(
    result.elements[0].node.id,
    "mask-group-avatar",
    "mask group must remain atomic boundary and not climb into single-child box wrapper",
  );
  assert.ok(result.elements[0].decision.signals.includes("mask_locked"));
});

test("atomic boundary: BOOLEAN_OPERATION does not climb out into single-child generic wrapper", () => {
  // Graph: PAGE -> ArtboardFRAME -> boxFRAME (single child) -> unionOp (BOOLEAN_OPERATION)
  const rectA: NodeLike = {
    id: "bool-rect-a",
    name: "rect-a",
    type: "RECTANGLE",
    x: 0,
    y: 0,
    width: 40,
    height: 40,
    visible: true,
  };
  const rectB: NodeLike = {
    id: "bool-rect-b",
    name: "rect-b",
    type: "RECTANGLE",
    x: 20,
    y: 0,
    width: 40,
    height: 40,
    visible: true,
  };
  const unionOp: NodeLike = {
    id: "bool-union-1",
    name: "Union",
    type: "BOOLEAN_OPERATION",
    x: 0,
    y: 0,
    width: 60,
    height: 40,
    visible: true,
    children: [rectA, rectB],
  };
  const boxFrame: NodeLike = {
    id: "box-frame-bool",
    name: "box",
    type: "FRAME",
    x: 10,
    y: 10,
    width: 60,
    height: 40,
    visible: true,
    children: [unionOp],
  };
  const artboard: NodeLike = {
    id: "artboard-bool-test",
    name: "Artboard",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 400,
    height: 400,
    visible: true,
    children: [boxFrame],
  };
  const page: NodeLike = {
    id: "page-bool-test",
    name: "Page",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [artboard],
  };

  const result = scanPage(page, { granularity: "balanced" });

  // Expected boundary is unionOp (bool-union-1), NOT boxFRAME (box-frame-bool)
  assert.equal(result.elements.length, 1);
  assert.equal(
    result.elements[0].node.id,
    "bool-union-1",
    "BOOLEAN_OPERATION must remain atomic boundary and not climb into single-child box wrapper",
  );
  assert.ok(result.elements[0].decision.signals.includes("mask_locked"));
});

test("export-slice: export settings mark the boundary regardless of the name", () => {
  const { result } = run("export-slice");
  assert.deepEqual(ids(result.elements), ["80:2"]);
  const el = result.elements[0];
  assert.ok(el.decision.signals.includes("exportSettings"));
  assert.equal(el.decision.boundary, "complete_asset");
});

test("fragment-cluster: download packs are the elements, not their loose paths", () => {
  const { result } = run("fragment-cluster");
  assert.deepEqual(ids(result.elements).sort(), ["90:10", "90:2", "90:6"]);
  assert.ok(result.elements.every((el) => el.decision.signals.includes("fragment_cluster")));
  // carriers with usable names are confident; default Figma names go to review
  const named = ["90:2", "90:6"];
  for (const id of named) {
    const el = result.elements.find((e) => e.node.id === id)!;
    assert.ok(!el.decision.reviewRequired, id);
  }
  const wrapper = result.elements.find((e) => e.node.id === "90:10")!;
  assert.ok(wrapper.decision.reviewRequired);
  // unchanged expected boundaries
  assert.ok(!result.elements.some((e) => ["90:1", "90:3", "90:4", "90:5", "90:7", "90:8", "90:9", "90:11", "90:12"].includes(e.node.id)));
});

test("user selection archives nodes whole, no explosion", () => {
  const sel: NodeLike[] = [
    { id: "9:1", name: "icon/pin", type: "VECTOR", x: 0, y: 0, width: 12, height: 12, visible: true },
  ];
  const result = resolveSelection(sel, "balanced");
  assert.equal(result.elements.length, 1);
  assert.equal(result.elements[0].discoveredBy, "user_selection");
  assert.equal(result.elements[0].node.width, 12); // size filters skipped
  assert.ok(result.elements[0].decision.signals.includes("user_selection"));
});

test("user selection: keeps overlapping selection sources whole and dedupes duplicates by ID only", () => {
  const childNode: NodeLike = {
    id: "sel:child",
    name: "Child Button",
    type: "COMPONENT",
    x: 10,
    y: 10,
    width: 80,
    height: 32,
    visible: true,
  };
  const parentFrame: NodeLike = {
    id: "sel:parent",
    name: "Parent Card",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 200,
    height: 200,
    visible: true,
    children: [childNode],
  };

  // Selection containing parent, child (overlapping), and a duplicate reference to parent
  const duplicateParent: NodeLike = { ...parentFrame };
  const selection: NodeLike[] = [parentFrame, childNode, duplicateParent];

  const result = resolveSelection(selection, "balanced");

  // Must contain both parent and child (overlapping selection sources kept whole),
  // but duplicateParent must be deduped (unique by ID only)
  assert.equal(result.elements.length, 2, "must have exactly 2 elements (parent and child)");
  const elementIds = result.elements.map((e) => e.node.id).sort();
  assert.deepEqual(elementIds, ["sel:child", "sel:parent"]);

  for (const el of result.elements) {
    assert.equal(el.discoveredBy, "user_selection");
    assert.equal(el.decision.boundary, "complete_asset");
  }
});

test("carrier depth: records accurate tree depth of carrier rather than parent lookup", () => {
  // Tree: Page -> Frame (scan root, depth 0) -> Container Group (depth 1) -> carrier Group (depth 2) -> loose vectors (depth 3)
  const carrier: NodeLike = {
    id: "carrier-1",
    name: "drawing-1",
    type: "GROUP",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    visible: true,
    children: [
      { id: "vec-1", name: "path-1", type: "VECTOR", x: 0, y: 0, width: 30, height: 30, visible: true },
      { id: "vec-2", name: "path-2", type: "VECTOR", x: 40, y: 0, width: 30, height: 30, visible: true },
    ],
  };

  const container: NodeLike = {
    id: "container-1",
    name: "wrapper-group",
    type: "GROUP",
    x: 0,
    y: 0,
    width: 120,
    height: 120,
    visible: true,
    children: [carrier],
  };

  const scanRoot: NodeLike = {
    id: "artboard-1",
    name: "Artboard",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 500,
    height: 500,
    visible: true,
    children: [container],
  };

  const page: NodeLike = {
    id: "page-carrier",
    name: "Page",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [scanRoot],
  };

  const result = scanPage(page, { granularity: "balanced" });
  const carrierEl = result.elements.find((e) => e.node.id === "carrier-1");
  assert.ok(carrierEl, "carrier should be discovered as element");
  assert.ok(carrierEl.decision.signals.includes("fragment_cluster"));
  // Depth of carrier relative to scanRoot (artboard-1): container is 1 hop, carrier is 2 hops
  assert.equal(carrierEl.depth, 2, "carrier depth must accurately reflect hops from scanRoot");
});

test("2D catalogs: conservative evidence recognizes 2D grid with similar sizes and collection signals", () => {
  // Create a 2D catalog: 2 rows of 3 items (6 items total), 40x40 each, in a frame named "Icon Grid"
  const gridItems: NodeLike[] = [];
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 3; col++) {
      gridItems.push({
        id: `grid-item-${row}-${col}`,
        name: `icon-${row}-${col}`,
        type: "VECTOR",
        x: col * 60,
        y: row * 60,
        width: 40,
        height: 40,
        visible: true,
      });
    }
  }

  const gridCatalog: NodeLike = {
    id: "catalog-frame",
    name: "Icon Grid",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 200,
    height: 140,
    visible: true,
    children: gridItems,
  };

  const artboard: NodeLike = {
    id: "artboard-grid",
    name: "Artboard",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 600,
    height: 600,
    visible: true,
    children: [gridCatalog],
  };

  const page: NodeLike = {
    id: "page-grid",
    name: "Page",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [artboard],
  };

  const result = scanPage(page, { granularity: "balanced" });
  // Because it is a 2D catalog, it should split into 6 individual icons instead of archiving catalog-frame as 1 blob
  assert.equal(result.elements.length, 6, "2D catalog must split into individual elements");
  for (const el of result.elements) {
    assert.ok(el.node.id.startsWith("grid-item-"));
  }
});

test("2D catalogs: illustration with multiple paths of different sizes is NOT treated as a collection", () => {
  // 6 paths of varying sizes, irregular positions (a complex drawing)
  const illustration: NodeLike = {
    id: "illus-1",
    name: "hero-illustration",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 400,
    height: 400,
    visible: true,
    children: [
      { id: "p1", name: "head", type: "VECTOR", x: 100, y: 50, width: 80, height: 90, visible: true },
      { id: "p2", name: "body", type: "VECTOR", x: 80, y: 140, width: 120, height: 180, visible: true },
      { id: "p3", name: "arm-left", type: "VECTOR", x: 40, y: 150, width: 40, height: 100, visible: true },
      { id: "p4", name: "arm-right", type: "VECTOR", x: 200, y: 150, width: 35, height: 95, visible: true },
      { id: "p5", name: "eye-left", type: "VECTOR", x: 120, y: 80, width: 10, height: 8, visible: true },
      { id: "p6", name: "eye-right", type: "VECTOR", x: 150, y: 80, width: 10, height: 8, visible: true },
    ],
  };

  const artboard: NodeLike = {
    id: "artboard-illus",
    name: "Artboard",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 600,
    height: 600,
    visible: true,
    children: [illustration],
  };

  const page: NodeLike = {
    id: "page-illus",
    name: "Page",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [artboard],
  };

  const result = scanPage(page, { granularity: "balanced" });
  // The illustration is a unified deliverable (named hero-illustration), not a collection of 6 separate deliverables
  assert.equal(result.elements.length, 1, "illustration must stay whole as 1 element");
  assert.equal(result.elements[0].node.id, "illus-1");
});

test("nested sections: preserves diagnostics, warnings, and shared budget across nested sections", () => {
  // A section containing a nested section
  const leaf1: NodeLike = {
    id: "leaf-1",
    name: "icon-1",
    type: "VECTOR",
    x: 0,
    y: 0,
    width: 24,
    height: 24,
    visible: true,
  };
  const leaf2: NodeLike = {
    id: "leaf-2",
    name: "icon-2",
    type: "VECTOR",
    x: 30,
    y: 0,
    width: 24,
    height: 24,
    visible: true,
  };
  const leaf3: NodeLike = {
    id: "leaf-3",
    name: "icon-3",
    type: "VECTOR",
    x: 60,
    y: 0,
    width: 24,
    height: 24,
    visible: true,
  };

  const innerSection: NodeLike = {
    id: "sec-inner",
    name: "Icons Inner",
    type: "SECTION",
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    visible: true,
    children: [leaf2, leaf3],
  };

  const outerSection: NodeLike = {
    id: "sec-outer",
    name: "Archive Outer",
    type: "SECTION",
    x: 0,
    y: 0,
    width: 500,
    height: 500,
    visible: true,
    children: [leaf1, innerSection],
  };

  const page: NodeLike = {
    id: "page-sec-nested",
    name: "Page",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: [outerSection],
  };

  // Test with tight budget
  const result = scanPage(page, {
    granularity: "balanced",
    budget: { maxNodes: 2, maxElements: 2000 },
  });

  // Budget should truncate without dropping warnings
  assert.equal(result.truncated, true);
  assert.ok(result.warnings.some((w) => w.code === "scan_truncated"));
  // All visited nodes should be accounted for in nodesVisited
  assert.ok(result.nodesVisited >= 2);
});

test("budget truncation surfaces a warning instead of failing silently", () => {
  const bigTree: NodeLike = {
    id: "page",
    name: "Page 1",
    type: "PAGE",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: true,
    children: Array.from({ length: 40 }, (_, i) => ({
      id: `99:${i}`,
      name: `icon-${i}`,
      type: "FRAME",
      x: i * 10,
      y: 0,
      width: 100,
      height: 100,
      visible: true,
      children: [],
    })),
  };
  const result = scanPage(bigTree, {
    granularity: "balanced",
    budget: { maxNodes: 9, maxElements: 2000 },
  });
  assert.equal(result.truncated, true);
  assert.ok(result.warnings.some((w) => w.code === "scan_truncated"));
  assert.ok(result.elements.length < 40);
});

// Nested catalogs exercise actual source boundaries, not just helper verdicts.
function catalogFixture(count: number, name = "icon gallery"): NodeLike {
  return { id: "page", name: "Page", type: "PAGE", visible: true, x: 0, y: 0, width: 2000, height: 2000,
    children: [{ id: "sheet", name: "Presentation", type: "FRAME", visible: true, x: 0, y: 0, width: 1000, height: 700,
      children: [{ id: "catalog", name, type: "FRAME", visible: true, x: 0, y: 0, width: 800, height: 600,
        children: Array.from({ length: count }, (_, i) => ({ id: `icon-${i}`, name: `icon ${i}`, type: "VECTOR", visible: true,
          x: (i % 50) * 48, y: Math.floor(i / 50) * 48, width: i === count - 1 ? 35 : 20, height: 20 })) }] }] };
}
test("irregular named catalog preserves each nested source ID", () => {
  const page = catalogFixture(6);
  const result = scanPage(page, { granularity: "balanced" });
  assert.deepEqual(result.elements.map(e => e.node.id).sort(), Array.from({length: 6}, (_, i) => `icon-${i}`).sort());
});
test("large nested catalog is evaluated once per scan and does not retain stale geometry", () => {
  const page = catalogFixture(2000);
  const catalog = page.children![0].children![0];
  let reads = 0;
  const children = catalog.children!;
  Object.defineProperty(catalog, "children", { get() { reads++; return children; } });
  const result = scanPage(page, { granularity: "balanced", budget: { maxNodes: 10000, maxElements: 3000 } });
  assert.equal(result.elements.length, 2000);
  assert.ok(reads < 100, `catalog inspected ${reads} times`);
  catalog.name = "mascot";
  assert.equal(looksLikeCollection(catalog), false);
  const rescanned = scanPage(page, { granularity: "balanced" });
  assert.deepEqual(rescanned.elements.map(e => e.node.id), ["catalog"]);
});
test("diagonal scatter and named repeated artwork are not catalogs", () => {
  const catalog = catalogFixture(6).children![0].children![0];
  catalog.children!.forEach((k, i) => { k.x = i * 48; k.y = i * 48; });
  assert.equal(looksLikeCollection(catalog), false);
  catalog.name = "illustration";
  catalog.layoutMode = "HORIZONTAL";
  catalog.children!.forEach(k => { k.y = 0; });
  assert.equal(looksLikeCollection(catalog), false);
});

test("singular icon and logo names preserve artwork rather than imply a catalog", () => {
  for (const name of ["logo", "icon", "offset illustration"]) {
    const page = catalogFixture(6, name);
    const catalog = page.children![0].children![0];
    catalog.layoutMode = "HORIZONTAL";
    assert.equal(looksLikeCollection(catalog), false, name);
    assert.deepEqual(scanPage(page, { granularity: "balanced" }).elements.map(e => e.node.id), ["catalog"], name);
  }
  assert.equal(looksLikeCollection(catalogFixture(6, "logos").children![0].children![0]), true);
});

test("automatic naming ignores explanatory text while explicit text remains exportable", () => {
  const page = catalogFixture(6);
  const text: NodeLike = {id:'prose', name:'The logo and mascot appear on the card', type:'TEXT', visible:true, x:0,y:0,width:250,height:50};
  page.children![0].children = [text];
  assert.ok(!scanPage(page,{granularity:'balanced'}).elements.some(e => e.node.id === 'prose'));
  assert.deepEqual(resolveSelection([text],'balanced').elements.map(e => e.node.id), ['prose']);
  text.exportSettings = [{format:'PNG'}];
  assert.ok(scanPage(page,{granularity:'balanced'}).elements.some(e => e.node.id === 'prose'));
});

test("overlap detection keeps separate artwork and explicit child boundaries", () => {
  const page = catalogFixture(6);
  const sheet = page.children![0];
  const shapes = sheet.children![0].children!.slice(0, 2);
  shapes[0].x = 0;
  shapes[1].x = 300;
  sheet.children = shapes;
  assert.deepEqual(scanPage(page, {granularity: "balanced"}).elements.map(e => e.node.id).sort(), shapes.map(n => n.id).sort());
  shapes[1].x = 0;
  shapes.forEach(n => { n.exportSettings = [{format: "PNG"}]; });
  assert.deepEqual(scanPage(page, {granularity: "balanced"}).elements.map(e => e.node.id).sort(), shapes.map(n => n.id).sort());
});
