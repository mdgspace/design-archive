import {
  canUseFetch,
  createApiClientFromSettings,
  DezApiClient,
  DezApiError,
} from "./api";
import { classifyElement, extractCategoryTags } from "./classify";
import type { DiscoveredElement } from "./discovery";
import {
  DEFAULT_EXPORT_TIMEOUT_MS,
  exportElement,
  type ExportableNode,
} from "./export";
import { sha256Hex } from "./hash";
import {
  buildElementV3,
  buildEnvelope,
  parseFileKey,
  toLegacyV1Envelope,
  toSnakeCase,
} from "./metadata";
import { runScan } from "./scan";
import {
  DEFAULT_SETTINGS,
  loadApiToken,
  loadSettings,
  saveApiToken,
  saveSettings,
} from "./settings";
import { analyzeSubtree } from "./stats";
import type {
  ArchiveStatus,
  AssetKind,
  ComponentRef,
  ElementStatus,
  ElementSummary,
  ElementV3,
  Granularity,
  MainMessage,
  ScopeKind,
  Settings,
  UserRef,
  Warning,
} from "./types";
import { delay } from "./utils";
import { PLUGIN_VERSION } from "./version";
import { ExportPlan, exportConcurrency, type ExportOptions } from "./export-plan";

if (typeof figma !== "undefined" && typeof figma.showUI === "function") {
  figma.showUI(__html__, {
    width: 480,
    height: 720,
    title: "dez-Archive Exporter",
    themeColors: true,
  });
}

export const DEFAULT_MAX_BINARY_CACHE_BYTES = 128 * 1024 * 1024; // 128 MiB

interface CacheBufferRecord {
  bytes: Uint8Array;
  refCount: number;
}

interface StoreAssetInput {
  kind: AssetKind;
  bytes: Uint8Array;
  hash: string;
}

type Assets = Partial<Record<AssetKind, Uint8Array>>;

export class BoundedBinaryCache {
  private currentBytes = 0;
  private readonly buffers = new Map<string, CacheBufferRecord>();
  private readonly entries = new Map<string, Partial<Record<AssetKind, string>>>();

  constructor(private maxBytes = DEFAULT_MAX_BINARY_CACHE_BYTES) {}

  setMaxBytes(bytes: number): void {
    this.maxBytes = bytes;
  }

  get(id: string, kind: AssetKind): Uint8Array | undefined {
    const hash = this.entries.get(id)?.[kind];
    return hash === undefined ? undefined : this.buffers.get(hash)?.bytes;
  }

  has(id: string, kind: AssetKind): boolean {
    return this.get(id, kind) !== undefined;
  }

  storeElementAssets(id: string, assets: StoreAssetInput[]):
    { ok: true; sharedAssets: Assets } | { ok: false; error: string } {
    const byKind = new Map(assets.map((asset) => [asset.kind, asset]));
    const incoming = new Map([...byKind.values()].map((asset) => [asset.hash, asset.bytes]));
    let projectedBytes = this.currentBytes;
    for (const [hash, bytes] of incoming) {
      if (!this.buffers.has(hash)) projectedBytes += bytes.byteLength;
    }

    const outgoing = new Map<string, number>();
    for (const hash of Object.values(this.entries.get(id) ?? {})) {
      if (!incoming.has(hash)) outgoing.set(hash, (outgoing.get(hash) ?? 0) + 1);
    }
    for (const [hash, count] of outgoing) {
      const buffer = this.buffers.get(hash)!;
      if (buffer.refCount === count) projectedBytes -= buffer.bytes.byteLength;
    }

    if (projectedBytes > this.maxBytes) {
      return {
        ok: false,
        error: "Export memory budget exceeded (~128MB). Suggest exporting a smaller selection.",
      };
    }

    // Acquire replacement references before releasing the old ones so identical bytes stay shared.
    const entry: Partial<Record<AssetKind, string>> = {};
    const sharedAssets: Assets = {};
    for (const { kind, bytes, hash } of byKind.values()) {
      let buffer = this.buffers.get(hash);
      if (!buffer) {
        buffer = { bytes, refCount: 0 };
        this.buffers.set(hash, buffer);
      }
      buffer.refCount++;
      entry[kind] = hash;
      sharedAssets[kind] = buffer.bytes;
    }

    this.delete(id);
    this.entries.set(id, entry);
    this.currentBytes = projectedBytes;
    return { ok: true, sharedAssets };
  }

  delete(id: string): void {
    for (const hash of Object.values(this.entries.get(id) ?? {})) {
      const buffer = this.buffers.get(hash)!;
      if (--buffer.refCount === 0) {
        this.buffers.delete(hash);
        this.currentBytes -= buffer.bytes.byteLength;
      }
    }
    this.entries.delete(id);
  }

  clear(): void {
    this.buffers.clear();
    this.entries.clear();
    this.currentBytes = 0;
  }

  getCurrentBytes(): number {
    return this.currentBytes;
  }

  getBufferCount(): number {
    return this.buffers.size;
  }
}

export const binaryAssetCache = new BoundedBinaryCache();

// Duplicated files must not inherit the pasted key from the original document.
let sessionPastedFileKey: string | null = null;

export function resetSessionFileKey(): void {
  sessionPastedFileKey = null;
}

let activeSelectionContext: ExportPlan | null = null;
let selectionStarted = false;

export function resetActiveSelectionContext(): void {
  activeSelectionContext = null;
  selectionStarted = false;
}

let activeSettings: Settings = { ...DEFAULT_SETTINGS };
let currentFileKey: string | null = null;
let currentFileKeySource = "unknown";

let currentScope: ScopeKind = "page";
let currentGranularity: Granularity = "balanced";

const discoveredCache = new Map<string, Pick<DiscoveredElement, "discoveredBy" | "scanRootId" | "decision">>();
let currentArchiveStatusMap: Record<string, { hash: string; archivedAt: string }> = {};

let isExportRunning = false;
let cancelRequested = false;

async function extractComponentRef(node: SceneNode): Promise<ComponentRef | null> {
  if (node.type === "COMPONENT") {
    const comp = node as ComponentNode;
    const parent = comp.parent;
    const isVariant = parent && parent.type === "COMPONENT_SET";
    return {
      key: comp.key || null,
      setId: isVariant ? parent.id : null,
      setName: isVariant ? parent.name : null,
      variantProperties: (comp.variantProperties as Record<string, string>) || null,
      description: comp.description || null,
    };
  }

  if (node.type === "INSTANCE") {
    const inst = node as InstanceNode;
    let main: ComponentNode | null = null;
    try {
      main = await inst.getMainComponentAsync();
    } catch {
      main = null;
    }
    const parent = main?.parent;
    const isVariant = parent && parent.type === "COMPONENT_SET";
    return {
      key: main?.key || null,
      setId: isVariant ? parent.id : null,
      setName: isVariant ? parent.name : null,
      variantProperties: (inst.variantProperties as Record<string, string>) || null,
      description: main?.description || null,
    };
  }

  return null;
}

function getNodeHierarchy(node: SceneNode): { path: string[]; ids: string[] } {
  const path: string[] = [];
  const ids: string[] = [];
  let cur: BaseNode | null = node;
  while (cur && cur.type !== "DOCUMENT") {
    path.unshift(cur.name);
    ids.unshift(cur.id);
    cur = cur.parent;
  }
  return { path, ids };
}

function getPageOfNode(node: BaseNode): PageNode | null {
  let cur: BaseNode | null = node;
  while (cur) {
    if (cur.type === "PAGE") {
      return cur as PageNode;
    }
    cur = cur.parent;
  }
  return null;
}

function getScopePages(
  scope: ScopeKind,
  elements?: ElementV3[]
): { pageIds: string[]; pageNames: string[] } {
  if (scope === "file") {
    return {
      pageIds: figma.root.children.map((p) => p.id),
      pageNames: figma.root.children.map((p) => p.name),
    };
  }
  if (elements && elements.length > 0) {
    const uniquePageNames = Array.from(new Set(elements.map((e) => e.pageName)));
    const pageIds = uniquePageNames.map((name) => {
      const found = figma.root.children.find((p) => p.name === name);
      return found ? found.id : figma.currentPage.id;
    });
    return { pageIds, pageNames: uniquePageNames };
  }
  return {
    pageIds: [figma.currentPage.id],
    pageNames: [figma.currentPage.name],
  };
}

function getUserRef(): UserRef | null {
  if (!figma.currentUser) return null;
  return {
    id: figma.currentUser.id || "anonymous",
    name: figma.currentUser.name || "Unknown User",
    photoUrl: figma.currentUser.photoUrl,
  };
}

async function resolveInitialFileKey(): Promise<void> {
  if (figma.fileKey && figma.fileKey.trim().length > 0) {
    currentFileKey = figma.fileKey.trim();
    currentFileKeySource = "figma.fileKey";
  } else if (sessionPastedFileKey) {
    currentFileKey = sessionPastedFileKey;
    currentFileKeySource = "pasted_url";
  } else {
    currentFileKey = null;
    currentFileKeySource = "unknown";
  }

  if (currentFileKey && figma.clientStorage) {
    try {
      const cached = (await figma.clientStorage.getAsync(
        `dez.status.v2.${currentFileKey}`
      )) as { savedAt?: string; byNodeId?: Record<string, { hash: string; archivedAt: string }> } | null;
      if (cached?.byNodeId) {
        currentArchiveStatusMap = cached.byNodeId;
      }
    } catch {
      // Live lookup can populate the cache on the next scan.
    }
  }
}

async function sendInitState(): Promise<void> {
  try {
    activeSettings = await loadSettings();
  } catch (err) {
    console.warn("[dez] failed to load settings during init, using defaults:", err);
    activeSettings = { ...DEFAULT_SETTINGS };
  }

  try {
    const token = await loadApiToken();
    if (token) {
      activeSettings.apiToken = token;
    }
  } catch (err) {
    console.warn("[dez] failed to load api token during init:", err);
  }

  try {
    await resolveInitialFileKey();
  } catch (err) {
    console.warn("[dez] failed to resolve initial file key:", err);
  }

  // In dynamic-page mode, safe-load the active page first
  try {
    if (figma.currentPage && typeof figma.currentPage.loadAsync === "function") {
      await figma.currentPage.loadAsync();
    }
  } catch {
    // The current page may already be loaded.
  }

  try {
    const pages = (figma.root?.children || []).map((p) => ({
      id: p.id,
      name: p.name,
      loaded: p.id === figma.currentPage?.id,
    }));

    const user = getUserRef();
    const capabilities = {
      fetch: canUseFetch(),
      fileKey: Boolean(figma.fileKey),
    };

    const initMsg: MainMessage = {
      type: "INIT_STATE",
      fileKey: currentFileKey,
      fileKeySource: currentFileKeySource,
      fileName: figma.root ? figma.root.name : "Untitled",
      pages,
      user,
      settings: activeSettings,
      capabilities,
    };

    figma.ui.postMessage(initMsg);

  } catch (err: unknown) {
    const errorMsg = errorMessage(err);
    figma.ui.postMessage({
      type: "ERROR",
      scope: "scan",
      message: `Plugin initialization failed: ${errorMsg}`,
      retryable: true,
    } as MainMessage);
  }
}

async function handleScan(
  scope: ScopeKind,
  granularity: Granularity
): Promise<void> {
  currentScope = scope;
  currentGranularity = granularity;
  discoveredCache.clear();
  binaryAssetCache.clear();
  resetActiveSelectionContext();

  figma.ui.postMessage({
    type: "SCAN_PROGRESS",
    scanned: 0,
    total: null,
  } as MainMessage);

  try {
    const scanResult = await runScan(scope, granularity);
    const summaries: ElementSummary[] = [];

    for (const el of scanResult.elements) {
      const sceneNode = (await figma.getNodeByIdAsync(el.node.id)) as SceneNode | null;
      const stats = sceneNode ? analyzeSubtree(sceneNode) : analyzeSubtree(el.node);

      const isTopLevel = sceneNode
        ? sceneNode.parent?.type === "PAGE"
        : el.discoveredBy === "frame_fallback";

      const classification = classifyElement(el.node, stats, isTopLevel);

      let componentSetName: string | null = null;
      let variantProperties: Record<string, string> | null = null;
      if (sceneNode) {
        if (sceneNode.type === "COMPONENT") {
          if (sceneNode.parent?.type === "COMPONENT_SET") {
            componentSetName = sceneNode.parent.name;
          }
          variantProperties = (sceneNode.variantProperties as Record<string, string>) || null;
        } else if (sceneNode.type === "INSTANCE") {
          try {
            const main = await sceneNode.getMainComponentAsync();
            if (main?.parent?.type === "COMPONENT_SET") {
              componentSetName = main.parent.name;
            }
          } catch {
            // The main component may be unavailable in this file.
          }
          variantProperties = (sceneNode.variantProperties as Record<string, string>) || null;
        }
      }

      const tags = extractCategoryTags({
        elementType: classification.elementType,
        name: el.node.name,
        componentSetName,
        variantProperties,
        pageOrSectionNames: [el.rootName],
        stats,
      });

      const { discoveredBy, scanRootId, decision } = el;
      discoveredCache.set(el.node.id, { discoveredBy, scanRootId, decision });

      const isArchived = Boolean(currentArchiveStatusMap[el.node.id]);

      summaries.push({
        id: el.node.id,
        name: el.node.name,
        elementType: classification.elementType,
        width: Math.round(el.node.width),
        height: Math.round(el.node.height),
        tags,
        discoveredBy: el.discoveredBy,
        sourceName: el.rootName,
        archived: isArchived,
        status: isArchived ? "archived" : "discovered",
        reviewRequired: el.decision.reviewRequired,
      });
    }

    figma.ui.postMessage({
      type: "SCAN_RESULT",
      elements: summaries,
      warnings: scanResult.warnings,
      truncated: scanResult.truncated,
    } as MainMessage);

    if (currentFileKey && canUseFetch() && activeSettings.apiBaseUrl) {
      try {
        const client = createApiClientFromSettings(activeSettings);
        const statusMap = await client.lookupArchiveStatus(
          currentFileKey,
          summaries.map((s) => s.id)
        );
        for (const summary of summaries) delete currentArchiveStatusMap[summary.id];
        Object.assign(currentArchiveStatusMap, statusMap);

        if (figma.clientStorage) {
          try {
            await figma.clientStorage.setAsync(`dez.status.v2.${currentFileKey}`, {
              savedAt: new Date().toISOString(),
              byNodeId: currentArchiveStatusMap,
            });
          } catch {
            // The live result is still available for this scan.
          }
        }

        figma.ui.postMessage({
          type: "ARCHIVE_STATUS",
          byNodeId: statusMap,
          source: "server",
        } as MainMessage);
      } catch (err) {
        console.warn("[dez] live archive lookup failed, trying cache:", err);
        if (figma.clientStorage) {
          try {
            const cached = (await figma.clientStorage.getAsync(
              `dez.status.v2.${currentFileKey}`
            )) as { savedAt?: string; byNodeId?: Record<string, { hash: string; archivedAt: string }> } | null;
            if (cached && cached.byNodeId) {
              currentArchiveStatusMap = { ...currentArchiveStatusMap, ...cached.byNodeId };
              figma.ui.postMessage({
                type: "ARCHIVE_STATUS",
                byNodeId: cached.byNodeId,
                source: "cache",
                cachedAt: cached.savedAt,
              } as MainMessage);
            }
          } catch {
            // Keep the in-memory status when storage is unavailable.
          }
        }
      }
    } else if (Object.keys(currentArchiveStatusMap).length > 0) {
      figma.ui.postMessage({
        type: "ARCHIVE_STATUS",
        byNodeId: currentArchiveStatusMap,
        source: "cache",
      } as MainMessage);
    }
  } catch (err: unknown) {
    const errorMsg = errorMessage(err);
    figma.ui.postMessage({
      type: "ERROR",
      scope: "scan",
      message: errorMsg,
      retryable: true,
    } as MainMessage);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function handleExport(
  ids: string[],
  options: ExportOptions & { runId?: string },
  isRetry: boolean,
): Promise<void> {
  isExportRunning = true;
  cancelRequested = false;

  const { runId } = options;
  const post = (message: MainMessage) => figma.ui.postMessage({ ...message, runId });

  try {
    const previous = isRetry && activeSelectionContext?.requestedIds.length
      ? activeSelectionContext
      : null;
    const plan = previous ?? new ExportPlan(ids, options, activeSettings);
    const targets = previous ? plan.retryIds(ids) : plan.requestedIds;
    if (previous && !targets.length) {
      figma.notify(ids.length ? "Retry IDs do not match active selection" : "No failed elements to retry", { error: true });
      post({ type: "ERROR", scope: "export", retryable: false, message: ids.length
        ? "Retry IDs do not match active selection" : "No failed elements to retry" });
      return;
    }

    if (!previous) selectionStarted = false;
    activeSelectionContext = plan;
    const { includeSvg, includePng2x } = plan.options;
    const localOnly = plan.options.localOnly || options.localOnly === true;
    const concurrency = exportConcurrency(options.concurrency ?? plan.options.concurrency);
    const total = targets.length;
    let client: DezApiClient | null = null;
    let batchId = `btc_${Date.now().toString(36).toUpperCase()}`;

    if (!localOnly && activeSettings.apiBaseUrl && canUseFetch()) {
      try {
        client = createApiClientFromSettings(activeSettings);
        const batch = await client.createBatch({
          fileKey: currentFileKey,
          fileName: figma.root.name,
          scope: { kind: currentScope, ...getScopePages(currentScope) },
          elementCount: total,
        });
        batchId = batch.batchId;
      } catch (error) {
        const unauthorized = error instanceof DezApiError && error.status === 401;
        post({
          type: "ERROR",
          scope: "upload",
          message: unauthorized
            ? "API token unauthorized (401). Check Settings."
            : `Batch creation failed: ${errorMessage(error)}`,
          retryable: !unauthorized,
        });
        return;
      }
    }

    // Keep the last downloadable assets until the new selection is ready to start.
    if (!selectionStarted) binaryAssetCache.clear();
    selectionStarted = true;

    let next = 0;
    let done = 0;
    let renderTimeouts = 0;
    let unauthorized = false;
    const uploaded: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    function progress(id: string, stage: string): void {
      post({ type: "PROGRESS", done, total, currentId: id, stage });
    }

    function status(id: string, state: ElementStatus, stage: string, error?: string): void {
      post({ type: "ELEMENT_STATUS", id, status: state, stage, ...(error === undefined ? {} : { error }) });
    }

    function fail(id: string, error: string, state: "failed" | "partial" = "failed"): void {
      failed.push({ id, error });
      plan.recordIssue(id, error);
      status(id, state, state, error);
    }

    function skip(id: string): void {
      plan.recordIssue(id, null);
      if (binaryAssetCache.has(id, "png1x")) {
        status(id, "partial", "skipped", "Skipped before upload completed");
      } else {
        status(id, "skipped", "skipped");
      }
    }

    async function render(id: string) {
      const node = await figma.getNodeByIdAsync(id).catch((error) => {
        console.warn("[dez] getNodeByIdAsync failed for", id, error);
        return null;
      });
      if (!node || node.removed || !("exportAsync" in node)) {
        throw new Error("Element node not found on canvas");
      }
      const sceneNode = node as SceneNode & ExportableNode;
      const stats = analyzeSubtree(sceneNode);
      const isTopLevel = sceneNode.parent?.type === "PAGE";
      const classification = classifyElement(sceneNode, stats, isTopLevel);
      const cached = discoveredCache.get(id);

      const exportRes = await exportElement(sceneNode, {
        elementType: classification.elementType,
        stats,
        includePng2x,
        includeSvg,
        timeoutMs: DEFAULT_EXPORT_TIMEOUT_MS,
      });

      const svgFailed = includeSvg && exportRes.svg?.status === "failed";
      const svgFailReason = svgFailed
        ? `SVG render failed: ${exportRes.svg?.reason || "unknown error"}`
        : null;

      const existingArchive = currentArchiveStatusMap[sceneNode.id];
      let itemArchiveStatus: ArchiveStatus = "new";
      if (client && existingArchive) {
        itemArchiveStatus = existingArchive.hash === exportRes.contentHash ? "unchanged" : "updated";
      }

      const { path: nodePath, ids: nodePathIds } = getNodeHierarchy(sceneNode);
      const user = getUserRef();
      const bounds = sceneNode.absoluteBoundingBox || {
        x: "x" in sceneNode ? (sceneNode as unknown as { x: number }).x : 0,
        y: "y" in sceneNode ? (sceneNode as unknown as { y: number }).y : 0,
        width: sceneNode.width,
        height: sceneNode.height,
      };

      const nodePage = getPageOfNode(sceneNode);
      const pageName = nodePage ? nodePage.name : figma.currentPage.name;

      const extraWarnings: Warning[] = [...exportRes.warnings];
      if (svgFailReason) {
        extraWarnings.push({ code: "svg_export_failed", message: svgFailReason });
      }

      const elementV3 = buildElementV3({
        id: sceneNode.id,
        name: sceneNode.name,
        nodeType: sceneNode.type,
        width: sceneNode.width,
        height: sceneNode.height,
        boundingBox: bounds,
        pageName,
        fileKey: currentFileKey,
        fileName: figma.root.name,
        creator: user,
        source: {
          discoveredBy: cached?.discoveredBy || "user_selection",
          scanRootId: cached?.scanRootId || sceneNode.id,
          granularity: currentGranularity,
        },
        decision: cached?.decision || {
          boundary: "complete_asset",
          signals: [],
          reviewRequired: false,
        },
        stats,
        classification,
        renders: exportRes.renders,
        assetFiles: exportRes.assetFiles,
        contentHash: exportRes.contentHash,
        component: await extractComponentRef(sceneNode),
        nodePath,
        nodePathIds,
        isTopLevel,
        archiveStatus: svgFailed ? "unknown" : itemArchiveStatus,
        extraWarnings,
      });

      const assetsToStore: StoreAssetInput[] = [
        {
          kind: "png1x",
          bytes: exportRes.png1x.bytes,
          hash: exportRes.png1x.sha256 || exportRes.contentHash,
        },
      ];

      if (includePng2x && exportRes.png2x?.bytes) {
        assetsToStore.push({
          kind: "png2x",
          bytes: exportRes.png2x.bytes,
          hash: exportRes.png2x.sha256 || sha256Hex(exportRes.png2x.bytes),
        });
      }

      if (includeSvg && exportRes.svg?.bytes && exportRes.svg.status === "ok") {
        assetsToStore.push({
          kind: "svg",
          bytes: exportRes.svg.bytes,
          hash: exportRes.svg.sha256 || sha256Hex(exportRes.svg.bytes),
        });
      }
      return { element: elementV3, assets: assetsToStore };
    }

    async function deliver(
      api: DezApiClient,
      id: string,
      element: ElementV3,
      assets: Assets,
    ): Promise<void> {
      status(id, "uploading", "uploading");
      progress(id, "uploading");

      let state: "partial" | "failed" = "partial";
      let message: string;
      let authError = false;
      try {
        const result = await api.uploadElement(batchId, element, assets);
        if (!result.partial) {
          uploaded.push(id);
          element.archiveStatus = result.archiveStatus;
          currentArchiveStatusMap[id] = {
            hash: element.contentHash,
            archivedAt: new Date().toISOString(),
          };
          status(id, "uploaded", "completed");
          return;
        }
        message = result.error || "One or more assets failed to upload";
      } catch (error) {
        state = "failed";
        message = errorMessage(error);
        authError = error instanceof DezApiError && error.status === 401;
      }

      element.archiveStatus = "unknown";
      element.warnings.push({ code: `upload_${state}`, message });
      fail(id, message, state);
      if (authError || /401|unauthorized/i.test(message)) {
        if (!unauthorized) {
          post({
            type: "ERROR",
            scope: "upload",
            message: "API token rejected (401). Aborting remaining elements.",
            retryable: false,
          });
        }
        unauthorized = true;
        cancelRequested = true;
      }
    }

    async function worker(): Promise<void> {
      while (!cancelRequested && next < total) {
        const id = targets[next++];
        status(id, "exporting", "rendering");
        progress(id, "exporting");

        let result: Awaited<ReturnType<typeof render>>;
        try {
          result = await render(id);
        } catch (error) {
          const message = errorMessage(error);
          fail(id, message);
          done++;
          if (/timeout/i.test(message) && ++renderTimeouts === 3) {
            cancelRequested = true;
            figma.notify("Render timeouts exceeded threshold (3). Stopping exports to protect sandbox.", {
              error: true,
            });
          }
          continue;
        }

        const { element, assets } = result;
        const stored = binaryAssetCache.storeElementAssets(id, assets);
        if (!stored.ok) {
          fail(id, stored.error);
          done++;
          cancelRequested = true;
          figma.notify("Export memory budget reached. Stopping exports. Try a smaller selection.", {
            error: true,
          });
          break;
        }

        plan.recordRender(id, element);
        if (client) {
          if (cancelRequested) {
            element.archiveStatus = "unknown";
            skip(id);
            break;
          }
          await deliver(client, id, element, stored.sharedAssets);
        } else {
          element.archiveStatus = "new";
          status(id, "discovered", "completed");
        }

        done++;
        progress(id, "completed");
        if (!cancelRequested) await delay(50);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    for (const id of targets.slice(next)) skip(id);

    if (client && !unauthorized) {
      try {
        await client.completeBatch(batchId, { uploaded, failed });
      } catch (error) {
        console.warn("[dez] completeBatch report warning:", error);
      }
    }

    if (!localOnly && currentFileKey && figma.clientStorage) {
      try {
        await figma.clientStorage.setAsync(`dez.status.v2.${currentFileKey}`, {
          savedAt: new Date().toISOString(),
          byNodeId: currentArchiveStatusMap,
        });
      } catch {
        // The archive status cache can be refreshed on the next scan.
      }
    }

    const elements = plan.renderedElements();
    const exportReport = plan.report();
    const envelope = buildEnvelope({
      batchId,
      fileKey: currentFileKey,
      fileKeySource: currentFileKeySource,
      fileName: figma.root.name,
      pluginVersion: PLUGIN_VERSION,
      exportedBy: getUserRef(),
      scope: { kind: currentScope, ...getScopePages(currentScope, elements) },
      granularity: currentGranularity,
      elements,
      exportReport,
      warnings: exportReport.failed.map(({ id, error }) => ({
        code: "export_issue",
        message: `${id}: ${error}`,
      })),
    });

    const batchDone = {
      type: "BATCH_DONE",
      batchId,
      uploaded: uploaded.length,
      failed: exportReport.failed.length,
      skipped: exportReport.skippedIds.length,
      localOnly: !client,
      exportedCount: elements.length,
      exportReport,
    } satisfies MainMessage & { exportReport: typeof exportReport };
    post(batchDone);

    const payload = {
      batchId,
      envelope,
      legacyV1: toLegacyV1Envelope(envelope),
      snakeCase: toSnakeCase(envelope),
      exportReport,
    };
    post({ type: "ENVELOPE_READY", payload });
  } finally {
    isExportRunning = false;
  }
}

if (typeof figma !== "undefined" && figma.ui) {
  figma.ui.onmessage = async (msg: unknown) => {
    if (!msg || typeof msg !== "object" || !("type" in msg)) {
      return;
    }

    const raw = msg as Record<string, unknown>;
    const type = String(raw.type);

    switch (type) {
      case "INIT": {
        await sendInitState();
        break;
      }

      case "RESOLVE_FILE_KEY": {
        if (isExportRunning) {
          figma.notify("Cannot change file key while export is in progress", { timeout: 2000 });
          break;
        }
        const url = typeof raw.url === "string" ? raw.url : "";
        const parsed = parseFileKey(url);
        if (parsed) {
          sessionPastedFileKey = parsed;
          currentFileKey = parsed;
          currentFileKeySource = "pasted_url";
          figma.notify(`File key resolved for this session: ${parsed}. Repaste if plugin is reopened.`);
          await sendInitState();
        } else {
          figma.notify("Invalid Figma file URL. Expected https://www.figma.com/design/<key>/...", {
            error: true,
          });
        }
        break;
      }

      case "SAVE_SETTINGS": {
        if (isExportRunning) {
          figma.notify("Cannot change settings while export is in progress", { timeout: 2000 });
          break;
        }
        const newSettings = (raw.settings || {}) as Partial<Settings>;
        activeSettings = await saveSettings({ ...activeSettings, ...newSettings });
        if (typeof newSettings.apiToken === "string") {
          await saveApiToken(newSettings.apiToken);
          activeSettings.apiToken = newSettings.apiToken;
        }
        figma.ui.postMessage({
          type: "SETTINGS_SAVED",
          settings: activeSettings,
        } as MainMessage);
        figma.notify("Settings saved");
        break;
      }

      case "SCAN": {
        if (isExportRunning) {
          figma.notify("Cannot scan while export is in progress", { timeout: 2000 });
          break;
        }
        const scope = (typeof raw.scope === "string" ? raw.scope : currentScope) as ScopeKind;
        const granularity = (typeof raw.granularity === "string"
          ? raw.granularity
          : currentGranularity) as Granularity;
        await handleScan(scope, granularity);
        break;
      }

      case "EXPORT":
      case "RETRY": {
        const isRetry = type === "RETRY";
        if (isExportRunning) {
          figma.notify(isRetry ? "Cannot retry while export is in progress" : "Export is already running", {
            timeout: 2000,
          });
          break;
        }
        const ids = Array.isArray(raw.ids) ? (raw.ids as string[]) : [];
        if (!isRetry && !ids.length) {
          figma.notify("No elements selected for export");
          break;
        }
        await handleExport(ids, {
          includeSvg: typeof raw.includeSvg === "boolean" ? raw.includeSvg : undefined,
          includePng2x: typeof raw.includePng2x === "boolean" ? raw.includePng2x : undefined,
          concurrency: typeof raw.concurrency === "number" ? raw.concurrency : undefined,
          localOnly: Boolean(raw.localOnly),
          runId: typeof raw.runId === "string" ? raw.runId : undefined,
        }, isRetry);
        break;
      }

      case "CANCEL": {
        cancelRequested = true;
        figma.notify("Cancelling... stopping after current element");
        break;
      }

      case "GET_ASSET": {
        const id = String(raw.id || "");
        const kind = (raw.kind || "png1x") as AssetKind;
        const bytes = binaryAssetCache.get(id, kind) ?? null;
        figma.ui.postMessage({
          type: "ASSET",
          id,
          kind,
          bytes,
          ...(bytes ? {} : { error: `Asset bytes not in cache for node ${id} (${kind}). Re-export the element.` }),
        } satisfies MainMessage);
        break;
      }

      case "CLOSE": {
        figma.closePlugin();
        break;
      }
    }
  };
}

if (typeof figma !== "undefined") {
  sendInitState();
}
