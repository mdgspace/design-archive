// Boundary-decision tests for the discovery engine (plan §3 + §3.8).
// Asserts element counts, discoveredBy values, node identities, review flags,
// and decision signals across fixtures and regression cases.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  looksLikeCollection,
  resolveSelection,
  scanPage,
  type DiscoveredElement,
  type ScanOptions,
} from "../src/discovery";
import type { Granularity, NodeLike } from "../src/types";

// ---------------------------------------------------------------------------
// Fixture & node builder helpers
// ---------------------------------------------------------------------------

interface FixtureCase {
  name: string;
  description: string;
  granularity: Granularity;
  tree: NodeLike;
}

const fixtures: FixtureCase[] = (
  JSON.parse(readFileSync(new URL("./fixtures/trees.json", import.meta.url), "utf8")) as {
    cases: FixtureCase[];
  }
).cases;

function runFixture(caseName: string, overrides?: Partial<ScanOptions>) {
  const fixture = fixtures.find((f) => f.name === caseName);
  assert.ok(fixture, `fixture ${caseName} missing`);
  const result = scanPage(fixture.tree, {
    granularity: overrides?.granularity ?? fixture.granularity,
    ...overrides,
  });
  return { fixture, result };
}

const ids = (els: DiscoveredElement[]) => els.map((e) => e.node.id).sort();

function mkNode(id: string, type: string, props: Partial<NodeLike> = {}): NodeLike {
  return {
    id,
    name: props.name ?? id,
    type,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    visible: true,
    ...props,
  };
}

const mkPage = (children: NodeLike[], id = "page"): NodeLike =>
  mkNode(id, "PAGE", { name: "Page", width: 0, height: 0, children });

const mkArtboard = (children: NodeLike[], id = "artboard", name = "Artboard"): NodeLike =>
  mkNode(id, "FRAME", { name, width: 600, height: 600, children });

function catalogFixture(count: number, name = "icon gallery"): NodeLike {
  return mkPage([
    mkNode("sheet", "FRAME", {
      name: "Presentation",
      width: 1000,
      height: 700,
      children: [
        mkNode("catalog", "FRAME", {
          name,
          width: 800,
          height: 600,
          children: Array.from({ length: count }, (_, i) =>
            mkNode(`icon-${i}`, "VECTOR", {
              name: `icon ${i}`,
              x: (i % 50) * 48,
              y: Math.floor(i / 50) * 48,
              width: i === count - 1 ? 35 : 20,
              height: 20,
            }),
          ),
        }),
      ],
    }),
  ]);
}

// ---------------------------------------------------------------------------
// Fixture decisions
// ---------------------------------------------------------------------------

test("uniform fixture boundaries: icon-row and section-named-archive", () => {
  const cases = [
    { name: "icon-row", expectedIds: ["2:1", "2:2"], discoveredBy: "heuristic" },
    { name: "section-named-archive", expectedIds: ["41:1", "41:2"], discoveredBy: "section" },
  ] as const;

  for (const c of cases) {
    const { result } = runFixture(c.name);
    assert.deepEqual(ids(result.elements), c.expectedIds, c.name);
    for (const el of result.elements) {
      assert.equal(el.discoveredBy, c.discoveredBy);
      assert.equal(el.decision.boundary, "complete_asset");
      assert.equal(el.decision.reviewRequired, false);
      assert.ok(el.decision.signals.includes("atom"));
    }
  }
});

test("component-set: variants are separate and instances preserve overrides and usages", () => {
  const { result } = runFixture("component-set");
  assert.deepEqual(ids(result.elements), ["10:2", "10:3", "11:2"]);
  for (const vid of ["10:2", "10:3"]) {
    const variant = result.elements.find((e) => e.node.id === vid)!;
    assert.equal(variant.discoveredBy, "component_library");
    assert.ok(variant.decision.signals.includes("component_variant"));
  }
  const instance = result.elements.find((e) => e.node.id === "11:2")!;
  assert.equal(instance.discoveredBy, "heuristic");
  assert.equal(result.instanceUsages["btn-primary"], 1);
});

test("component-set: multiple instances of unqueued components are preserved", () => {
  const { fixture } = runFixture("component-set");
  const extra = [9, 10].map((n, i) =>
    mkNode(`11:${n}`, "INSTANCE", {
      name: `btn-primary/instance-${i + 2}`,
      x: 200 + i * 100,
      y: 24,
      width: 120,
      height: 40,
      mainComponentId: "external-comp",
    }),
  );
  fixture.tree.children![1].children!.push(...extra);
  const result = scanPage(fixture.tree, { granularity: "balanced" });
  const external = result.elements.filter((e) => e.node.mainComponentId === "external-comp");
  assert.equal(external.length, 2, "both instances of external-comp are preserved");
  assert.equal(result.instanceUsages["external-comp"], 2);
});

test("nested-wrappers: containers stop the climb; the mark is the element", () => {
  const { result } = runFixture("nested-wrappers");
  assert.deepEqual(ids(result.elements), ["20:4"]);
  assert.equal(result.elements[0].discoveredBy, "heuristic");
  assert.equal(result.elements[0].decision.reviewRequired, false);
  assert.equal(result.elements[0].boundingBox.width, 100);
});

test("frame fallbacks: tiny-noise and oversize-frame archive whole root for review", () => {
  const cases = [
    { name: "tiny-noise", id: "30:1", signal: "no_children_survived" },
    { name: "oversize-frame", id: "50:1", signal: "oversize" },
  ] as const;

  for (const c of cases) {
    const { result } = runFixture(c.name);
    assert.deepEqual(ids(result.elements), [c.id], c.name);
    const el = result.elements[0];
    assert.equal(el.discoveredBy, "frame_fallback");
    assert.equal(el.decision.boundary, "review");
    assert.equal(el.decision.reviewRequired, true);
    assert.ok(el.decision.signals.includes(c.signal));
  }
});

test("social-post: pass 1 archives whole, pass 2 rescues logo, and respects deepScanComposites", () => {
  const { result } = runFixture("social-post");
  const post = result.elements.find((e) => e.node.id === "60:1")!;
  const logo = result.elements.find((e) => e.node.id === "60:3")!;
  assert.equal(post.discoveredBy, "frame_fallback");
  assert.equal(post.decision.reviewRequired, true);
  assert.ok(post.decision.signals.includes("social_post_whole"));
  assert.equal(logo.discoveredBy, "heuristic");
  assert.ok(logo.decision.signals.includes("inside_composite"));
  assert.ok(!result.elements.some((e) => e.node.id === "60:2"));

  const wholeOnly = runFixture("social-post", { granularity: "balanced", deepScanComposites: false }).result;
  assert.deepEqual(ids(wholeOnly.elements), ["60:1"]);
});

test("social-post: section accepts whole-post boundaries and ignores small platform icons", () => {
  const page = mkPage([
    mkNode("social-section", "SECTION", {
      name: "Campaign",
      width: 1200,
      height: 900,
      children: [
        mkNode("section-post", "FRAME", {
          name: "Campaign artwork",
          width: 1080,
          height: 1350,
          children: [mkNode("section-logo", "VECTOR", { name: "logo", x: 20, y: 20, width: 80, height: 80 })],
        }),
        mkNode("small-twitter", "FRAME", {
          name: "Twitter Icon",
          x: 1100,
          width: 24,
          height: 24,
          children: [mkNode("small-twitter-shape", "VECTOR", { name: "shape", width: 24, height: 24 })],
        }),
      ],
    }),
  ], "social-page");

  const result = scanPage(page, { granularity: "balanced" });
  const found = new Set(ids(result.elements));
  assert.ok(found.has("section-post"), "whole post is archived");
  assert.ok(found.has("section-logo"), "artwork rescue remains enabled");
  assert.ok(!found.has("small-twitter"), "small named icon is not a post");
});

test("masked-group & export-slice: atomic boundaries respect mask and export settings", () => {
  const masked = runFixture("masked-group").result;
  assert.deepEqual(ids(masked.elements), ["70:2"]);
  assert.equal(masked.elements[0].decision.reviewRequired, false);
  assert.ok(masked.elements[0].decision.signals.includes("mask_locked"));
  assert.ok(!masked.elements.some((e) => e.node.id === "70:4"));

  const exported = runFixture("export-slice").result;
  assert.deepEqual(ids(exported.elements), ["80:2"]);
  assert.equal(exported.elements[0].decision.boundary, "complete_asset");
  assert.ok(exported.elements[0].decision.signals.includes("exportSettings"));
});

test("atomic boundary: mask groups and BOOLEAN_OPERATION do not climb into single-child wrappers", () => {
  const targets: NodeLike[] = [
    mkNode("mask-group-avatar", "GROUP", {
      name: "AvatarMaskGroup",
      width: 64,
      height: 64,
      children: [
        mkNode("mask-ellipse", "ELLIPSE", { name: "mask-shape", width: 64, height: 64, isMask: true }),
        mkNode("photo-rect", "RECTANGLE", { name: "photo", width: 64, height: 64 }),
      ],
    }),
    mkNode("bool-union-1", "BOOLEAN_OPERATION", {
      name: "Union",
      width: 60,
      height: 40,
      children: [
        mkNode("bool-rect-a", "RECTANGLE", { width: 40, height: 40 }),
        mkNode("bool-rect-b", "RECTANGLE", { x: 20, width: 40, height: 40 }),
      ],
    }),
  ];

  for (const target of targets) {
    const page = mkPage([
      mkArtboard([
        mkNode("box-frame", "FRAME", {
          name: "box",
          x: 10,
          y: 10,
          width: target.width,
          height: target.height,
          children: [target],
        }),
      ]),
    ]);
    const result = scanPage(page, { granularity: "balanced" });
    assert.deepEqual(ids(result.elements), [target.id]);
    assert.ok(result.elements[0].decision.signals.includes("mask_locked"));
  }
});

test("fragment-cluster: download packs are the elements, not their loose paths", () => {
  const { result } = runFixture("fragment-cluster");
  assert.deepEqual(ids(result.elements), ["90:10", "90:2", "90:6"]);
  assert.ok(result.elements.every((el) => el.decision.signals.includes("fragment_cluster")));
  for (const id of ["90:2", "90:6"]) {
    assert.equal(result.elements.find((e) => e.node.id === id)!.decision.reviewRequired, false, id);
  }
  assert.equal(result.elements.find((e) => e.node.id === "90:10")!.decision.reviewRequired, true);
  assert.ok(
    !result.elements.some((e) =>
      ["90:1", "90:3", "90:4", "90:5", "90:7", "90:8", "90:9", "90:11", "90:12"].includes(e.node.id),
    ),
  );
});

// ---------------------------------------------------------------------------
// User selection & depth
// ---------------------------------------------------------------------------

test("user selection archives nodes whole, skips size filters, keeps overlaps, dedupes by ID", () => {
  const tiny = mkNode("9:1", "VECTOR", { name: "icon/pin", width: 12, height: 12 });
  const tinyRes = resolveSelection([tiny], "balanced");
  assert.equal(tinyRes.elements.length, 1);
  assert.equal(tinyRes.elements[0].discoveredBy, "user_selection");
  assert.equal(tinyRes.elements[0].node.width, 12);
  assert.ok(tinyRes.elements[0].decision.signals.includes("user_selection"));

  const childNode = mkNode("sel:child", "COMPONENT", { name: "Child Button", x: 10, y: 10, width: 80, height: 32 });
  const parentFrame = mkNode("sel:parent", "FRAME", { name: "Parent Card", width: 200, height: 200, children: [childNode] });
  const overlapRes = resolveSelection([parentFrame, childNode, { ...parentFrame }], "balanced");
  assert.deepEqual(ids(overlapRes.elements), ["sel:child", "sel:parent"]);
  for (const el of overlapRes.elements) {
    assert.equal(el.discoveredBy, "user_selection");
    assert.equal(el.decision.boundary, "complete_asset");
  }
});

test("carrier depth: records accurate tree depth of carrier rather than parent lookup", () => {
  const page = mkPage([
    mkArtboard([
      mkNode("container-1", "GROUP", {
        name: "wrapper-group",
        width: 120,
        height: 120,
        children: [
          mkNode("carrier-1", "GROUP", {
            name: "drawing-1",
            children: [
              mkNode("vec-1", "VECTOR", { width: 30, height: 30 }),
              mkNode("vec-2", "VECTOR", { x: 40, width: 30, height: 30 }),
            ],
          }),
        ],
      }),
    ], "artboard-1"),
  ], "page-carrier");

  const result = scanPage(page, { granularity: "balanced" });
  const carrierEl = result.elements.find((e) => e.node.id === "carrier-1")!;
  assert.ok(carrierEl, "carrier should be discovered");
  assert.ok(carrierEl.decision.signals.includes("fragment_cluster"));
  assert.equal(carrierEl.depth, 2);
});

// ---------------------------------------------------------------------------
// Catalogs & cohesive drawings
// ---------------------------------------------------------------------------

test("2D catalogs split uniform grids while preserving named illustrations", () => {
  const gridItems: NodeLike[] = [];
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 3; col++) {
      gridItems.push(
        mkNode(`grid-item-${row}-${col}`, "VECTOR", {
          name: `icon-${row}-${col}`,
          x: col * 60,
          y: row * 60,
          width: 40,
          height: 40,
        }),
      );
    }
  }
  const gridRes = scanPage(
    mkPage([mkArtboard([mkNode("catalog-frame", "FRAME", { name: "Icon Grid", width: 200, height: 140, children: gridItems })])]),
    { granularity: "balanced" },
  );
  assert.equal(gridRes.elements.length, 6);
  assert.ok(gridRes.elements.every((e) => e.node.id.startsWith("grid-item-")));

  const illustration = mkNode("illus-1", "FRAME", {
    name: "hero-illustration",
    width: 400,
    height: 400,
    children: [
      mkNode("p1", "VECTOR", { name: "head", x: 100, y: 50, width: 80, height: 90 }),
      mkNode("p2", "VECTOR", { name: "body", x: 80, y: 140, width: 120, height: 180 }),
      mkNode("p3", "VECTOR", { name: "arm-left", x: 40, y: 150, width: 40, height: 100 }),
      mkNode("p4", "VECTOR", { name: "arm-right", x: 200, y: 150, width: 35, height: 95 }),
      mkNode("p5", "VECTOR", { name: "eye-left", x: 120, y: 80, width: 10, height: 8 }),
      mkNode("p6", "VECTOR", { name: "eye-right", x: 150, y: 80, width: 10, height: 8 }),
    ],
  });
  const illusRes = scanPage(mkPage([mkArtboard([illustration])]), { granularity: "balanced" });
  assert.deepEqual(ids(illusRes.elements), ["illus-1"]);
});

test("catalog edge cases: irregular grids, memoization without stale geometry, scatter, and naming", () => {
  const smallRes = scanPage(catalogFixture(6), { granularity: "balanced" });
  assert.deepEqual(ids(smallRes.elements), Array.from({ length: 6 }, (_, i) => `icon-${i}`).sort());

  const largePage = catalogFixture(2000);
  const catalog = largePage.children![0].children![0];
  let reads = 0;
  const children = catalog.children!;
  Object.defineProperty(catalog, "children", { get() { reads++; return children; } });
  const largeRes = scanPage(largePage, { granularity: "balanced", budget: { maxNodes: 10000, maxElements: 3000 } });
  assert.equal(largeRes.elements.length, 2000);
  assert.ok(reads < 100, `catalog inspected ${reads} times`);

  catalog.name = "mascot";
  assert.equal(looksLikeCollection(catalog), false);
  assert.deepEqual(ids(scanPage(largePage, { granularity: "balanced" }).elements), ["catalog"]);

  const scatter = catalogFixture(6).children![0].children![0];
  scatter.children!.forEach((k, i) => { k.x = i * 48; k.y = i * 48; });
  assert.equal(looksLikeCollection(scatter), false);
  scatter.name = "illustration";
  scatter.layoutMode = "HORIZONTAL";
  scatter.children!.forEach((k) => { k.y = 0; });
  assert.equal(looksLikeCollection(scatter), false);

  for (const name of ["logo", "icon", "offset illustration"]) {
    const page = catalogFixture(6, name);
    page.children![0].children![0].layoutMode = "HORIZONTAL";
    assert.equal(looksLikeCollection(page.children![0].children![0]), false, name);
    assert.deepEqual(ids(scanPage(page, { granularity: "balanced" }).elements), ["catalog"], name);
  }
  assert.equal(looksLikeCollection(catalogFixture(6, "logos").children![0].children![0]), true);
});

// ---------------------------------------------------------------------------
// Budgets, sections, text & overlap guards
// ---------------------------------------------------------------------------

test("budgets: nested sections and flat artboards truncate with warnings", () => {
  const nestedPage = mkPage([
    mkNode("sec-outer", "SECTION", {
      name: "Archive Outer",
      width: 500,
      height: 500,
      children: [
        mkNode("leaf-1", "VECTOR", { name: "icon-1", width: 24, height: 24 }),
        mkNode("sec-inner", "SECTION", {
          name: "Icons Inner",
          width: 200,
          height: 100,
          children: [
            mkNode("leaf-2", "VECTOR", { name: "icon-2", x: 30, width: 24, height: 24 }),
            mkNode("leaf-3", "VECTOR", { name: "icon-3", x: 60, width: 24, height: 24 }),
          ],
        }),
      ],
    }),
  ], "page-sec-nested");

  const nestedRes = scanPage(nestedPage, { granularity: "balanced", budget: { maxNodes: 2, maxElements: 2000 } });
  assert.equal(nestedRes.truncated, true);
  assert.ok(nestedRes.warnings.some((w) => w.code === "scan_truncated"));
  assert.ok(nestedRes.nodesVisited >= 2);

  const flatPage = mkPage(
    Array.from({ length: 40 }, (_, i) => mkNode(`99:${i}`, "FRAME", { name: `icon-${i}`, x: i * 10, children: [] })),
  );
  const flatRes = scanPage(flatPage, { granularity: "balanced", budget: { maxNodes: 9, maxElements: 2000 } });
  assert.equal(flatRes.truncated, true);
  assert.ok(flatRes.warnings.some((w) => w.code === "scan_truncated"));
  assert.ok(flatRes.elements.length < 40);
});

test("automatic naming ignores explanatory text while explicit text remains exportable", () => {
  const page = catalogFixture(6);
  const text = mkNode("prose", "TEXT", {
    name: "The logo and mascot appear on the card",
    width: 250,
    height: 50,
  });
  page.children![0].children = [text];
  assert.ok(!scanPage(page, { granularity: "balanced" }).elements.some((e) => e.node.id === "prose"));
  assert.deepEqual(ids(resolveSelection([text], "balanced").elements), ["prose"]);
  text.exportSettings = [{ format: "PNG" }];
  assert.ok(scanPage(page, { granularity: "balanced" }).elements.some((e) => e.node.id === "prose"));
});

test("overlap detection keeps separate artwork and explicit child boundaries", () => {
  const page = catalogFixture(6);
  const sheet = page.children![0];
  const shapes = sheet.children![0].children!.slice(0, 2);
  shapes[0].x = 0;
  shapes[1].x = 300;
  sheet.children = shapes;
  assert.deepEqual(ids(scanPage(page, { granularity: "balanced" }).elements), shapes.map((n) => n.id).sort());
  shapes[1].x = 0;
  shapes.forEach((n) => { n.exportSettings = [{ format: "PNG" }]; });
  assert.deepEqual(ids(scanPage(page, { granularity: "balanced" }).elements), shapes.map((n) => n.id).sort());
});

test("social rescue emits export-marked roots once", () => {
  const post = mkNode("post", "FRAME", {
    name: "Social post", width: 1080, height: 1080,
    exportSettings: [{ format: "PNG" }],
    children: [mkNode("logo", "VECTOR", { name: "Logo" })],
  });
  const result = scanPage(mkPage([post]), { granularity: "balanced" });
  assert.equal(result.elements.filter((e) => e.node.id === post.id).length, 1);
});

test("top-level prose requires explicit selection or export settings", () => {
  const text = mkNode("notes", "TEXT", { name: "Notes about the logo" });
  assert.deepEqual(ids(scanPage(mkPage([text]), { granularity: "balanced" }).elements), []);
  assert.deepEqual(ids(resolveSelection([text], "balanced").elements), [text.id]);
  text.exportSettings = [{ format: "PNG" }];
  assert.deepEqual(ids(scanPage(mkPage([text]), { granularity: "balanced" }).elements), [text.id]);
});

test("element budget caps candidates within one root", () => {
  const components = Array.from({ length: 12 }, (_, i) =>
    mkNode(`component-${i}`, "COMPONENT", { x: i * 110 }));
  const result = scanPage(mkPage([mkArtboard(components)]), {
    granularity: "balanced", budget: { maxNodes: 100, maxElements: 2 },
  });
  assert.equal(result.elements.length, 2);
  assert.equal(result.truncated, true);
  assert.ok(result.warnings.some((w) => w.code === "element_budget_reached"));
});
