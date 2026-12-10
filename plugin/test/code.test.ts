// Automated integration & coordinator regression tests for plugin/src/code.ts
// Covers scan/export lifecycle, asset retrieval, failure handling, retry, and cache integrity.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type {
  MainMessage,
  Settings,
  Envelope,
  ElementSummary,
} from "../src/types";
import {
  BoundedBinaryCache,
  binaryAssetCache,
  resetSessionFileKey,
  resetActiveSelectionContext,
  DEFAULT_MAX_BINARY_CACHE_BYTES,
} from "../src/code";

// Header-only PNG fixture for the export engine's IHDR dimension inspection.
function pngMock(width: number, height: number, length = 24, fill = 0): Uint8Array {
  const bytes = new Uint8Array(length).fill(fill);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  bytes.set([(width >>> 24) & 255, (width >>> 16) & 255, (width >>> 8) & 255, width & 255, (height >>> 24) & 255, (height >>> 16) & 255, (height >>> 8) & 255, height & 255], 16);
  return bytes;
}

// ---------------------------------------------------------------------------
// Mock Scene Graph & Figma Runtime
// ---------------------------------------------------------------------------

class MockSceneNode {
  id: string;
  name: string;
  type: string;
  width: number;
  height: number;
  visible: boolean;
  x: number;
  y: number;
  parent: MockSceneNode | null = null;
  children: MockSceneNode[] = [];
  fills: unknown[] = [];
  strokes: unknown[] = [];
  effects: unknown[] = [];
  isMask = false;
  removed = false;
  key?: string;
  description?: string;
  mainComponent?: MockSceneNode | null;
  variantProperties?: Record<string, string>;
  absoluteBoundingBox: { x: number; y: number; width: number; height: number };
  pluginData: Record<string, string> = {};

  shouldFailSvg: boolean;
  shouldTimeout: boolean;
  delayExportMs: number;
  customPngBytes?: Uint8Array;

  constructor(opts: {
    id: string;
    name: string;
    type?: string;
    width?: number;
    height?: number;
    x?: number;
    y?: number;
    visible?: boolean;
    children?: MockSceneNode[];
    fills?: unknown[];
    strokes?: unknown[];
    effects?: unknown[];
    key?: string;
    description?: string;
    mainComponent?: MockSceneNode | null;
    variantProperties?: Record<string, string>;
    shouldFailSvg?: boolean;
    shouldTimeout?: boolean;
    delayExportMs?: number;
    customPngBytes?: Uint8Array;
    pluginData?: Record<string, string>;
  }) {
    this.id = opts.id;
    this.name = opts.name;
    this.type = opts.type || "FRAME";
    this.width = opts.width ?? 100;
    this.height = opts.height ?? 100;
    this.x = opts.x ?? 0;
    this.y = opts.y ?? 0;
    this.visible = opts.visible ?? true;
    this.fills = opts.fills ?? [
      { type: "SOLID", visible: true, color: { r: 0.2, g: 0.4, b: 0.8 } },
    ];
    this.strokes = opts.strokes ?? [];
    this.effects = opts.effects ?? [];
    this.key = opts.key;
    this.description = opts.description;
    this.mainComponent = opts.mainComponent;
    this.variantProperties = opts.variantProperties;
    this.shouldFailSvg = opts.shouldFailSvg ?? false;
    this.shouldTimeout = opts.shouldTimeout ?? false;
    this.delayExportMs = opts.delayExportMs ?? 0;
    this.customPngBytes = opts.customPngBytes;
    this.pluginData = { ...(opts.pluginData || {}) };
    this.absoluteBoundingBox = {
      x: this.x,
      y: this.y,
      width: this.width,
      height: this.height,
    };

    if (opts.children) {
      this.children = opts.children;
      for (const child of this.children) {
        child.parent = this;
      }
    }
  }

  getPluginData(key: string): string {
    return this.pluginData[key] || "";
  }

  setPluginData(key: string, value: string): void {
    this.pluginData[key] = value;
  }

  async loadAsync(): Promise<void> {
    // Dynamic-page simulated load
  }

  async getMainComponentAsync(): Promise<MockSceneNode | null> {
    return this.mainComponent ?? null;
  }

  async exportAsync(settings: {
    format: string;
    constraint?: { type: string; value: number };
    svgOutlineText?: boolean;
  }): Promise<Uint8Array> {
    if (this.shouldTimeout) {
      throw new Error("Render execution exceeded timeoutMs: png1x_timeout");
    }

    if (this.delayExportMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayExportMs));
    }

    if (settings.format === "SVG") {
      if (this.shouldFailSvg) {
        throw new Error("SVG render failed: simulation error");
      }
      return new TextEncoder().encode(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${this.width}" height="${this.height}"><rect width="100%" height="100%" fill="#336699"/></svg>`
      );
    }

    if (this.customPngBytes) {
      return this.customPngBytes;
    }

    return pngMock(this.width, this.height);
  }
}

interface TestContext {
  messages: MainMessage[];
  notifications: Array<{ msg: string; opts?: unknown }>;
  storage: Record<string, unknown>;
  closedPlugin: boolean;
  uiOptions: unknown;
  nodeMap: Map<string, MockSceneNode>;
  fetchCalled: boolean;
  fetchCalls: Array<{ url: string; options?: unknown }>;
  dispatchUi: (msg: unknown) => Promise<void>;
  mockFigma: any;
  binaryAssetCache: BoundedBinaryCache;
}

let testCounter = 0;
let originalFetch: typeof globalThis.fetch;
let originalFigma: unknown;
let originalHtml: unknown;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalFigma = (globalThis as any).figma;
  originalHtml = (globalThis as any).__html__;
  resetSessionFileKey();
  resetActiveSelectionContext();
  binaryAssetCache.setMaxBytes(DEFAULT_MAX_BINARY_CACHE_BYTES);
  binaryAssetCache.clear();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  (globalThis as any).figma = originalFigma;
  (globalThis as any).__html__ = originalHtml;
  binaryAssetCache.setMaxBytes(DEFAULT_MAX_BINARY_CACHE_BYTES);
  binaryAssetCache.clear();
});

async function setupTestEnvironment(opts?: {
  fileKey?: string | null;
  nodes?: MockSceneNode[];
  initialStorage?: Record<string, unknown>;
  currentUser?: { id: string; name: string; photoUrl?: string | null } | null;
  customFetch?: typeof globalThis.fetch;
  settings?: Partial<Settings>;
}): Promise<TestContext> {
  testCounter++;
  const runId = `t${testCounter}_${Date.now()}`;

  const messages: MainMessage[] = [];
  const notifications: Array<{ msg: string; opts?: unknown }> = [];
  const storage: Record<string, unknown> = { ...(opts?.initialStorage || {}) };
  if (opts?.settings) {
    storage["dez.settings.v1"] = {
      apiBaseUrl: "",
      apiToken: "",
      includeSvg: true,
      includePng2x: true,
      granularity: "balanced",
      concurrency: 1,
      reexportArchived: false,
      thumbnails: true,
      ...opts.settings,
    };
  }

  const state = {
    closedPlugin: false,
  };
  let uiOptions: unknown = null;
  let fetchCalled = false;
  const fetchCalls: Array<{ url: string; options?: unknown }> = [];

  if (opts?.customFetch) {
    globalThis.fetch = (async (url: string | URL | Request, reqOpts?: RequestInit) => {
      fetchCalled = true;
      const urlStr = typeof url === "string" ? url : url.toString();
      fetchCalls.push({ url: urlStr, options: reqOpts });
      return opts.customFetch!(url, reqOpts);
    }) as typeof globalThis.fetch;
  } else {
    globalThis.fetch = (async (url: string | URL | Request, reqOpts?: RequestInit) => {
      fetchCalled = true;
      const urlStr = typeof url === "string" ? url : url.toString();
      fetchCalls.push({ url: urlStr, options: reqOpts });
      throw new Error(`Unexpected network call in offline test to: ${urlStr}`);
    }) as typeof globalThis.fetch;
  }

  // Build document scene tree
  const iconNode =
    opts?.nodes?.find((n) => n.id === "comp-icon") ||
    new MockSceneNode({
      id: "comp-icon",
      name: "icon/search",
      type: "COMPONENT",
      width: 24,
      height: 24,
    });

  const cardNode =
    opts?.nodes?.find((n) => n.id === "frame-card") ||
    new MockSceneNode({
      id: "frame-card",
      name: "Card / Product Preview",
      type: "FRAME",
      width: 320,
      height: 240,
    });

  const defaultNodes = [iconNode, cardNode];
  const pageNodes = opts?.nodes ?? defaultNodes;

  const page = new MockSceneNode({
    id: "page-1",
    name: "Design System UI",
    type: "PAGE",
    children: pageNodes,
  });

  const root = new MockSceneNode({
    id: "0:0",
    name: "Core Design System",
    type: "DOCUMENT",
    children: [page],
  });
  page.parent = root;

  const nodeMap = new Map<string, MockSceneNode>();
  nodeMap.set(root.id, root);
  nodeMap.set(page.id, page);
  function indexNodes(node: MockSceneNode) {
    nodeMap.set(node.id, node);
    for (const child of node.children) {
      indexNodes(child);
    }
  }
  for (const child of pageNodes) {
    indexNodes(child);
  }

  (globalThis as any).__html__ = "<html><body>dez-Archive Test UI</body></html>";

  const mockFigma = {
    fileKey: opts?.fileKey !== undefined ? opts.fileKey : null,
    root,
    currentPage: page,
    currentUser:
      opts?.currentUser !== undefined
        ? opts.currentUser
        : { id: "usr-42", name: "Ada Lovelace", photoUrl: "https://example.com/ada.png" },
    skipInvisibleInstanceChildren: false,
    clientStorage: {
      getAsync: async (k: string) => storage[k] ?? null,
      setAsync: async (k: string, v: unknown) => {
        storage[k] = v;
      },
      deleteAsync: async (k: string) => {
        delete storage[k];
      },
    },
    ui: {
      postMessage: (msg: MainMessage) => {
        messages.push(msg);
      },
      onmessage: null as ((msg: unknown) => Promise<void>) | null,
    },
    getNodeByIdAsync: async (id: string) => nodeMap.get(id) || null,
    notify: (msg: string, notifOpts?: unknown) => {
      notifications.push({ msg, opts: notifOpts });
    },
    closePlugin: () => {
      state.closedPlugin = true;
    },
    showUI: (_html: string, options: unknown) => {
      uiOptions = options;
    },
  };

  (globalThis as any).figma = mockFigma;

  const mod = await import(`../src/code.ts?runId=${runId}`);
  await new Promise((r) => setTimeout(r, 20));

  const dispatchUi = async (msg: unknown) => {
    if (!mockFigma.ui.onmessage) {
      throw new Error("figma.ui.onmessage handler was not registered by code.ts");
    }
    await mockFigma.ui.onmessage(msg);
  };

  return {
    messages,
    notifications,
    storage,
    get closedPlugin() {
      return state.closedPlugin;
    },
    uiOptions,
    nodeMap,
    get fetchCalled() {
      return fetchCalled;
    },
    fetchCalls,
    dispatchUi,
    mockFigma,
    binaryAssetCache: mod.binaryAssetCache,
  };
}

// ---------------------------------------------------------------------------
// Baseline Lifecycle & Offline Tests
// ---------------------------------------------------------------------------

test("Integration: Plugin initial boot emits showUI and INIT_STATE", async () => {
  const ctx = await setupTestEnvironment({ fileKey: null });

  assert.ok(ctx.uiOptions, "figma.showUI must be called on launch");
  assert.deepEqual(ctx.uiOptions, {
    width: 480,
    height: 720,
    title: "dez-Archive Exporter",
    themeColors: true,
  });

  const initMsg = ctx.messages.find((m) => m.type === "INIT_STATE") as any;
  assert.ok(initMsg, "Must post INIT_STATE message");
  assert.equal(initMsg.fileName, "Core Design System");
  assert.equal(initMsg.fileKey, null);
  assert.equal(initMsg.fileKeySource, "unknown");
  assert.equal(initMsg.pages.length, 1);
  assert.equal(initMsg.pages[0].name, "Design System UI");
  assert.equal(initMsg.pages[0].loaded, true);
  assert.equal(initMsg.user.name, "Ada Lovelace");
  assert.equal(initMsg.capabilities.fileKey, false);
});

test("Offline export uses the dimensions at render time and exposes cached assets", async () => {
  const ctx = await setupTestEnvironment({ fileKey: null });
  ctx.messages.length = 0;

  await ctx.dispatchUi({
    type: "SCAN",
    scope: "page",
    granularity: "balanced",
  });

  const scanProgress = ctx.messages.find((m) => m.type === "SCAN_PROGRESS") as any;
  assert.ok(scanProgress, "Must post SCAN_PROGRESS message");
  assert.equal(scanProgress.scanned, 0);

  const scanResult = ctx.messages.find((m) => m.type === "SCAN_RESULT") as any;
  assert.ok(scanResult, "Must post SCAN_RESULT message");
  assert.equal(scanResult.elements.length, 2);

  const iconSummary = scanResult.elements.find((e: ElementSummary) => e.id === "comp-icon");
  const cardSummary = scanResult.elements.find((e: ElementSummary) => e.id === "frame-card");

  assert.ok(iconSummary, "comp-icon must be discovered");
  assert.equal(iconSummary.elementType, "icon");
  assert.equal(cardSummary.width, 320);
  assert.equal(cardSummary.height, 240);

  assert.equal(iconSummary.archived, false, "Offline scan element must have archived: false");
  assert.equal(iconSummary.status, "discovered");
  assert.equal(cardSummary.archived, false);
  assert.equal(cardSummary.status, "discovered");

  const serverArchiveStatus = ctx.messages.find(
    (m) => m.type === "ARCHIVE_STATUS" && (m as any).source === "server"
  );
  assert.equal(serverArchiveStatus, undefined, "Must not query server archive status in offline mode");

  const card = ctx.nodeMap.get("frame-card")!;
  card.width = 480;
  card.height = 360;

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["comp-icon", "frame-card"],
    includeSvg: true,
    includePng2x: true,
  });

  const batchDone = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone, "Must post BATCH_DONE message");
  assert.equal(batchDone.uploaded, 0);
  assert.equal(batchDone.localOnly, true);
  assert.equal(batchDone.exportedCount, 2);
  assert.equal(batchDone.failed, 0);
  assert.equal(batchDone.skipped, 0);

  const envelopeReady = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envelopeReady);
  const envelope: Envelope = envelopeReady.payload.envelope;
  assert.equal(envelope.elementCount, 2);
  assert.deepEqual(envelope.elements.find((element) => element.id === card.id)?.dimensions, {
    width: 480, height: 360, aspectRatio: 1.333,
  });

  for (const element of envelope.elements) {
    assert.equal(element.archiveStatus, "new");
    assert.ok(element.assetFiles.png1x);
    assert.ok(element.assetFiles.png2x);
    assert.ok(element.assetFiles.svg);
    assert.ok(element.contentHash.startsWith("sha256:"));
  }

  // Verify GET_ASSET retrieves cached asset
  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "GET_ASSET",
    id: "comp-icon",
    kind: "png1x",
  });

  const assetMsg = ctx.messages.find((m) => m.type === "ASSET") as any;
  assert.ok(assetMsg);
  assert.equal(assetMsg.id, "comp-icon");
  assert.ok(assetMsg.bytes instanceof Uint8Array);
  assert.ok(assetMsg.bytes.byteLength > 0);
  assert.equal(ctx.fetchCalled, false);
});

test("Offline export counts a timeout and a missing node while keeping the successful render", async () => {
  const good = new MockSceneNode({ id: "good-node", name: "Good node" });
  const timeout = new MockSceneNode({ id: "timeout-node", name: "Timed out", shouldTimeout: true });
  const ctx = await setupTestEnvironment({ nodes: [good, timeout] });

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: [good.id, timeout.id, "ghost-node-999"],
    concurrency: 1,
    localOnly: true,
  });

  const failedMsg = ctx.messages.find(
    (m) =>
      m.type === "ELEMENT_STATUS" &&
      (m as any).id === "ghost-node-999" &&
      (m as any).status === "failed"
  ) as any;
  assert.ok(failedMsg);
  assert.equal(failedMsg.error, "Element node not found on canvas");

  const batchDone = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone);
  assert.equal(batchDone.uploaded, 0);
  assert.equal(batchDone.exportedCount, 1);
  assert.equal(batchDone.failed, 2);
  assert.equal(batchDone.skipped, 0);

  const envelopeReady = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envelopeReady);
  assert.deepEqual(envelopeReady.payload.envelope.elements.map((element: Envelope["elements"][number]) => element.id), [good.id]);
});

test("Integration: Local export tolerates optional SVG failure while preserving warning and PNG bytes", async () => {
  const pngBytes = pngMock(64, 64);
  const brokenSvgNode = new MockSceneNode({
    id: "broken-svg-comp",
    name: "Broken Svg Component",
    type: "COMPONENT",
    width: 64,
    height: 64,
    shouldFailSvg: true,
    customPngBytes: pngBytes,
  });

  const ctx = await setupTestEnvironment({
    nodes: [brokenSvgNode],
  });

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["broken-svg-comp"],
    localOnly: true,
    includeSvg: true,
  });

  const batchDone = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone);
  assert.equal(batchDone.failed, 0);
  assert.equal(batchDone.exportedCount, 1);
  assert.equal(batchDone.exportReport.complete, true);
  assert.equal(batchDone.exportReport.failed.length, 0);

  const envelopeReady = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envelopeReady);
  const element = envelopeReady.payload.envelope.elements[0];
  assert.equal(element.assetFiles.svg.status, "failed");
  assert.equal(element.assetFiles.svg.sha256, undefined);
  assert.ok(element.warnings.some((warning: any) => warning.code === "svg_export_failed"));
  ctx.messages.length = 0;
  await ctx.dispatchUi({ type: "GET_ASSET", id: "broken-svg-comp", kind: "png1x" });
  const pngAsset = ctx.messages.find((m) => m.type === "ASSET") as any;
  assert.deepEqual(pngAsset.bytes, pngBytes);
});

test("A pasted Figma URL resolves the file key for the current session", async () => {
  const ctx = await setupTestEnvironment({ fileKey: null });

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "RESOLVE_FILE_KEY",
    url: "https://www.figma.com/design/AbCdEfGhIjK12345/Design-System-2026?node-id=0-1",
  });

  // Must NOT store persistent keys in clientStorage across sessions
  for (const k of Object.keys(ctx.storage)) {
    assert.equal(k.startsWith("dez.fileKey"), false, "Must not persist pasted key to clientStorage");
  }

  const initMsg = ctx.messages.find((m) => m.type === "INIT_STATE") as any;
  assert.ok(initMsg);
  assert.equal(initMsg.fileKey, "AbCdEfGhIjK12345");
  assert.equal(initMsg.fileKeySource, "pasted_url");

  resetSessionFileKey();
  const reopened = await setupTestEnvironment({ fileKey: null });
  const reopenedInit = reopened.messages.find((m) => m.type === "INIT_STATE");
  assert.equal(reopenedInit?.fileKey, null);
  assert.equal(reopenedInit?.fileKeySource, "unknown");
});

test("Integration: SAVE_SETTINGS updates settings and emits SETTINGS_SAVED", async () => {
  const ctx = await setupTestEnvironment();

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "SAVE_SETTINGS",
    settings: {
      includePng2x: false,
      concurrency: 2,
    },
  });

  const savedMsg = ctx.messages.find((m) => m.type === "SETTINGS_SAVED") as any;
  assert.ok(savedMsg);
  assert.equal(savedMsg.settings.includePng2x, false);
  assert.equal(savedMsg.settings.concurrency, 2);
});

test("Integration: CLOSE message invokes figma.closePlugin", async () => {
  const ctx = await setupTestEnvironment();
  assert.equal(ctx.closedPlugin, false);
  await ctx.dispatchUi({ type: "CLOSE" });
  assert.equal(ctx.closedPlugin, true);
});

// ---------------------------------------------------------------------------
// Concrete Bug Fixes & Regression Tests
// ---------------------------------------------------------------------------

test("Regression 1: Bounded binary cache pins current run assets and fails element visibly on budget overflow", async () => {
  // Each node will generate distinct custom PNG bytes of 120 bytes each
  const n1 = new MockSceneNode({
    id: "node-1",
    name: "Node 1",
    customPngBytes: pngMock(100, 100, 120, 1), // 120 bytes
  });
  const n2 = new MockSceneNode({
    id: "node-2",
    name: "Node 2",
    customPngBytes: pngMock(100, 100, 120, 2), // 120 bytes
  });
  const n3 = new MockSceneNode({
    id: "node-3",
    name: "Node 3 (Exceeds 250 limit)",
    customPngBytes: pngMock(100, 100, 120, 3), // 120 bytes (120+120+120 = 360 > 250)
  });
  const n4 = new MockSceneNode({
    id: "node-4",
    name: "Node 4",
    customPngBytes: pngMock(100, 100, 120, 4),
  });

  const ctx = await setupTestEnvironment({
    nodes: [n1, n2, n3, n4],
  });

  // Inject small budget seam: 250 bytes on the active cache instance
  ctx.binaryAssetCache.setMaxBytes(250);

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["node-1", "node-2", "node-3", "node-4"],
    localOnly: true,
    includePng2x: false,
    includeSvg: false,
    concurrency: 1,
  });

  // Offending element (node-3) must visibly fail with budget message
  const failedNode3 = ctx.messages.find(
    (m) => m.type === "ELEMENT_STATUS" && (m as any).id === "node-3" && (m as any).status === "failed"
  ) as any;
  assert.ok(failedNode3, "Offending element exceeding budget must fail visibly");
  assert.match(failedNode3.error, /budget exceeded/i);

  // Queue must stop, node-4 skipped
  const batchDone = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone);
  assert.equal(batchDone.exportedCount, 2, "Only node-1 and node-2 should succeed");
  assert.equal(batchDone.failed, 1, "Offending element node-3 is failed");
  assert.equal(batchDone.skipped, 1, "Remaining node-4 is skipped");

  // CRITICAL PINNING ASSERTION: node-1 and node-2 must NOT have been evicted!
  assert.equal(ctx.binaryAssetCache.has("node-1", "png1x"), true, "node-1 assets must remain pinned");
  assert.equal(ctx.binaryAssetCache.has("node-2", "png1x"), true, "node-2 assets must remain pinned");
  assert.equal(ctx.binaryAssetCache.has("node-3", "png1x"), false, "node-3 assets rolled back");

  // Envelope must only declare node-1 and node-2
  const envReady = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envReady);
  assert.equal(envReady.payload.envelope.elementCount, 2);
  assert.equal(envReady.payload.envelope.elements[0].id, "node-1");
  assert.equal(envReady.payload.envelope.elements[1].id, "node-2");

  // GET_ASSET for completed elements must succeed
  ctx.messages.length = 0;
  await ctx.dispatchUi({ type: "GET_ASSET", id: "node-1", kind: "png1x" });
  const asset1 = ctx.messages.find((m) => m.type === "ASSET") as any;
  assert.ok(asset1 && asset1.bytes instanceof Uint8Array);
});

test("Regression 3: Render timeout cutoff stops new exports after 3 timeouts with accurate counts", async () => {
  const t1 = new MockSceneNode({ id: "to-1", name: "Timeout 1", shouldTimeout: true });
  const t2 = new MockSceneNode({ id: "to-2", name: "Timeout 2", shouldTimeout: true });
  const t3 = new MockSceneNode({ id: "to-3", name: "Timeout 3", shouldTimeout: true });
  const t4 = new MockSceneNode({ id: "to-4", name: "Timeout 4", shouldTimeout: true });
  const t5 = new MockSceneNode({ id: "to-5", name: "Timeout 5", shouldTimeout: true });

  const ctx = await setupTestEnvironment({
    nodes: [t1, t2, t3, t4, t5],
  });

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["to-1", "to-2", "to-3", "to-4", "to-5"],
    localOnly: true,
    concurrency: 1,
  });

  const batchDone = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone);
  // Cutoff happens after 3 timeouts; t4 and t5 are skipped
  assert.equal(batchDone.failed, 3, "Exact count: 3 failed timeouts");
  assert.equal(batchDone.skipped, 2, "Exact count: 2 skipped remaining nodes");
  assert.equal(batchDone.exportedCount, 0);
  assert.ok(
    ctx.notifications.some((n) => n.msg.includes("Render timeouts exceeded threshold")),
    "Must notify user about render timeouts cutoff"
  );
});

test("Regression 4: Fatal 401 skips completeBatch and retains render snapshot in envelope", async () => {
  let completeBatchCalled = false;

  const customFetch: typeof globalThis.fetch = async (url, opts) => {
    const urlStr = url.toString();
    if (urlStr.endsWith("/v1/archive/batches") && opts?.method === "POST") {
      return new Response(JSON.stringify({ batchId: "btc_401_test" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (urlStr.includes("/elements")) {
      // Simulate 401 Unauthorized
      return new Response(JSON.stringify({ error: "API token unauthorized (401)" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (urlStr.includes("/complete")) {
      completeBatchCalled = true;
      return new Response(JSON.stringify({ status: "completed" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const ctx = await setupTestEnvironment({
    fileKey: "cloud-key-401",
    customFetch,
    settings: {
      apiBaseUrl: "https://api.example.com",
    },
  });

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["comp-icon"],
  });

  // Verify non-retryable ERROR was posted
  const err401 = ctx.messages.find(
    (m) => m.type === "ERROR" && (m as any).scope === "upload" && (m as any).retryable === false
  );
  assert.ok(err401);
  const terminalIndex = ctx.messages.indexOf(err401);
  const completionIndex = ctx.messages.findIndex(message => message.type === "BATCH_DONE");
  assert.ok(completionIndex >= 0 && terminalIndex > completionIndex,
    "Fatal guidance must follow batch completion so Retry stays hidden");

  // completeBatch must NOT have been called on invalid client!
  assert.equal(completeBatchCalled, false, "Must not call completeBatch after fatal 401");

  // Snapshot must be retained for download
  const envReady = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envReady);
  assert.equal(envReady.payload.envelope.elements.length, 1);
  assert.equal(envReady.payload.envelope.elements[0].archiveStatus, "unknown");
  const report = envReady.payload.envelope.exportReport;
  assert.equal(report.complete, false);
  assert.deepEqual(report.failed.map(({ id }: { id: string }) => id), ["comp-icon"]);
  assert.deepEqual(report.skippedIds, []);

  // Assets remain cached for local download
  assert.equal(ctx.binaryAssetCache.has("comp-icon", "png1x"), true);
});

test("Regression 5: Prior run renders preserved when new createBatch fails", async () => {
  const ctx = await setupTestEnvironment({ fileKey: null });
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["comp-icon"],
    localOnly: true,
  });

  assert.equal(ctx.binaryAssetCache.has("comp-icon", "png1x"), true, "Previous snapshot is cached");

  globalThis.fetch = async () =>
    Response.json({ error: "Batch creation failed" }, { status: 400 });

  await ctx.dispatchUi({
    type: "SAVE_SETTINGS",
    settings: { apiBaseUrl: "https://api.example.com" },
  });

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["frame-card"],
    localOnly: false,
  });

  const err = ctx.messages.find((m) => m.type === "ERROR" && (m as any).scope === "upload");
  assert.ok(err, "Must report upload error on createBatch failure");

  assert.equal(ctx.binaryAssetCache.has("comp-icon", "png1x"), true);

  ctx.messages.length = 0;
  await ctx.dispatchUi({ type: "GET_ASSET", id: "comp-icon", kind: "png1x" });
  const assetMsg = ctx.messages.find((m) => m.type === "ASSET") as any;
  assert.ok(assetMsg && assetMsg.bytes instanceof Uint8Array);

  await ctx.dispatchUi({ type: "SAVE_SETTINGS", settings: { apiBaseUrl: "" } });
  ctx.messages.length = 0;
  await ctx.dispatchUi({ type: "RETRY", ids: [] });
  const ready = ctx.messages.find((msg) => msg.type === "ENVELOPE_READY");
  assert.ok(ready);
  assert.deepEqual(ready.payload.envelope.exportReport, {
    requestedIds: ["frame-card"],
    failed: [],
    skippedIds: [],
    complete: true,
  });
  assert.equal(ctx.binaryAssetCache.has("frame-card", "png1x"), true);
  assert.equal(ctx.binaryAssetCache.has("comp-icon", "png1x"), false);
});

test("Regression 6: Mutation guards protect active render through package handoff with optional runId", async () => {
  const slowNode = new MockSceneNode({
    id: "slow-guard-node",
    name: "Slow Guard Node",
    delayExportMs: 60,
  });

  const ctx = await setupTestEnvironment({
    nodes: [slowNode],
  });

  ctx.messages.length = 0;
  const exportPromise = ctx.dispatchUi({
    type: "EXPORT",
    ids: ["slow-guard-node"],
    localOnly: true,
    runId: "run-alpha-42",
  });

  // Wait for worker to enter rendering
  await new Promise((r) => setTimeout(r, 15));

  // Attempt mutations during active run
  await ctx.dispatchUi({ type: "SCAN", scope: "page", granularity: "balanced" });
  await ctx.dispatchUi({ type: "RESOLVE_FILE_KEY", url: "https://figma.com/design/key1/File1" });
  await ctx.dispatchUi({ type: "SAVE_SETTINGS", settings: { concurrency: 1 } });
  await ctx.dispatchUi({ type: "EXPORT", ids: ["slow-guard-node"], localOnly: true });

  assert.ok(ctx.notifications.some((n) => n.msg.includes("Cannot scan while export")));
  assert.ok(ctx.notifications.some((n) => n.msg.includes("Cannot change file key while export")));
  assert.ok(ctx.notifications.some((n) => n.msg.includes("Cannot change settings while export")));
  assert.ok(ctx.notifications.some((n) => n.msg.includes("Export is already running")));

  await exportPromise;

  // Outgoing messages must carry runId: "run-alpha-42"
  const batchDone = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone);
  assert.equal(batchDone.runId, "run-alpha-42");

  const envReady = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envReady);
  assert.equal(envReady.runId, "run-alpha-42");

  const elemStatus = ctx.messages.find((m) => m.type === "ELEMENT_STATUS") as any;
  assert.ok(elemStatus);
  assert.equal(elemStatus.runId, "run-alpha-42");
});

test("Regression 7: Local retry mode honors localOnly option without uploading to server", async () => {
  let fetchAttempted = false;
  const customFetch: typeof globalThis.fetch = async () => {
    fetchAttempted = true;
    return new Response("ok", { status: 200 });
  };

  const ctx = await setupTestEnvironment({
    fileKey: "cloud-key-123",
    customFetch,
    settings: {
      apiBaseUrl: "https://api.example.com",
    },
  });

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "RETRY",
    ids: ["comp-icon"],
    localOnly: true,
    runId: "retry-run-1",
  });

  const batchDone = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone);
  assert.equal(batchDone.runId, "retry-run-1");
  assert.equal(batchDone.localOnly, true);
  assert.equal(batchDone.uploaded, 0);
  assert.equal(batchDone.exportedCount, 1);
  assert.equal(fetchAttempted, false, "Local retry must not trigger network calls");
});

test("Regression 10: Bounded binary cache shares exact buffers between identical assets", () => {
  const cache = new BoundedBinaryCache(1024 * 1024);

  const sharedBytes = new Uint8Array([1, 2, 3, 4, 5]);
  const duplicateBytes = new Uint8Array([1, 2, 3, 4, 5]);
  const hash = "sha256_mock_identical_bytes";

  const resA = cache.storeElementAssets("el-a", [{ kind: "png1x", bytes: sharedBytes, hash }]);
  const resB = cache.storeElementAssets("el-b", [{ kind: "png1x", bytes: duplicateBytes, hash }]);

  assert.ok(resA.ok && resB.ok);
  assert.equal(resA.sharedAssets?.png1x, resB.sharedAssets?.png1x);
  assert.equal(cache.get("el-a", "png1x"), cache.get("el-b", "png1x"));
  assert.equal(cache.getBufferCount(), 1);
  assert.equal(cache.getCurrentBytes(), 5);

  cache.delete("el-a");
  assert.equal(cache.get("el-b", "png1x")?.byteLength, 5);
  assert.equal(cache.getCurrentBytes(), 5);

  cache.delete("el-b");
  assert.equal(cache.getCurrentBytes(), 0);
  assert.equal(cache.getBufferCount(), 0);
});

test("Regression 11: GET_ASSET on missing/evicted asset serves explicit error without rerendering", async () => {
  const ctx = await setupTestEnvironment();

  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "GET_ASSET",
    id: "unexported-node",
    kind: "png1x",
  });

  const assetMsg = ctx.messages.find((m) => m.type === "ASSET") as any;
  assert.ok(assetMsg);
  assert.equal(assetMsg.id, "unexported-node");
  assert.equal(assetMsg.bytes, null);
  assert.ok(assetMsg.error);
  assert.match(assetMsg.error, /not in cache/i);
});

test("Retry merges the repaired render and a fresh export starts a new snapshot", async () => {
  const bytesA = pngMock(100, 100, 28, 65);
  const bytesB = pngMock(100, 100, 28, 66);
  const bytesC = pngMock(100, 100, 28, 67);

  const nodeA = new MockSceneNode({
    id: "node-A",
    name: "Component Alpha",
    customPngBytes: bytesA,
  });
  const nodeB = new MockSceneNode({
    id: "node-B",
    name: "Component Beta",
    customPngBytes: bytesB,
    shouldTimeout: true, // Initially fails render/timeout in export
  });
  const nodeC = new MockSceneNode({
    id: "node-C",
    name: "Component Gamma",
    customPngBytes: bytesC,
  });

  const ctx = await setupTestEnvironment({
    nodes: [nodeA, nodeB, nodeC],
  });

  // 1. Initial EXPORT of [node-A, node-B]
  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["node-A", "node-B"],
    localOnly: true,
    includeSvg: false,
    includePng2x: false,
    concurrency: 1,
    runId: "run-export-1",
  });

  // Check BATCH_DONE from first export
  const batchDone1 = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDone1);
  assert.equal(batchDone1.exportedCount, 1, "node-A succeeded");
  assert.equal(batchDone1.failed, 1, "node-B failed (render failed)");
  assert.equal(batchDone1.exportReport.complete, false, "Export report is incomplete");
  assert.equal(batchDone1.exportReport.failed.length, 1);
  assert.equal(batchDone1.exportReport.failed[0].id, "node-B");

  const envReady1 = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envReady1);
  assert.equal(envReady1.payload.envelope.elements.length, 1);
  assert.equal(envReady1.payload.envelope.elements[0].id, "node-A");
  assert.equal(envReady1.payload.exportReport.complete, false);

  // 2. Fix the simulation issue on node-B
  nodeB.shouldTimeout = false;

  // 3. Attempt unrelated retry ID first: must be rejected
  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "RETRY",
    ids: ["unrelated-node-z"],
    runId: "run-retry-invalid",
  });
  assert.ok(
    ctx.notifications.some((n) => n.msg.includes("Retry IDs do not match active selection")),
    "Must reject unrelated retry IDs"
  );

  // 4. Dispatch valid RETRY for failed node-B
  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "RETRY",
    ids: ["node-B"],
    runId: "run-retry-valid",
  });

  // Check BATCH_DONE from retry
  const batchDoneRetry = ctx.messages.find((m) => m.type === "BATCH_DONE") as any;
  assert.ok(batchDoneRetry);
  assert.equal(batchDoneRetry.runId, "run-retry-valid");
  // CRITICAL UNION ASSERTION: exportedCount is 2 (both node-A and node-B)!
  assert.equal(batchDoneRetry.exportedCount, 2, "Exact union count: both node-A and node-B");
  assert.equal(batchDoneRetry.failed, 0, "No failures remain");
  assert.equal(batchDoneRetry.skipped, 0, "No skipped elements");
  assert.equal(batchDoneRetry.exportReport.complete, true, "Complete is now true!");
  assert.deepEqual(batchDoneRetry.exportReport.requestedIds, ["node-A", "node-B"]);
  assert.equal(batchDoneRetry.exportReport.failed.length, 0);

  // Check ENVELOPE_READY from retry
  const envReadyRetry = ctx.messages.find((m) => m.type === "ENVELOPE_READY") as any;
  assert.ok(envReadyRetry);
  const retryEnvelope = envReadyRetry.payload.envelope;
  assert.equal(retryEnvelope.elementCount, 2);
  const elementIds = retryEnvelope.elements.map((e: any) => e.id);
  assert.deepEqual(elementIds, ["node-A", "node-B"], "Envelope must contain exact source union [node-A, node-B]");
  assert.equal(retryEnvelope.warnings.length, 0, "Resolved warnings for node-B must be removed");

  // 5. CRITICAL RAW BYTES ASSERTIONS: GET_ASSET for node-A and node-B both succeed with original bytes!
  ctx.messages.length = 0;
  await ctx.dispatchUi({ type: "GET_ASSET", id: "node-A", kind: "png1x" });
  const assetMsgA = ctx.messages.find((m) => m.type === "ASSET") as any;
  assert.ok(assetMsgA && assetMsgA.bytes instanceof Uint8Array);
  assert.deepEqual(assetMsgA.bytes, bytesA, "Raw bytes of node-A must be retained across retry!");

  ctx.messages.length = 0;
  await ctx.dispatchUi({ type: "GET_ASSET", id: "node-B", kind: "png1x" });
  const assetMsgB = ctx.messages.find((m) => m.type === "ASSET") as any;
  assert.ok(assetMsgB && assetMsgB.bytes instanceof Uint8Array);
  assert.deepEqual(assetMsgB.bytes, bytesB, "Raw bytes of node-B must be available after retry!");

  // 6. NEW EXPORT on node-C: must NEVER resurrect node-A or node-B!
  ctx.messages.length = 0;
  await ctx.dispatchUi({
    type: "EXPORT",
    ids: ["node-C"],
    localOnly: true,
  });

  const envReadyNew = ctx.messages.find((m) => m.type === "ENVELOPE_READY");
  assert.deepEqual(envReadyNew?.payload.envelope.elements.map((element) => element.id), ["node-C"]);

  await ctx.dispatchUi({ type: "GET_ASSET", id: "node-C", kind: "png1x" });
  const assetC = ctx.messages.find((m) => m.type === "ASSET");
  assert.deepEqual(assetC?.bytes, bytesC);
});

test("a partial upload remains downloadable and an empty retry repairs it with pinned options", async () => {
  const id = " I12:34;56:78 ";
  const node = new MockSceneNode({ id, name: "Sample" });
  const batchReports: unknown[] = [];
  const assetKinds: string[] = [];
  let rejectPng = true;

  const ctx = await setupTestEnvironment({
    nodes: [node],
    settings: { apiBaseUrl: "https://api.example.com" },
    customFetch: async (url, options) => {
      const path = new URL(url.toString()).pathname;
      if (path.endsWith("/batches")) return Response.json({ batchId: "test-batch" });
      if (path.endsWith("/elements")) return Response.json({ elementUid: "test-element" });
      if (path.endsWith("/commit")) return Response.json({ archiveStatus: "new" });
      if (path.endsWith("/complete")) {
        batchReports.push(JSON.parse(String(options?.body)));
        return Response.json({ stored: 1 });
      }
      if (path.includes("/assets/")) {
        assetKinds.push(path.slice(path.lastIndexOf("/") + 1));
        return rejectPng ? Response.json({ error: "Upload rejected" }, { status: 400 }) : Response.json({});
      }
      return new Response("Not found", { status: 404 });
    },
  });

  function snapshot(): Envelope {
    const ready = ctx.messages.find((msg) => msg.type === "ENVELOPE_READY");
    assert.ok(ready);
    return ready.payload.envelope;
  }

  ctx.messages.length = 0;
  await ctx.dispatchUi({ type: "EXPORT", ids: [id], includeSvg: false, includePng2x: false });

  const first = snapshot();
  const failure = first.exportReport?.failed[0];
  assert.equal(failure?.id, id);
  assert.equal(first.exportReport?.complete, false);
  assert.deepEqual(first.elements.map((element) => element.id), [id]);
  assert.ok(first.elements[0].warnings.some(({ code }) => code === "upload_partial"));
  assert.ok(ctx.binaryAssetCache.has(id, "png1x"));
  assert.deepEqual(batchReports, [{ uploaded: [], failed: [failure] }]);

  ctx.messages.length = 0;
  node.shouldTimeout = true;
  await ctx.dispatchUi({ type: "RETRY", ids: [] });
  assert.equal(snapshot().exportReport?.failed[0]?.id, id);
  assert.deepEqual(snapshot().elements, first.elements);
  assert.ok(ctx.binaryAssetCache.has(id, "png1x"));

  ctx.messages.length = 0;
  node.shouldTimeout = false;
  rejectPng = false;
  const reportsBeforeLocalRetry = batchReports.length;
  await ctx.dispatchUi({ type: "RETRY", ids: [], localOnly: true, includeSvg: true, includePng2x: true });
  const repaired = snapshot();
  assert.deepEqual(repaired.exportReport, {
    requestedIds: [id],
    failed: [],
    skippedIds: [],
    complete: true,
  });
  assert.equal(repaired.elements[0].archiveStatus, "new");
  assert.ok(!repaired.elements[0].warnings.some(({ code }) => code.startsWith("upload_")));
  assert.deepEqual(assetKinds, ["png1x"]);
  assert.equal(batchReports.length, reportsBeforeLocalRetry);
});

test("replacing cached assets reclaims old bytes only when the replacement fits", () => {
  const cache = new BoundedBinaryCache(4);
  const oldBytes = new Uint8Array([1, 2]);
  const newBytes = new Uint8Array([1, 2, 3, 4]);
  assert.ok(cache.storeElementAssets("id", [{ kind: "png1x", bytes: oldBytes, hash: "old" }]).ok);

  const assets = [
    { kind: "png1x" as const, bytes: newBytes, hash: "new" },
    { kind: "png2x" as const, bytes: newBytes, hash: "new" },
  ];
  assert.ok(cache.storeElementAssets("other", [{ kind: "png1x", bytes: oldBytes, hash: "old" }]).ok);
  assert.equal(cache.storeElementAssets("id", assets).ok, false);
  assert.equal(cache.get("id", "png1x"), oldBytes);

  cache.delete("other");
  assert.ok(cache.storeElementAssets("id", assets).ok);
  assert.equal(cache.getCurrentBytes(), 4);
  assert.equal(cache.getBufferCount(), 1);
  assert.equal(cache.get("id", "png1x"), cache.get("id", "png2x"));
  cache.delete("id");
  assert.equal(cache.getCurrentBytes(), 0);
});

test("cancelling during a render keeps its bytes and reports the skipped upload", async () => {
  const id = "comp-icon";
  const node = new MockSceneNode({ id, name: "Sample" });
  const queued = new MockSceneNode({ id: "queued", name: "Queued" });
  const ctx = await setupTestEnvironment({
    nodes: [node, queued],
    settings: { apiBaseUrl: "https://api.example.com" },
    customFetch: async (url) => {
      if (url.toString().endsWith("/batches")) return Response.json({ batchId: "test-batch" });
      if (url.toString().endsWith("/complete")) return Response.json({ stored: 0 });
      assert.fail("Cancelled render must not upload");
    },
  });

  let queuedRenders = 0;
  queued.exportAsync = async () => {
    queuedRenders++;
    return pngMock(100, 100);
  };

  const render = node.exportAsync.bind(node);
  node.exportAsync = async (options) => {
    await ctx.dispatchUi({ type: "CANCEL" });
    return render(options);
  };

  await ctx.dispatchUi({ type: "EXPORT", ids: [id, queued.id], concurrency: 1, includeSvg: false, includePng2x: false });
  const ready = ctx.messages.find((msg) => msg.type === "ENVELOPE_READY");
  assert.ok(ready);
  assert.deepEqual(ready.payload.envelope.exportReport, {
    requestedIds: [id, queued.id],
    failed: [],
    skippedIds: [id, queued.id],
    complete: false,
  });
  assert.equal(ready.payload.envelope.elements[0].archiveStatus, "unknown");
  assert.ok(ctx.binaryAssetCache.has(id, "png1x"));
  assert.equal(queuedRenders, 0);
  assert.ok(ctx.notifications.some((notice) => notice.msg.includes("Cancelling")));
  assert.ok(ctx.messages.some((msg) => msg.type === "ELEMENT_STATUS" && msg.id === id && msg.status === "partial"));
});

test("cancelling during upload stops later assets and commit while preserving rendered bytes", async () => {
  const node = new MockSceneNode({ id: "cancel-upload", name: "Sample" });
  const requests: string[] = [];
  const ctx = await setupTestEnvironment({
    nodes: [node],
    settings: { apiBaseUrl: "https://api.example.com" },
    customFetch: async (url) => {
      const path = new URL(url.toString()).pathname;
      requests.push(path);
      if (path.endsWith("/batches")) return Response.json({ batchId: "test-batch" });
      if (path.endsWith("/elements")) return Response.json({ elementUid: "test-element" });
      if (path.endsWith("/assets/png1x")) await ctx.dispatchUi({ type: "CANCEL" });
      return Response.json({ archiveStatus: "new" });
    },
  });
  await ctx.dispatchUi({ type: "EXPORT", ids: [node.id], includeSvg: false, includePng2x: true });
  assert.equal(requests.some(path => path.endsWith("/assets/png2x") || path.endsWith("/commit")), false);
  assert.ok(ctx.binaryAssetCache.has(node.id, "png1x"));
  const ready = ctx.messages.find(msg => msg.type === "ENVELOPE_READY");
  assert.ok(ready);
  assert.equal(ready.payload.envelope.exportReport?.complete, false);
});
