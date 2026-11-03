/**
 * Swimlanes: steps ranked by the whole flow, on rows every lane shares.
 *
 * Regression for the booking process in the test model: lanes are laid out one by
 * one, so a lane whose steps connect only THROUGH another lane got them in arbitrary order
 * — step 1 ("Zadať kritériá") sat below step 3 ("Vybrať miestnosť") in the same lane and
 * the flow read bottom-up.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { layoutHierarchical } from "../elk-layout.js";
import { scoreLayout } from "../scorecard.js";
import { LAYOUT_DEFAULTS } from "../../rules/layout-defaults.js";
import type { DiagramElement, DiagramEdge } from "../../types/diagram.js";

const rules = LAYOUT_DEFAULTS.business_process!;

// The exact process from the matrix run: two lanes, five steps, the flow zig-zagging.
const lane = (id: string): DiagramElement => ({ id, label: id, type: "ActivityPartition", isContainer: true });
const step = (id: string, parentId: string): DiagramElement => ({ id, label: id, type: "Activity", parentId });
const elements: DiagramElement[] = [
  lane("employee"), lane("system"),
  step("1 enter criteria", "employee"),
  step("2 find free rooms", "system"),
  step("3 select room", "employee"),
  step("4 check conflict", "system"),
  step("5 save booking", "system"),
];
const flow: DiagramEdge[] = [
  { from: "1 enter criteria", to: "2 find free rooms" },
  { from: "2 find free rooms", to: "3 select room" },
  { from: "3 select room", to: "4 check conflict" },
  { from: "4 check conflict", to: "5 save booking" },
];

const run = () => layoutHierarchical(elements, flow, { rules, equalise: "height", direction: "DOWN" });
const top = (res: Awaited<ReturnType<typeof run>>, id: string) => res.positions.get(id)!.y;

describe("swimlanes follow the whole flow", () => {
  it("puts each step below the one before it, across lanes", async () => {
    const res = await run();
    const order = ["1 enter criteria", "2 find free rooms", "3 select room", "4 check conflict", "5 save booking"];
    for (let i = 1; i < order.length; i++) {
      assert.ok(top(res, order[i]!) > top(res, order[i - 1]!), `${order[i]} below ${order[i - 1]}`);
    }
  });

  it("keeps every step inside its own lane, lanes one height, nothing overlapping", async () => {
    const res = await run();
    for (const el of elements.filter(e => e.parentId)) {
      const s = res.positions.get(el.id)!, l = res.positions.get(el.parentId!)!;
      assert.ok(s.x >= l.x && s.y >= l.y && s.x + s.width <= l.x + l.width && s.y + s.height <= l.y + l.height, `${el.id} in its lane`);
    }
    const e = res.positions.get("employee")!, s = res.positions.get("system")!;
    assert.deepEqual([e.y, e.height], [s.y, s.height]);
    const boxes = [...res.positions].map(([id, p]) => ({
      id, left: p.x, top: p.y, right: p.x + p.width, bottom: p.y + p.height,
      ...(id === "employee" || id === "system" ? { isContainer: true } : {}),
    }));
    assert.equal(scoreLayout(boxes, []).overlappingPairs, 0);
  });

  it("survives a cycle in the flow", async () => {
    const res = await layoutHierarchical(elements, [...flow, { from: "5 save booking", to: "1 enter criteria" }],
      { rules, equalise: "height", direction: "DOWN" });
    assert.ok(top(res, "5 save booking") > top(res, "1 enter criteria"));
  });

  it("is deterministic", async () => {
    const a = await run(), b = await run();
    assert.deepEqual([...a.positions].sort(), [...b.positions].sort());
  });
});

describe("explicit lane order and membership", () => {
  it("containerOrder puts the lanes left to right as given, steps still inside their lanes", async () => {
    const res = await layoutHierarchical(elements, flow, { rules, equalise: "height", direction: "DOWN", containerOrder: ["system", "employee"] });
    const e = res.positions.get("employee")!, s = res.positions.get("system")!;
    assert.ok(s.x < e.x, "system lane is left of employee lane");
    assert.ok(s.x + s.width <= e.x, "lanes do not overlap");
    for (const el of elements.filter(x => x.parentId)) {
      const p = res.positions.get(el.id)!, l = res.positions.get(el.parentId!)!;
      assert.ok(p.x >= l.x && p.x + p.width <= l.x + l.width, `${el.id} in its lane`);
    }
    const reversed = await layoutHierarchical(elements, flow, { rules, equalise: "height", direction: "DOWN", containerOrder: ["employee", "system"] });
    assert.ok(reversed.positions.get("employee")!.x < reversed.positions.get("system")!.x);
  });
});

describe("pool fits its lanes", () => {
  it("a pool holding only lanes ends where its lanes end (plus padding), not where ELK first put it", async () => {
    const pooled: DiagramElement[] = [
      { id: "pool", label: "pool", type: "ActivityPartition", isContainer: true },
      ...elements.map(el => (el.parentId ? el : { ...el, parentId: "pool" })),
    ];
    const res = await layoutHierarchical(pooled, flow, { rules, equalise: "height", direction: "DOWN" });
    const pool = res.positions.get("pool")!;
    const lanes = ["employee", "system"].map(id => res.positions.get(id)!);
    const lanesBottom = Math.max(...lanes.map(l => l.y + l.height));
    const lanesRight = Math.max(...lanes.map(l => l.x + l.width));
    assert.equal(pool.y + pool.height, lanesBottom + rules.padding.bottom);
    assert.equal(pool.x + pool.width, lanesRight + rules.padding.right);
  });
});

describe("explicit container of a non-container type", () => {
  it("a Class made a container encloses its Parts", async () => {
    const els: DiagramElement[] = [
      { id: "system", label: "system", type: "Class", isContainer: true },
      { id: "p1", label: "p1", type: "Part", parentId: "system" },
      { id: "p2", label: "p2", type: "Part", parentId: "system" },
    ];
    const res = await layoutHierarchical(els, [{ from: "p1", to: "p2" }], { rules, direction: "DOWN" });
    const box = res.positions.get("system")!;
    for (const id of ["p1", "p2"]) {
      const p = res.positions.get(id)!;
      assert.ok(p.x >= box.x && p.y >= box.y && p.x + p.width <= box.x + box.width && p.y + p.height <= box.y + box.height, `${id} inside`);
    }
    assert.ok(box.sequence > res.positions.get("p1")!.sequence, "container drawn behind its parts");
  });
});
