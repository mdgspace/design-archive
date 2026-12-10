// Dedicated tests for Figma adapter in scan.ts.
// Verifies:
// 1. Figma dynamic-page async API for INSTANCE nodes (getMainComponentAsync()).
// 2. Prevention of write-only mainComponent getter invocation under dynamic-page mode.
// 3. Automatic mainComponentId resolution for COMPONENT nodes.
// 4. Preservation of native Figma node properties, getters, methods, and references.
// 5. Reference identity and cycle safety via WeakMap cache.
// 6. Full runScan integration across selection, page, sections, and file scopes.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  adaptNode,
  adaptNodes,
  runScan,
} from "../src/scan";
import type { NodeLike } from "../src/types";

// ---------------------------------------------------------------------------
// Mock helpers for Figma dynamic-page environment
// ---------------------------------------------------------------------------

interface MockNodeOptions {
  id: string;
  name: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  visible?: boolean;
  children?: MockFigmaNode[];
  internalTag?: string;
}

class MockFigmaNode {
  #internalTag: string;
  id: string;
  name: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  children?: MockFigmaNode[];
  parent?: MockFigmaNode | null;
  exportSettings?: unknown[];
  fills?: unknown[];
  effects?: unknown[];
  isMask?: boolean;

  constructor(opts: MockNodeOptions) {
    this.id = opts.id;
    this.name = opts.name;
    this.type = opts.type;
    this.x = opts.x ?? 0;
    this.y = opts.y ?? 0;
    this.width = opts.width ?? 100;
    this.height = opts.height ?? 100;
    this.visible = opts.visible ?? true;
    this.children = opts.children;
    this.#internalTag = opts.internalTag ?? `tag-${opts.id}`;
  }

  get internalTag(): string {
    return this.#internalTag;
  }

  getCustomInfo(): string {
    return `${this.name}#${this.#internalTag}`;
  }
}

class MockInstanceNode extends MockFigmaNode {
  #mainComp: MockComponentNode | null;
  #shouldRejectAsync: boolean;

  constructor(opts: Omit<MockNodeOptions, "type"> & {
    mainComponent: MockComponentNode | null;
    shouldRejectAsync?: boolean;
  }) {
    super({ ...opts, type: "INSTANCE" });
    this.#mainComp = opts.mainComponent;
    this.#shouldRejectAsync = opts.shouldRejectAsync ?? false;
  }

  /** In dynamic-page mode, reading mainComponent is write-only and throws! */
  get mainComponent(): never {
    throw new Error(
      "Cannot read property 'mainComponent' of InstanceNode when documentAccess is dynamic-page",
    );
  }

  set mainComponent(comp: unknown) {
    this.#mainComp = comp as MockComponentNode | null;
  }

  async getMainComponentAsync(): Promise<MockComponentNode | null> {
    if (this.#shouldRejectAsync) {
      throw new Error("Network error fetching remote component");
    }
    return this.#mainComp;
  }
}

class MockComponentNode extends MockFigmaNode {
  key: string;
  description: string;

  constructor(opts: Omit<MockNodeOptions, "type"> & {
    key?: string;
    description?: string;
  }) {
    super({ ...opts, type: "COMPONENT" });
    this.key = opts.key ?? `key-${opts.id}`;
    this.description = opts.description ?? "Mock component";
  }
}

class MockPageNode extends MockFigmaNode {
  loaded = false;

  constructor(opts: {
    id: string;
    name: string;
    children?: MockFigmaNode[];
  }) {
    super({ ...opts, type: "PAGE" });
  }

  async loadAsync(): Promise<void> {
    this.loaded = true;
  }
}

// ---------------------------------------------------------------------------
// Unit tests for adaptNode
// ---------------------------------------------------------------------------

test("adaptNode: adapts real Figma INSTANCE via async API without triggering throwing mainComponent getter", async () => {
  const mainComp = new MockComponentNode({
    id: "comp-button-1",
    name: "PrimaryButton",
    width: 120,
    height: 44,
  });

  const instance = new MockInstanceNode({
    id: "inst-btn-1",
    name: "PrimaryButton Instance",
    mainComponent: mainComp,
    width: 120,
    height: 44,
  });

  // Verify that accessing instance.mainComponent directly throws (simulating dynamic-page)
  assert.throws(() => (instance as any).mainComponent, /dynamic-page/);

  const adapted = await adaptNode(instance);

  // mainComponentId must be populated from mainComponent.id via getMainComponentAsync
  assert.equal(adapted.mainComponentId, "comp-button-1");
  assert.equal(adapted.id, "inst-btn-1");
  assert.equal(adapted.type, "INSTANCE");

  // Reading mainComponent on the adapted node should safely return mainComp without throwing
  assert.equal((adapted as any).mainComponent, mainComp);
});

test("adaptNode: COMPONENT node without mainComponentId maps mainComponentId to its own id", async () => {
  const comp = new MockComponentNode({
    id: "comp-avatar-42",
    name: "Avatar",
    width: 48,
    height: 48,
  });

  assert.equal((comp as any).mainComponentId, undefined);

  const adapted = await adaptNode(comp);
  assert.equal(adapted.mainComponentId, "comp-avatar-42");
  assert.equal(adapted.id, "comp-avatar-42");
});

test("adaptNode: preserves existing mainComponentId if already defined", async () => {
  const nodeWithId: NodeLike = {
    id: "node-1",
    name: "Pre-set",
    type: "INSTANCE",
    x: 0,
    y: 0,
    width: 50,
    height: 50,
    visible: true,
    mainComponentId: "pre-existing-id",
  };

  const adapted = await adaptNode(nodeWithId);
  assert.equal(adapted.mainComponentId, "pre-existing-id");
});

test("adaptNode: preserves native Figma node getters, private state, and bound methods", async () => {
  const node = new MockFigmaNode({
    id: "frame-custom",
    name: "CustomFrame",
    type: "FRAME",
    internalTag: "secret-tag-99",
  });

  const adapted = await adaptNode(node);

  // Accessing getter with private field on real node
  assert.equal((adapted as any).internalTag, "secret-tag-99");

  // Calling method requiring this context
  assert.equal((adapted as any).getCustomInfo(), "CustomFrame#secret-tag-99");

  // Preserves standard SceneNode properties
  assert.equal(adapted.name, "CustomFrame");
  assert.equal(adapted.id, "frame-custom");
  assert.equal(adapted.type, "FRAME");
  assert.equal(adapted.visible, true);
});

test("adaptNode: avoids native writes and does not mutate raw node", async () => {
  const comp = new MockComponentNode({
    id: "comp-target",
    name: "TargetComp",
  });
  const rawInstance = new MockInstanceNode({
    id: "raw-inst-1",
    name: "RawInstance",
    mainComponent: comp,
  });

  // Verify that rawInstance does not have mainComponentId before adaptation
  assert.equal(Object.prototype.hasOwnProperty.call(rawInstance, "mainComponentId"), false);

  const adapted = await adaptNode(rawInstance);

  // The proxy exposes mainComponentId
  assert.equal(adapted.mainComponentId, "comp-target");

  // But the raw Figma node itself MUST NOT have been mutated!
  assert.equal(
    Object.prototype.hasOwnProperty.call(rawInstance, "mainComponentId"),
    false,
    "adaptNode must avoid native writes to the raw Figma node",
  );
});

test("adaptNode: canonical reference caching via WeakMap", async () => {
  const cache = new WeakMap<object, NodeLike>();
  const rawNode = new MockFigmaNode({
    id: "cached-1",
    name: "Cached",
    type: "FRAME",
  });

  const adapted1 = await adaptNode(rawNode, cache);
  const adapted2 = await adaptNode(rawNode, cache);

  // Same proxy reference returned for identical target node
  assert.equal(adapted1, adapted2);

  // Adapting an already adapted node returns it directly
  const adaptedAgain = await adaptNode(adapted1);
  assert.equal(adaptedAgain, adapted1);
});

for (const { name, shouldRejectAsync } of [
  { name: "missing component", shouldRejectAsync: false },
  { name: "component lookup failure", shouldRejectAsync: true },
]) {
  test(`adaptNode: clears the component reference after ${name}`, async () => {
    const instance = new MockInstanceNode({
      id: "instance",
      name,
      mainComponent: null,
      shouldRejectAsync,
    });

    const adapted = await adaptNode(instance);
    assert.equal(adapted.mainComponentId, null);
    assert.equal((adapted as NodeLike & { mainComponent: unknown }).mainComponent, null);
  });
}

test("adaptNode: recursively adapts children trees", async () => {
  const comp = new MockComponentNode({
    id: "child-comp",
    name: "ChildComponent",
  });
  const inst = new MockInstanceNode({
    id: "child-inst",
    name: "ChildInstance",
    mainComponent: comp,
  });
  const container = new MockFigmaNode({
    id: "parent-frame",
    name: "ParentFrame",
    type: "FRAME",
    children: [comp, inst],
  });

  const adapted = await adaptNode(container);
  assert.ok(adapted.children);
  assert.equal(adapted.children.length, 2);

  const [adaptedComp, adaptedInst] = adapted.children;
  assert.equal(adaptedComp.mainComponentId, "child-comp");
  assert.equal(adaptedInst.mainComponentId, "child-comp");
  assert.equal(adaptedComp.id, "child-comp");
  assert.equal(adaptedInst.id, "child-inst");
});

test("adaptNode: cycle-safe tree adaptation", async () => {
  const nodeA = new MockFigmaNode({
    id: "node-a",
    name: "A",
    type: "FRAME",
  });
  const nodeB = new MockFigmaNode({
    id: "node-b",
    name: "B",
    type: "FRAME",
  });

  // Create circular children reference
  nodeA.children = [nodeB];
  nodeB.children = [nodeA];

  const adaptedA = await adaptNode(nodeA);
  assert.ok(adaptedA);
  assert.equal(adaptedA.children?.[0].children?.[0], adaptedA);
});

// ---------------------------------------------------------------------------
// Integration tests for runScan with real Figma-like environment
// ---------------------------------------------------------------------------

function installFigma(
  t: TestContext,
  currentPage: MockPageNode,
  pages: MockPageNode[] = [currentPage],
) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "figma");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "figma", original);
    else Reflect.deleteProperty(globalThis, "figma");
  });

  const fixture = {
    skipInvisibleInstanceChildren: false,
    currentPage,
    root: { children: pages },
  };
  Object.assign(globalThis, { figma: fixture });
  return fixture;
}

test("runScan (page): preserves real Figma instances alongside page component using async API", async (t) => {
  const comp = new MockComponentNode({
    id: "comp-button",
    name: "btn/primary",
    width: 120,
    height: 40,
  });

  // Instance referencing comp-button
  const inst1 = new MockInstanceNode({
    id: "inst-1",
    name: "btn/primary instance 1",
    mainComponent: comp,
    width: 120,
    height: 40,
  });

  // Second instance of an external component not defined in this page
  const externalComp = new MockComponentNode({
    id: "comp-logo-ext",
    name: "external/logo",
    width: 64,
    height: 64,
  });
  const extInst1 = new MockInstanceNode({
    id: "ext-1",
    name: "logo instance 1",
    mainComponent: externalComp,
    width: 64,
    height: 64,
  });
  const extInst2 = new MockInstanceNode({
    id: "ext-2",
    name: "logo instance 2",
    mainComponent: externalComp,
    width: 64,
    height: 64,
  });

  const page = new MockPageNode({
    id: "page-1",
    name: "Design Elements",
    children: [comp, inst1, extInst1, extInst2],
  });

  const figma = installFigma(t, page);

  const result = await runScan("page", "balanced");

  // Page must be loaded via loadAsync
  assert.equal(page.loaded, true);

  // The component must be discovered
  assert.ok(result.elements.some((e) => e.node.id === "comp-button"));

  // The instance of comp-button must be preserved
  assert.ok(result.elements.some((e) => e.node.id === "inst-1"));
  assert.equal(result.instanceUsages["comp-button"], 1);

  // Both external instances are preserved to maintain distinct designs and overrides
  assert.ok(result.elements.some((e) => e.node.id === "ext-1"));
  assert.ok(result.elements.some((e) => e.node.id === "ext-2"));
  assert.equal(result.instanceUsages["comp-logo-ext"], 2);

  // withScanPerformance toggled and restored skipInvisibleInstanceChildren
  assert.equal(figma.skipInvisibleInstanceChildren, false);
});

test("runScan (selection): adapts selected real Figma instances and archives them whole", async (t) => {
  const comp = new MockComponentNode({
    id: "comp-badge",
    name: "Badge",
    width: 80,
    height: 24,
  });

  const instA = new MockInstanceNode({
    id: "inst-a",
    name: "Badge Instance A",
    mainComponent: comp,
    width: 80,
    height: 24,
  });

  const page = new MockPageNode({
    id: "page-sel",
    name: "Selection Page",
    children: [instA],
  });

  installFigma(t, Object.assign(page, { selection: [instA] }));

  const result = await runScan("selection", "fine");

  assert.equal(result.elements.length, 1);
  const el = result.elements[0];
  assert.equal(el.node.id, "inst-a");
  assert.equal(el.node.mainComponentId, "comp-badge");
  assert.equal(el.discoveredBy, "user_selection");
});

test("runScan (sections): discovers and adapts named archive sections and pages", async (t) => {
  const comp = new MockComponentNode({
    id: "comp-card",
    name: "Card",
    width: 300,
    height: 200,
  });

  const section = new MockFigmaNode({
    id: "sec-archive",
    name: "Archive Elements",
    type: "SECTION",
    children: [comp],
  });

  const page = new MockPageNode({
    id: "page-sec",
    name: "Page with Sections",
    children: [section],
  });

  const archivePage = new MockPageNode({
    id: "page-archive",
    name: "Archive Page",
    children: [
      new MockComponentNode({
        id: "comp-modal",
        name: "Modal",
        width: 400,
        height: 300,
      }),
    ],
  });

  installFigma(t, page, [page, archivePage]);

  const result = await runScan("sections", "balanced");

  assert.equal(page.loaded, true);
  assert.equal(archivePage.loaded, true);

  const discoveredIds = result.elements.map((e) => e.node.id).sort();
  assert.deepEqual(discoveredIds, ["comp-card", "comp-modal"]);

  for (const el of result.elements) {
    assert.equal(el.discoveredBy, "section");
  }
});

test("runScan (file): loads all pages and adapts nodes across entire file", async (t) => {
  const compPage1 = new MockComponentNode({
    id: "comp-p1",
    name: "Page1 Component",
    width: 100,
    height: 100,
  });
  const page1 = new MockPageNode({
    id: "p1",
    name: "Page 1",
    children: [compPage1],
  });

  const extComp = new MockComponentNode({
    id: "comp-ext-logo",
    name: "External Logo",
    width: 64,
    height: 64,
  });

  const inst1Page2 = new MockInstanceNode({
    id: "inst1-p2",
    name: "Page2 Instance 1",
    mainComponent: extComp,
    width: 64,
    height: 64,
  });
  const inst2Page2 = new MockInstanceNode({
    id: "inst2-p2",
    name: "Page2 Instance 2",
    mainComponent: extComp,
    width: 64,
    height: 64,
  });
  const page2 = new MockPageNode({
    id: "p2",
    name: "Page 2",
    children: [inst1Page2, inst2Page2],
  });

  installFigma(t, page1, [page1, page2]);

  const result = await runScan("file", "balanced");

  assert.equal(page1.loaded, true);
  assert.equal(page2.loaded, true);

  // comp-p1 discovered on Page 1
  assert.ok(result.elements.some((e) => e.node.id === "comp-p1"));

  // Both inst1-p2 and inst2-p2 are preserved across pages
  assert.ok(result.elements.some((e) => e.node.id === "inst1-p2"));
  assert.ok(result.elements.some((e) => e.node.id === "inst2-p2"));
  assert.equal(result.instanceUsages["comp-ext-logo"], 2);
});

test("runScan (page): fails page load honestly when page.loadAsync throws", async (t) => {
  const brokenPage = new MockPageNode({
    id: "page-broken",
    name: "Broken Page",
    children: [],
  });
  brokenPage.loadAsync = async () => {
    throw new Error("Dynamic page load timeout from Figma backend");
  };

  installFigma(t, brokenPage);

  await assert.rejects(
    async () => {
      await runScan("page", "balanced");
    },
    (err: Error) => {
      assert.ok(err.message.includes("Broken Page"));
      assert.ok(err.message.includes("Dynamic page load timeout"));
      return true;
    },
    "runScan must reject honestly with page error when loadAsync fails",
  );
});

test("runScan (file): shares global budget across pages and halts when budget is reached", async (t) => {
  const createFrames = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => new MockFigmaNode({
      id: `${prefix}:${i}`,
      name: `icon-${prefix}-${i}`,
      type: "FRAME",
      x: i * 10,
      y: 0,
      width: 50,
      height: 50,
      visible: true,
      children: [],
    }));

  const page1 = new MockPageNode({
    id: "p1-shared",
    name: "Page 1 Shared",
    children: createFrames("p1", 20),
  });
  const page2 = new MockPageNode({
    id: "p2-shared",
    name: "Page 2 Shared",
    children: createFrames("p2", 20),
  });

  installFigma(t, page1, [page1, page2]);

  // We test with budget maxNodes: 10
  const result = await runScan("file", "balanced", {
    maxNodes: 10,
    maxElements: 2000,
  });

  assert.equal(result.truncated, true);
  assert.ok(result.warnings.some((w) => w.code === "scan_truncated"));
  // Page 2 should not have been loaded because page 1 exhausted the shared budget
  assert.equal(page2.loaded, false, "page2 must not be loaded after shared budget exhaustion");
});

test("runScan bounds adaptation and returns discovered partial results", async (t) => {
  let lookups = 0;
  const children = Array.from({ length: 100 }, (_, i) => {
    const instance = new MockInstanceNode({
      id: `bounded-${i}`, name: `Button ${i}`, mainComponent: null,
    });
    instance.getMainComponentAsync = async () => { lookups++; return null; };
    return instance;
  });
  const page = new MockPageNode({ id: "bounded-page", name: "Page", children });
  installFigma(t, page);
  const result = await runScan("page", "balanced", { maxNodes: 3, maxElements: 20 });
  assert.ok(lookups <= 3, `expected bounded lookups, received ${lookups}`);
  assert.ok(result.elements.length > 0, "already adapted assets remain discoverable");
  assert.equal(result.truncated, true);
  assert.ok(result.warnings.some((w) => w.code === "scan_truncated"));
});

test("runScan skips adapting hidden subtrees", async (t) => {
  let lookups = 0;
  const hiddenInstance = new MockInstanceNode({ id: "hidden-instance", name: "Button", mainComponent: null });
  hiddenInstance.getMainComponentAsync = async () => { lookups++; return null; };
  const hidden = new MockFigmaNode({
    id: "hidden", name: "Hidden", type: "FRAME", visible: false, children: [hiddenInstance],
  });
  const visible = new MockComponentNode({ id: "visible", name: "Button" });
  const page = new MockPageNode({ id: "hidden-page", name: "Page", children: [hidden, visible] });
  installFigma(t, page);
  const result = await runScan("page", "balanced");
  assert.equal(lookups, 0);
  assert.deepEqual(result.elements.map((e) => e.node.id), [visible.id]);
});
