/// <reference types="@figma/plugin-typings" />

// Figma adapter for the discovery engine.
// Collects scan roots per scope, adds the real-node-only bits (skipInvisibleInstanceChildren,
// page loading) and delegates all boundary decisions to the pure `discovery.ts`.

import {
  resolveSelection,
  scanNodes,
  createScanState,
  DEFAULT_BUDGET,
  type ScanBudget,
  type ScanResult,
  type ScanState,
  type DiscoveredElement,
} from "./discovery";
import { ARCHIVE_NAME } from "./discovery";
import type { Granularity, NodeLike, ScopeKind } from "./types";

const adaptedNodes = new WeakSet<object>();

/**
 * Asynchronously adapts a real Figma SceneNode (or tree of nodes) into a
 * NodeLike structure suitable for discovery and boundary decisions.
 *
 * Preserves all underlying Figma node properties, getters, methods, and references
 * while resolving `mainComponentId` for INSTANCE nodes via Figma's dynamic-page
 * async API (`getMainComponentAsync()`). Avoids native object property writes.
 */
export async function adaptNode(
  node: NodeLike | SceneNode | PageNode | SectionNode,
  cache = new WeakMap<object, NodeLike>(),
  budget?: ScanBudget,
  state?: ScanState,
): Promise<NodeLike> {
  if (!node || typeof node !== "object") {
    return node as unknown as NodeLike;
  }

  if (adaptedNodes.has(node as object)) {
    return node as NodeLike;
  }

  if (cache.has(node as object)) {
    return cache.get(node as object)!;
  }

  if (state && budget) {
    if (state.truncated || state.nodesVisited >= budget.maxNodes) {
      if (!state.truncated) {
        state.truncated = true;
        state.warnings.push({
          code: "scan_truncated",
          message: `Node budget (${budget.maxNodes}) exhausted during adaptation. Results may be partial.`,
        });
      }
    }
  }

  let resolvedMainComponentId: string | null | undefined = undefined;
  let resolvedMainComponent: unknown = undefined;
  let adaptedChildren: NodeLike[] | undefined = undefined;

  const rawNode = node as any;
  const proxy = new Proxy(rawNode, {
    get(target, prop) {
      if (prop === "mainComponentId") {
        return resolvedMainComponentId;
      }
      if (prop === "children") {
        return adaptedChildren;
      }
      if (prop === "mainComponent" && resolvedMainComponent !== undefined) {
        return resolvedMainComponent;
      }
      const val = target[prop];
      if (typeof val === "function") {
        return val.bind(target);
      }
      return val;
    },
  });

  adaptedNodes.add(proxy);
  cache.set(node as object, proxy as NodeLike);

  // Resolve mainComponentId and mainComponent based on node type
  if (rawNode.type === "INSTANCE") {
    if (typeof rawNode.mainComponentId === "string") {
      resolvedMainComponentId = rawNode.mainComponentId;
    } else if (typeof rawNode.getMainComponentAsync === "function") {
      try {
        const main = await rawNode.getMainComponentAsync();
        resolvedMainComponent = main;
        resolvedMainComponentId = main?.id ?? null;
      } catch (err) {
        console.warn("[dez] getMainComponentAsync failed", err);
        resolvedMainComponent = null;
        resolvedMainComponentId = null;
      }
    } else {
      // Non-dynamic-page fallback (e.g. test environments without getMainComponentAsync)
      try {
        if (rawNode.mainComponent && typeof rawNode.mainComponent === "object") {
          resolvedMainComponent = rawNode.mainComponent;
          resolvedMainComponentId = rawNode.mainComponent.id ?? null;
        } else {
          resolvedMainComponent = null;
          resolvedMainComponentId = null;
        }
      } catch {
        resolvedMainComponent = null;
        resolvedMainComponentId = null;
      }
    }
  } else if (rawNode.type === "COMPONENT") {
    resolvedMainComponentId = rawNode.mainComponentId ?? rawNode.id ?? null;
    resolvedMainComponent = rawNode;
  } else {
    resolvedMainComponentId = rawNode.mainComponentId;
  }

  // Under dynamic-page and discovery rules, INSTANCE nodes are atomic:
  // never descend into instances.
  if (rawNode.type !== "INSTANCE" && Array.isArray(rawNode.children)) {
    // If budget limit already reached, stop prewalking children
    if (!state || !budget || (!state.truncated && state.nodesVisited < budget.maxNodes)) {
      adaptedChildren = await Promise.all(
        rawNode.children.map((child: any) => adaptNode(child, cache, budget, state)),
      );
    } else {
      adaptedChildren = [];
    }
  }

  return proxy as NodeLike;
}

/** Adapt a list of Figma nodes concurrently. */
export async function adaptNodes(
  nodes: readonly (NodeLike | SceneNode)[],
  cache = new WeakMap<object, NodeLike>(),
): Promise<NodeLike[]> {
  return Promise.all(nodes.map((n) => adaptNode(n, cache)));
}

async function ensurePageLoaded(page: PageNode): Promise<void> {
  // With `documentAccess: "dynamic-page"` any page content access requires a
  // load first; loading the already-active page is a cheap no-op.
  if (page && typeof (page as any).loadAsync === "function") {
    try {
      await page.loadAsync();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to load page "${page.name ?? page.id}": ${msg}`);
    }
  }
}

function scanOptions(granularity: Granularity, scope: ScopeKind, budget: ScanBudget) {
  return {
    granularity,
    budget,
    // Rescue unique artwork inside composites unless the user hand-picked
    // roots (their intent is already explicit).
    deepScanComposites: scope !== "selection",
  };
}

async function withScanPerformance<T>(fn: () => Promise<T> | T): Promise<T> {
  if (typeof figma === "undefined") {
    return fn();
  }
  const previous = figma.skipInvisibleInstanceChildren;
  figma.skipInvisibleInstanceChildren = true;
  try {
    return await fn();
  } finally {
    figma.skipInvisibleInstanceChildren = previous;
  }
}

/** Scan the requested scope and return discovered elements. */
export async function runScan(
  scope: ScopeKind,
  granularity: Granularity,
  customBudget?: ScanBudget,
): Promise<ScanResult> {
  return withScanPerformance(async () => {
    const budget = customBudget ?? DEFAULT_BUDGET;
    const opts = scanOptions(granularity, scope, budget);
    const sharedState = createScanState();
    const cache = new WeakMap<object, NodeLike>();

    if (scope === "selection") {
      const selection = figma.currentPage.selection;
      if (selection.length === 0) {
        return {
          elements: [],
          warnings: [{ code: "empty_selection", message: "Select elements on the canvas to scan a selection." }],
          nodesVisited: 0,
          truncated: false,
          instanceUsages: {},
          structureSamples: [],
        };
      }
      const adaptedSelection = await adaptNodes(selection, cache);
      return resolveSelection(adaptedSelection, granularity);
    }

    if (scope === "page") {
      await ensurePageLoaded(figma.currentPage);
      const adaptedPage = await adaptNode(figma.currentPage, cache, budget, sharedState);
      return scanNodes(adaptedPage, "PAGE", adaptedPage.children ?? [], {
        ...opts,
        state: sharedState,
      });
    }

    if (scope === "file") {
      const totalElements: DiscoveredElement[] = [];
      const totalStructureSamples: string[] = [];

      for (const figmaPage of figma.root.children) {
        if (sharedState.truncated || sharedState.elementsCount >= budget.maxElements) {
          break;
        }
        await ensurePageLoaded(figmaPage);
        const adaptedPage = await adaptNode(figmaPage, cache, budget, sharedState);
        const per = scanNodes(adaptedPage, "PAGE", adaptedPage.children ?? [], {
          ...opts,
          state: sharedState,
        });
        totalElements.push(...per.elements);
        totalStructureSamples.push(...per.structureSamples);
      }

      return {
        elements: totalElements,
        warnings: sharedState.warnings,
        nodesVisited: sharedState.nodesVisited,
        truncated: sharedState.truncated,
        instanceUsages: Object.fromEntries(sharedState.instanceUsages),
        structureSamples: totalStructureSamples,
      };
    }

    // scope === "sections": archive-named sections (current page) and pages.
    await ensurePageLoaded(figma.currentPage);
    const resultElements: DiscoveredElement[] = [];
    const resultStructureSamples: string[] = [];

    const pageChildren = (figma.currentPage as any).children ?? [];
    const namedSectionNodes = pageChildren.filter(
      (c: any) => c.visible && c.type === "SECTION" && ARCHIVE_NAME.test(c.name),
    );

    for (const section of namedSectionNodes) {
      if (sharedState.truncated || sharedState.elementsCount >= budget.maxElements) break;
      const adaptedSection = await adaptNode(section, cache, budget, sharedState);
      const per = scanNodes(adaptedSection, "SECTION", adaptedSection.children ?? [], {
        ...opts,
        state: sharedState,
        discoveredBy: "section",
      });
      resultElements.push(...per.elements);
      resultStructureSamples.push(...per.structureSamples);
    }

    const namedPages = figma.root.children.filter(
      (p) => ARCHIVE_NAME.test(p.name) && p.id !== figma.currentPage.id,
    );
    for (const figmaPage of namedPages) {
      if (sharedState.truncated || sharedState.elementsCount >= budget.maxElements) break;
      await ensurePageLoaded(figmaPage);
      const adaptedPage = await adaptNode(figmaPage, cache, budget, sharedState);
      const per = scanNodes(adaptedPage, "PAGE", adaptedPage.children ?? [], {
        ...opts,
        state: sharedState,
        discoveredBy: "section",
      });
      resultElements.push(...per.elements);
      resultStructureSamples.push(...per.structureSamples);
    }

    if (resultElements.length === 0 && !sharedState.truncated) {
      sharedState.warnings.push({
        code: "no_archive_sections",
        message:
          'No sections/pages named "archive", "elements", "assets"… found. Use "This page" scope instead.',
      });
    }

    return {
      elements: resultElements,
      warnings: sharedState.warnings,
      nodesVisited: sharedState.nodesVisited,
      truncated: sharedState.truncated,
      instanceUsages: Object.fromEntries(sharedState.instanceUsages),
      structureSamples: resultStructureSamples,
    };
  });
}
