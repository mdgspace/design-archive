import assert from "node:assert/strict";
import { test } from "node:test";
import { ExportPlan } from "../src/export-plan";
import type { ElementV3 } from "../src/types";

function element(id: string): ElementV3 {
  return { id } as ElementV3;
}

test("deduplicates opaque IDs and renders in request order", () => {
  const plan = new ExportPlan([" I12:34;56:78 ", "I12:34;56:78", " I12:34;56:78 ", ""]);
  plan.recordRender("I12:34;56:78", element("I12:34;56:78"));
  plan.recordRender(" I12:34;56:78 ", element(" I12:34;56:78 "));

  assert.deepEqual(plan.requestedIds, [" I12:34;56:78 ", "I12:34;56:78"]);
  assert.deepEqual(plan.renderedElements().map(({ id }) => id), plan.requestedIds);
  assert.equal(plan.report().complete, true);
});

test("ignores foreign results and keeps omitted IDs retryable", () => {
  const plan = new ExportPlan(["selected", "omitted"]);
  plan.recordRender("foreign", element("foreign"));
  plan.recordIssue("foreign", "Upload failed");
  plan.recordIssue("foreign", null);
  plan.recordRender("selected", element("selected"));

  assert.deepEqual(plan.renderedElements().map(({ id }) => id), ["selected"]);
  assert.deepEqual(plan.report(), {
    requestedIds: ["selected", "omitted"],
    failed: [],
    skippedIds: ["omitted"],
    complete: false,
  });
  assert.deepEqual(plan.retryIds([]), ["omitted"]);
  assert.deepEqual(plan.retryIds(["foreign"]), []);
  assert.deepEqual(plan.retryIds(["foreign", "omitted", "omitted"]), ["omitted"]);
});

test("reports delivery failures and skips alongside downloadable renders", () => {
  const plan = new ExportPlan(["rendered", "failed", "skipped", "omitted"]);
  const saved = element("rendered");
  plan.recordRender("rendered", saved);
  plan.recordIssue("rendered", "Upload failed");
  plan.recordIssue("failed", "Render failed");
  plan.recordIssue("skipped", null);

  assert.deepEqual(plan.report(), {
    requestedIds: ["rendered", "failed", "skipped", "omitted"],
    failed: [
      { id: "rendered", error: "Upload failed" },
      { id: "failed", error: "Render failed" },
    ],
    skippedIds: ["skipped", "omitted"],
    complete: false,
  });
  assert.deepEqual(plan.retryIds([]), ["rendered", "failed", "skipped", "omitted"]);
  assert.deepEqual(plan.renderedElements(), [saved]);

  for (const id of plan.retryIds([])) plan.recordRender(id, element(id));

  assert.equal(plan.report().complete, true);
  assert.deepEqual(plan.retryIds([]), []);
  assert.deepEqual(plan.renderedElements().map(({ id }) => id), plan.requestedIds);
});

test("pins resolved options when the request and settings change", () => {
  const options = { localOnly: true, includeSvg: false };
  const settings = { includeSvg: true, includePng2x: true, concurrency: 8 };
  const plan = new ExportPlan(["selected"], options, settings);

  options.localOnly = false;
  options.includeSvg = true;
  settings.includePng2x = false;
  settings.concurrency = 1;

  assert.deepEqual(plan.options, {
    localOnly: true,
    includeSvg: false,
    includePng2x: true,
    concurrency: 2,
  });
});
