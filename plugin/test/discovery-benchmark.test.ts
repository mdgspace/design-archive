// Regression scenarios for real-world messy naming, instance overrides,
// and cohesive drawings (unwrapped collages, raster+text badges, multi-group composites).

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSelection, scanPage } from "../src/discovery";
import type { NodeLike } from "../src/types";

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

const mkPage = (children: NodeLike[]): NodeLike =>
  mkNode("p1", "PAGE", { name: "Page 1", width: 0, height: 0, children });

const mkSheet = (children: NodeLike[], name = "Artboard Presentation Sheet"): NodeLike =>
  mkNode("sheet", "FRAME", { name, width: 1440, height: 900, children });

test("Benchmark: User explicit selection preserves messy-named compound asset whole", () => {
  const logo = mkNode("logo_complex", "FRAME", {
    name: "example studio. (Copy)",
    x: 100,
    y: 100,
    width: 473,
    height: 559,
    children: [
      mkNode("bg", "RECTANGLE", { x: 100, y: 100, width: 473, height: 559 }),
      mkNode("v1", "VECTOR", { x: 120, y: 120, width: 200, height: 200 }),
      mkNode("t1", "TEXT", { x: 120, y: 350, width: 300, height: 50 }),
    ],
  });
  const icon = mkNode("icon_solo", "VECTOR", { name: "Vector Icon", x: 600, y: 100, width: 32, height: 32 });

  const res = resolveSelection([logo, icon], "balanced");
  assert.deepEqual(res.elements.map((e) => e.node.id).sort(), ["icon_solo", "logo_complex"]);
  assert.ok(res.elements.every((e) => e.discoveredBy === "user_selection"));
});

test("Benchmark: Component instances with internal children and overrides stay atomic", () => {
  const mkBtnInstance = (id: string, x: number, label: string) =>
    mkNode(id, "INSTANCE", {
      name: `Button Instance ${id}`,
      x,
      y: 50,
      width: 120,
      height: 40,
      mainComponentId: "comp_btn",
      children: [
        mkNode(`${id}_bg`, "RECTANGLE", { x, y: 50, width: 120, height: 40 }),
        mkNode(`${id}_txt`, "TEXT", { name: label, x: x + 10, y: 60, width: 100, height: 20 }),
      ],
    });

  const tree = mkPage([mkSheet([mkBtnInstance("inst_1", 50, "Label"), mkBtnInstance("inst_2", 200, "Label 2")], "Presentation Sheet")]);
  const res = scanPage(tree, { granularity: "balanced" });
  assert.deepEqual(res.elements.map((e) => e.node.id).sort(), ["inst_1", "inst_2"]);
  assert.equal(res.instanceUsages["comp_btn"], 2);
});

test("Regression: Cohesive drawings stay whole across collages, raster+text badges, and multi-group mascots", () => {
  const cases: Array<{ label: string; tree: NodeLike; expectedIds: string[] }> = [
    {
      label: "unenclosed overlapping vectors directly on presentation artboard",
      tree: mkPage([
        mkSheet([
          mkNode("face_base", "VECTOR", { x: 100, y: 100, width: 120, height: 120 }),
          mkNode("face_eyes", "VECTOR", { x: 120, y: 130, width: 80, height: 30 }),
          mkNode("face_mouth", "VECTOR", { x: 130, y: 180, width: 60, height: 25 }),
        ]),
      ]),
      expectedIds: ["sheet"],
    },
    {
      label: "messy-named frame containing raster rectangle and contained text overlay",
      tree: mkPage([
        mkSheet([
          mkNode("badge_frame", "FRAME", {
            name: "example studio. (Copy)",
            x: 100,
            y: 100,
            width: 250,
            height: 150,
            children: [
              mkNode("bg_img", "RECTANGLE", { x: 100, y: 100, width: 250, height: 150 }),
              mkNode("promo_txt", "TEXT", { name: "50% OFF TODAY", x: 120, y: 150, width: 200, height: 40 }),
            ],
          }),
        ]),
      ]),
      expectedIds: ["badge_frame"],
    },
    {
      label: "messy-named group containing overlapping head and body sub-groups",
      tree: mkPage([
        mkSheet([
          mkNode("mascot_carrier", "GROUP", {
            name: "example studio. (Copy)",
            x: 100,
            y: 100,
            width: 300,
            height: 450,
            children: [
              mkNode("grp_head", "GROUP", {
                name: "Group 1",
                x: 100,
                y: 100,
                width: 250,
                height: 200,
                children: [
                  mkNode("v_h1", "VECTOR", { x: 100, y: 100, width: 250, height: 200 }),
                  mkNode("v_h2", "VECTOR", { x: 120, y: 120, width: 100, height: 50 }),
                ],
              }),
              mkNode("grp_body", "GROUP", {
                name: "Group 2",
                x: 110,
                y: 220,
                width: 280,
                height: 330,
                children: [
                  mkNode("v_b1", "VECTOR", { x: 110, y: 220, width: 280, height: 330 }),
                  mkNode("v_b2", "VECTOR", { x: 130, y: 250, width: 150, height: 100 }),
                ],
              }),
            ],
          }),
        ]),
      ]),
      expectedIds: ["mascot_carrier"],
    },
  ];

  for (const c of cases) {
    const res = scanPage(c.tree, { granularity: "balanced" });
    assert.deepEqual(res.elements.map((e) => e.node.id), c.expectedIds, c.label);
  }
});
