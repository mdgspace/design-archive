import { fileURLToPath } from "node:url";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { CdpHarness, defaultPngBytes } from "./cdp-harness";

let harness: CdpHarness;

beforeEach(async () => {
  harness = await CdpHarness.create();
});

afterEach(async () => {
  if (harness) {
    await harness.close();
  }
});

// Helper to bootstrap UI state
async function bootUi(harness: CdpHarness) {
  let initSeen = false;
  for (let i = 0; i < 20; i++) {
    const msgs = await harness.getCapturedMessages();
    if (msgs.some((m) => m.type === "INIT")) {
      initSeen = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(initSeen, "UI should emit INIT message on boot");

  await harness.sendToUi({
    type: "INIT_STATE",
    pluginVersion: "1.0.0",
    fileKey: "test-file-key",
    fileKeySource: "figma.fileKey",
    fileName: "Design System",
    pages: [{ id: "0:1", name: "Page 1", loaded: true }],
    user: { id: "user-1", name: "Designer", photoUrl: null },
    settings: {
      apiBaseUrl: "",
      apiToken: "",
      includeSvg: true,
      includePng2x: true,
      granularity: "balanced",
      concurrency: 1,
      reexportArchived: false,
      thumbnails: true,
    },
    capabilities: { fetch: true, fileKey: true },
  });

  await harness.clearCapturedMessages();
}

test("Export ZIP renders the current selection after it changes", async () => {
  await bootUi(harness);

  const ids = ["node-1", "node-2", "node-3"];
  await harness.sendToUi({ type: "SCAN_RESULT", elements: ids.map(scannedElement), warnings: [], truncated: false });
  await harness.clickInUi("#bundleBtn");
  const first = (await harness.getCapturedMessages()).find((message) => message.type === "EXPORT");
  assert.deepEqual(first?.ids, ids);
  assert.equal(first?.localOnly, true);

  await finishLocalExport(envelope("original", ids.map(renderedElement)));
  await waitForZip();
  assert.equal((await harness.getDownloadedFiles()).length, 1);
  await harness.clickInUi("input[data-element-id='node-1']");
  await harness.clickInUi("input[data-element-id='node-2']");
  assert.deepEqual(await harness.evalInUi("Array.from(appState.selectedIds)"), ["node-3"]);

  await harness.clearCapturedMessages();
  await harness.clearDownloadedFiles();
  await harness.clickInUi("#downloadSnapshotBtn");
  await assertZip(ids);
  assert.ok(!(await harness.getCapturedMessages()).some((message) => message.type === "EXPORT"));

  await harness.clearCapturedMessages();
  await harness.clickInUi("#bundleBtn");
  const fresh = (await harness.getCapturedMessages()).find((message) => message.type === "EXPORT");
  assert.deepEqual(fresh?.ids, ["node-3"]);
  assert.equal(fresh?.localOnly, true);
});

test("Authoritative archive lookup clears absent entries and preserves selection", async () => {
  await bootUi(harness);

  // Send initial SCAN_RESULT where node-1 is cached as archived, node-2 & node-3 are not
  await harness.sendToUi({
    type: "SCAN_RESULT",
    elements: [
      { id: "node-1", name: "Old Icon", elementType: "icon", width: 24, height: 24, tags: [], discoveredBy: "scan", archived: true, status: "archived" },
      { id: "node-2", name: "New Icon", elementType: "icon", width: 24, height: 24, tags: [], discoveredBy: "scan", archived: false, status: "discovered" },
      { id: "node-3", name: "User Picked", elementType: "icon", width: 24, height: 24, tags: [], discoveredBy: "scan", archived: false, status: "discovered" },
    ],
    warnings: [],
    truncated: false,
  });

  // Default selection initialization: unarchived items selected (node-2, node-3), archived item (node-1) not selected
  const initialSel = await harness.evalInUi<string[]>("Array.from(appState.selectedIds)");
  assert.deepEqual(initialSel.sort(), ["node-2", "node-3"]);

  // User explicitly interacts via public browser action: toggles showArchived and checks node-1
  await harness.clickInUi("#showArchivedToggle");
  await harness.clickInUi("input[data-element-id='node-1']");

  const userModified = await harness.evalInUi<boolean>("Boolean(appState.userModifiedSelection)");
  assert.equal(userModified, true, "appState.userModifiedSelection should be true after explicit user click");

  // Now the asynchronous authoritative server lookup arrives:
  // Server lookup says:
  // - node-3 is in byNodeId (archived on server)
  // - node-1 is ABSENT from byNodeId (it is NOT archived on server!)
  await harness.sendToUi({
    type: "ARCHIVE_STATUS",
    source: "server",
    byNodeId: {
      "node-3": { hash: "hash3", archivedAt: "2026-10-30T00:00:00Z" }
    }
  });

  // 1. Absent entry clearing: node-1 was previously archived: true, but is absent from authoritative server lookup
  const node1Archived = await harness.evalInUi<boolean>("appState.elements.find(e => e.id === 'node-1').archived");
  assert.equal(node1Archived, false, "Authoritative server lookup must clear archived status for absent entries (node-1)");

  // 2. Selection preservation: node-3 was reported archived by server, but user explicitly modified selection earlier!
  // It MUST NOT silently deselect node-3 or node-1
  const finalSel = await harness.evalInUi<string[]>("Array.from(appState.selectedIds)");
  assert.ok(finalSel.includes("node-1"), "User's explicit selection of node-1 must be preserved");
  assert.ok(finalSel.includes("node-3"), "User's already chosen node-3 must not be silently removed by auto status lookup");
});

const pngHash = createHash("sha256").update(Uint8Array.from(defaultPngBytes)).digest("hex");

function scannedElement(id: string) {
  return {
    id, name: id, elementType: "component", width: 100, height: 100,
    tags: [], discoveredBy: "scan", archived: false, status: "discovered",
  };
}

function renderedElement(id: string) {
  return {
    id, name: id, elementType: "component", contentHash: `sha256:${pngHash}`,
    renders: { png1x: { width: 1, height: 1, scale: 1 } },
    assetFiles: {
      png1x: { filename: `${id}.png`, mime: "image/png", bytes: defaultPngBytes.length, sha256: pngHash },
      svg: { filename: `${id}.svg`, status: "skipped", reason: "complex_effects" },
    },
  };
}

function envelope(batchId: string, elements: ReturnType<typeof renderedElement>[], requestedIds = elements.map(({ id }) => id)) {
  return {
    schemaVersion: 3, batchId, elementCount: elements.length, elements,
    exportedAt: "2026-10-30T00:00:00.000Z", fileName: "Design System",
    fileKey: "test-file-key", pluginVersion: "1.0.0",
    scope: { kind: "page", pageIds: [], pageNames: [] }, warnings: [],
    exportReport: { requestedIds, failed: [], skippedIds: [], complete: true },
  };
}

async function finishLocalExport(snapshot: ReturnType<typeof envelope>) {
  await harness.sendToUi({
    type: "BATCH_DONE", batchId: snapshot.batchId, uploaded: 0, failed: 0, skipped: 0,
    localOnly: true, exportedCount: snapshot.elementCount,
  });
  await harness.sendToUi({ type: "ENVELOPE_READY", payload: { batchId: snapshot.batchId, envelope: snapshot } });
}

async function waitForZip() {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!await harness.evalInUi<boolean>("isPackagingZip")) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("ZIP packaging did not finish");
}

async function assertZip(sourceIds: string[]) {
  await waitForZip();
  const downloads = await harness.getDownloadedFiles();
  assert.equal(downloads.length, 1);
  const directory = fs.mkdtempSync(path.join(tmpdir(), "dez-browser-"));
  try {
    const zipPath = path.join(directory, "bundle.zip");
    fs.writeFileSync(zipPath, downloads[0].bytes);
    const script = fileURLToPath(new URL("../scripts/verify-bundle.py", import.meta.url));
    const verified = JSON.parse(execFileSync("python3", [script, zipPath], { encoding: "utf8" }));
    assert.deepEqual(verified.integrityErrors, []);
    assert.equal(verified.elements, sourceIds.length);
    assert.equal(verified.assets, 1, "Identical PNG bytes share one physical asset");

    const sources = JSON.parse(execFileSync("python3", [
      "-c",
      `import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as bundle:
    metadata = json.loads(bundle.read("metadata.json"))
    manifest = json.loads(bundle.read("manifest.json"))
    print(json.dumps({
        "records": [element["id"] for element in metadata["elements"]],
        "assetSources": [source["elementId"] for source in manifest["assets"][0]["sources"]],
    }))`,
      zipPath,
    ], { encoding: "utf8" }));
    assert.deepEqual(sources, { records: sourceIds, assetSources: sourceIds });
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
}

test("Local ZIP retry repairs failed and skipped sources while preserving the selection", async () => {
  await bootUi(harness);
  const ids = ["I12:34;56:78", "node-B", "node-C"];
  const [a, b, c] = ids;
  await harness.sendToUi({ type: "SCAN_RESULT", elements: ids.map(scannedElement), warnings: [], truncated: false });
  await harness.clickInUi("#bundleBtn");
  const start = (await harness.getCapturedMessages()).find((message) => message.type === "EXPORT");
  assert.deepEqual(start?.ids, ids);
  assert.equal(start?.localOnly, true);

  const error = "Render timed out";
  await harness.sendToUi({ type: "ELEMENT_STATUS", id: a, status: "discovered" });
  await harness.sendToUi({ type: "ELEMENT_STATUS", id: b, status: "failed", error });
  await harness.sendToUi({ type: "ELEMENT_STATUS", id: c, status: "skipped" });

  const partial = envelope("partial", [renderedElement(a)], ids);
  await harness.sendToUi({
    type: "BATCH_DONE", batchId: partial.batchId, uploaded: 0, failed: 1, skipped: 1, localOnly: true, exportedCount: 1,
  });
  await harness.sendToUi({
    type: "ENVELOPE_READY",
    payload: {
      batchId: partial.batchId,
      envelope: {
        ...partial,
        exportReport: { requestedIds: ids, failed: [{ id: b, error }], skippedIds: [c], complete: false },
      },
    },
  });
  await waitForZip();
  assert.deepEqual(await harness.getDownloadedFiles(), []);
  assert.match(await harness.evalInUi("document.getElementById('errorMessage').textContent"), /1 of 3 elements rendered.*1 failed/);
  assert.match(await harness.evalInUi("document.getElementById('downloadSnapshotBtn').textContent"), /Partial Snapshot.*1 of 3/);
  assert.equal(await harness.evalInUi("document.getElementById('retryFailedLink').textContent"), "Retry failed/skipped");

  await harness.clickInUi("#downloadSnapshotBtn");
  await assertZip([a]);
  assert.match(await harness.evalInUi("document.getElementById('progressStage').textContent"), /Partial bundle downloaded.*1 failed\/missing/);

  await harness.clearDownloadedFiles();
  await harness.clearCapturedMessages();
  await harness.clickInUi("#retryFailedLink");
  const retry = (await harness.getCapturedMessages()).find((message) => message.type === "RETRY");
  assert.deepEqual(retry?.ids, [b, c]);
  assert.equal(retry?.localOnly, true);
  assert.equal(retry?.autoZip, true);
  assert.deepEqual(await harness.evalInUi("Array.from(appState.selectedIds)"), ids);

  await finishLocalExport(envelope("repaired", ids.map(renderedElement)));
  await assertZip(ids);
  assert.match(await harness.evalInUi("document.getElementById('progressStage').textContent"), /Bundle downloaded!.*3 element/);
  const requestedAssets = (await harness.getCapturedMessages()).filter((message) => message.type === "GET_ASSET");
  assert.deepEqual(requestedAssets.map(({ id, kind }) => [id, kind]), ids.map((id) => [id, "png1x"]));
});

for (const { name, kind, response } of [
  { name: "missing PNG 1x", kind: "png1x", response: { error: "Asset was evicted" } },
  { name: "missing declared PNG 2x", kind: "png2x", response: { error: "Asset was evicted" } },
  { name: "equal-length bytes with the wrong hash", kind: "png1x", response: { bytes: defaultPngBytes.map((byte, i) => i === 30 ? byte ^ 1 : byte) } },
  { name: "wrong byte length", kind: "png1x", response: { bytes: defaultPngBytes.slice(0, -1) } },
]) {
  test(`Snapshot download rejects ${name} and retains the selection`, async () => {
    await bootUi(harness);
    const id = "node-invalid";
    await harness.sendToUi({ type: "SCAN_RESULT", elements: [scannedElement(id)], warnings: [], truncated: false });
    const element = renderedElement(id);
    const assetFiles = kind === "png2x"
      ? { ...element.assetFiles, png2x: { ...element.assetFiles.png1x, filename: `${id}@2x.png` } }
      : element.assetFiles;
    const snapshot = envelope("invalid-asset", [{ ...element, assetFiles }]);
    await harness.setCustomAssetResponse(id, kind, response);
    await harness.sendToUi({ type: "ENVELOPE_READY", payload: { batchId: snapshot.batchId, envelope: snapshot } });
    await harness.clickInUi("#downloadSnapshotBtn");
    await waitForZip();

    assert.deepEqual(await harness.getDownloadedFiles(), []);
    assert.equal(await harness.evalInUi("document.getElementById('errorBanner').getBoundingClientRect().height > 0"), true);
    const error = await harness.evalInUi<string>("document.getElementById('errorMessage').textContent");
    assert.match(error, /missing or corrupted.*download aborted/i);
    assert.match(error, /re-exporting|smaller selection/);
    assert.deepEqual(await harness.evalInUi("Array.from(appState.selectedIds)"), [id]);
    assert.deepEqual(await harness.evalInUi("appState.envelopeData.envelope"), snapshot);
  });
}

async function setArchiveUrl(url: string) {
  await harness.clickInUi("#openSettingsBtn");
  await harness.evalInUi(`document.getElementById("settingApiBaseUrl").value = ${JSON.stringify(url)}`);
  await harness.clickInUi(".settings-footer button.btn-primary");
}

async function assertControlsFit(width: number, selectors: string[]) {
  const { documentWidth, bodyWidth, controls } = await harness.evalInUi<{
    documentWidth: number;
    bodyWidth: number;
    controls: { selector: string; left: number; right: number; width: number; height: number }[];
  }>(`(() => ({
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    controls: ${JSON.stringify(selectors)}.flatMap(selector => {
      const nodes = [...document.querySelectorAll(selector)];
      if (!nodes.length) throw new Error("Missing control " + selector);
      return nodes.map(node => {
        const { left, right, width, height } = node.getBoundingClientRect();
        return { selector, left, right, width, height };
      });
    }),
  }))()`);
  assert.ok(documentWidth <= width && bodyWidth <= width, `Horizontal overflow at ${width}px`);
  for (const control of controls) {
    assert.ok(control.width > 0 && control.height > 0 && control.left >= 0 && control.right <= width,
      `${control.selector} must be visible within ${width}px: ${JSON.stringify(control)}`);
  }
}

async function archiveButtonState() {
  return harness.evalInUi(`(() => {
    const button = document.getElementById("archiveBtn");
    return { disabled: button.disabled, ariaHidden: button.getAttribute("aria-hidden"), width: button.getBoundingClientRect().width };
  })()`);
}

test("Export controls fit at 320px and 480px, including Cancel during export", async () => {
  await bootUi(harness);
  await harness.sendToUi({
    type: "SCAN_RESULT",
    elements: [
      scannedElement("Generated image with a long source name"),
      { ...scannedElement("Group needing review"), reviewRequired: true },
    ],
    warnings: [], truncated: false,
  });
  const controls = [
    "#openSettingsBtn", ".segment-btn", "#searchInput", "#granularitySelect", ".btn-scan",
    "#selectAllCheckbox", "#showArchivedToggle", ".badge-review", "#bundleBtn", "#downloadMenuBtn",
  ];
  assert.match(await harness.evalInUi("document.querySelector('.badge-review').title"), /\S+/);

  for (const width of [320, 480]) {
    await harness.setViewport(width, 600);
    const geometry = await harness.getUiGeometry();
    assert.deepEqual(geometry.iframeInnerSize, { width, height: 600 });
    assert.equal(geometry.iframeBoundingRect.width, width);
    assert.equal(geometry.iframeBoundingRect.height, 600);

    await assertControlsFit(width, controls);
    assert.deepEqual(await archiveButtonState(), { disabled: true, ariaHidden: "true", width: 0 });
    await harness.clearCapturedMessages();
    await harness.evalInUi("startExport(false)");
    assert.deepEqual(await harness.getCapturedMessages(), []);

    await setArchiveUrl("http://localhost:8787");
    await assertControlsFit(width, [...controls, "#archiveBtn"]);
    const archive = await archiveButtonState();
    assert.equal(archive.ariaHidden, "false");
    assert.equal(archive.disabled, false);

    await harness.clearCapturedMessages();
    await harness.clickInUi("#bundleBtn");
    assert.ok((await harness.getCapturedMessages()).some((message) => message.type === "EXPORT"));
    await assertControlsFit(width, ["#cancelBtn"]);
    await harness.clickInUi("#cancelBtn");
    assert.ok((await harness.getCapturedMessages()).some((message) => message.type === "CANCEL"));
    await harness.sendToUi({ type: "BATCH_DONE", batchId: "cancelled", uploaded: 0, failed: 0, skipped: 2, localOnly: true, exportedCount: 0 });

    await setArchiveUrl("");
    assert.deepEqual(await archiveButtonState(), { disabled: true, ariaHidden: "true", width: 0 });
  }
});

test("Scope keyboard navigation and filters expose their actual selected state", async () => {
  await bootUi(harness);
  await harness.clearCapturedMessages();
  await harness.evalInUi(`
    const pageTab = document.querySelector('[data-scope="page"]');
    pageTab.focus();
    pageTab.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true}));
  `);
  const state = await harness.evalInUi<any>(`({
    selected: Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]')).map(b => b.dataset.scope),
    tabbable: Array.from(document.querySelectorAll('[role="tab"]')).filter(b => b.tabIndex === 0).map(b => b.dataset.scope),
    focused: document.activeElement.dataset.scope
  })`);
  assert.deepEqual(state, {selected: ["selection"], tabbable: ["selection"], focused: "selection"});
  assert.ok((await harness.getCapturedMessages()).some(m => m.type === "SCAN" && m.scope === "selection"));
  await harness.clickInUi('[data-type="icon"]');
  assert.deepEqual(await harness.evalInUi("Array.from(document.querySelectorAll('.chip[aria-pressed=true]')).map(c => c.dataset.type)"), ["icon"]);
});

test("Retry after a failed new batch uses the active selection instead of the previous snapshot", async () => {
  await bootUi(harness);
  await harness.evalInUi(`
    appState.envelopeData = {envelope: {elements: [], exportReport: {requestedIds:['old'], failed:[{id:'old',error:'failed'}], skippedIds:[], complete:false}}};
    appState.elements = [{id:'new',name:'New element'}];
    appState.selectedIds = new Set(['new']);
    updateCounts();
  `);
  await harness.clickInUi('#bundleBtn');
  await harness.sendToUi({type:'ERROR', scope:'upload', message:'Batch creation failed', retryable:true});
  await harness.clearCapturedMessages();
  await harness.evalInUi('retryFailed()');
  const messages = await harness.getCapturedMessages();
  assert.deepEqual(messages.find(m => m.type === 'RETRY')?.ids, ['new']);
  await harness.sendToUi({type:'ERROR',scope:'export',message:'Retry rejected',retryable:false});
  assert.equal(await harness.evalInUi('appState.isExporting'), false);
});

test("Background scan errors preserve an export and terminal errors disable retry", async () => {
  await bootUi(harness);
  await harness.sendToUi({ type: "SCAN_RESULT", elements: [scannedElement("active")], warnings: [], truncated: false });
  await harness.clickInUi("#bundleBtn");
  await harness.sendToUi({ type: "ERROR", scope: "scan", message: "Lookup failed", retryable: false });
  assert.equal(await harness.evalInUi("appState.isExporting"), true);
  await harness.sendToUi({ type: "ERROR", scope: "export", message: "Retry rejected", retryable: false });
  assert.equal(await harness.evalInUi("appState.isExporting"), false);
  assert.equal(await harness.evalInUi("document.getElementById('retryFailedLink').getBoundingClientRect().width"), 0);
});

test("Batch completion ignores deselected failures and reports failures without status messages", async () => {
  await bootUi(harness);
  await harness.evalInUi(`
    appState.elements = [{id:'old'}, {id:'active'}];
    appState.statusMap = {old:'failed', active:'rendered'};
    appState.lastExportRequestedIds = ['active'];
    appState.lastBatchSummary = {failed:7, skipped:2};
  `);
  assert.deepEqual(await harness.evalInUi("snapshotCounts({elements:[{}], exportReport:{requestedIds:['active'], failed:[], skippedIds:[]}})"),
    {rendered:1, requested:1, failed:0, skipped:0});
  await harness.sendToUi({type:"BATCH_DONE", uploaded:1, failed:0, skipped:0, localOnly:true, exportedCount:1});
  assert.equal(await harness.evalInUi("document.getElementById('errorBanner').style.display"), "none");
  await harness.sendToUi({type:"BATCH_DONE", uploaded:0, failed:1, skipped:0, localOnly:true, exportedCount:0});
  assert.match(await harness.evalInUi("document.getElementById('errorMessage').textContent"), /1 element.*failed/);
});
