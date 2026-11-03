import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { layoutRows, normaliseTypeName } from "../rows-layout.js";
import { scoreLayout } from "../scorecard.js";
import { LayerCatalogue, LayoutRuleData } from "../../rules/types.js";
import { DiagramElement } from "../../types/diagram.js";

const rules: LayoutRuleData = {
  profile: "archimate",
  sizes: { default: { width: 200, height: 70 } },
  padding: { top: 30, left: 20, bottom: 20, right: 20 },
  gap: 15,
  margin: 20,
  zOrder: { outerContainer: 1000, container: 900, leaf: 5 },
  engine: "rows",
  fixedSize: true,
  rows: { rowGap: 60, unknownLayer: "Other" },
};

const catalogue: LayerCatalogue = {
  layers: [{ name: "Business" }, { name: "Application" }, { name: "Technology" }],
  elements: [
    { name: "Business Actor", layer: "Business", stereotype: "ArchiMate3::BusinessActor" },
    { name: "Business Process", layer: "Business", stereotype: "ArchiMate3::BusinessProcess" },
    { name: "Application Component", layer: "Application", stereotype: "ArchiMate3::ApplicationComponent" },
    { name: "Application Service", layer: "Application", stereotype: "ArchiMate3::ApplicationService" },
    { name: "Data Object", layer: "Application", stereotype: "ArchiMate3::DataObject" },
    { name: "Node", layer: "Technology", stereotype: "ArchiMate3::Node" },
  ],
};

const el = (id: string, stereotype: string, extra: Partial<DiagramElement> = {}): DiagramElement =>
  ({ id, label: id, type: "Class", stereotype, ...extra });

const boxes = (r: ReturnType<typeof layoutRows>, frames: Set<string> = new Set()) =>
  [...r.positions].map(([id, p]) => ({
    id, left: p.x, top: p.y, right: p.x + p.width, bottom: p.y + p.height,
    ...(frames.has(id) ? { isContainer: true } : {}),
  }));

describe("layoutRows — rows follow the layers", () => {
  // Regression: the ArchiMate view in the test model had four elements of ONE layer
  // on four different heights (50, 270, 476, 476), because no engine implemented rows.
  it("puts every element of one layer on the same row", () => {
    const r = layoutRows(
      [el("comp", "ArchiMate3::ApplicationComponent"), el("svc", "ArchiMate3::ApplicationService"),
       el("data", "ArchiMate3::DataObject")],
      [], { rules, catalogue }
    );
    const tops = new Set([...r.positions.values()].map(p => p.y));
    assert.equal(tops.size, 1);
    assert.deepEqual(r.rows, [{ layer: "Application", elements: 3 }]);
  });

  it("stacks rows in the order the catalogue declares, not the order elements arrive", () => {
    const r = layoutRows(
      [el("node", "ArchiMate3::Node"), el("actor", "ArchiMate3::BusinessActor"), el("comp", "ArchiMate3::ApplicationComponent")],
      [], { rules, catalogue }
    );
    const y = (id: string) => r.positions.get(id)!.y;
    assert.ok(y("actor") < y("comp") && y("comp") < y("node"));
    assert.deepEqual(r.rows.map(x => x.layer), ["Business", "Application", "Technology"]);
  });

  it("lets an explicit order override the catalogue's", () => {
    const r = layoutRows(
      [el("actor", "ArchiMate3::BusinessActor"), el("node", "ArchiMate3::Node")],
      [], { rules: { ...rules, rows: { ...rules.rows, order: ["Technology", "Business"] } }, catalogue }
    );
    assert.ok(r.positions.get("node")!.y < r.positions.get("actor")!.y);
  });

  it("uses the fixed box size, whatever the label", () => {
    const r = layoutRows(
      [el("a", "ArchiMate3::ApplicationComponent", { label: "x" }),
       el("b", "ArchiMate3::ApplicationService", { label: "a very long label that would be text-sized to something wide" })],
      [], { rules, catalogue }
    );
    for (const p of r.positions.values()) assert.deepEqual([p.width, p.height], [200, 70]);
  });

  it("puts what the catalogue does not know into the unknown row, last", () => {
    const r = layoutRows(
      [el("mystery", "SomethingElse"), el("actor", "ArchiMate3::BusinessActor")],
      [], { rules, catalogue }
    );
    assert.deepEqual(r.rows.map(x => x.layer), ["Business", "Other"]);
    assert.ok(r.positions.get("actor")!.y < r.positions.get("mystery")!.y);
  });

  it("lays everything in one row when there is no catalogue, rather than inventing layers", () => {
    const r = layoutRows([el("a", "ArchiMate3::BusinessActor"), el("b", "ArchiMate3::Node")], [], { rules, catalogue: null });
    assert.equal(new Set([...r.positions.values()].map(p => p.y)).size, 1);
  });
});

describe("layoutRows — frames", () => {
  it("draws a frame around its members with no overlap", () => {
    const r = layoutRows(
      [el("group", "", { type: "Boundary", isContainer: true }),
       el("comp", "ArchiMate3::ApplicationComponent", { parentId: "group" }),
       el("svc", "ArchiMate3::ApplicationService", { parentId: "group" })],
      [], { rules, catalogue }
    );
    const g = r.positions.get("group")!;
    for (const id of ["comp", "svc"]) {
      const p = r.positions.get(id)!;
      assert.ok(p.x >= g.x && p.y >= g.y && p.x + p.width <= g.x + g.width && p.y + p.height <= g.y + g.height, `${id} inside frame`);
    }
    assert.equal(scoreLayout(boxes(r, new Set(["group"])), []).overlappingPairs, 0);
    assert.equal(r.maxDepth, 1);
  });

  it("keeps a frame's band clear in every row it spans", () => {
    // The frame holds a Business AND a Technology element, so it spans all three rows.
    // An unframed Application element must not land inside it.
    const r = layoutRows(
      [el("group", "", { type: "Boundary", isContainer: true }),
       el("actor", "ArchiMate3::BusinessActor", { parentId: "group" }),
       el("node", "ArchiMate3::Node", { parentId: "group" }),
       el("comp", "ArchiMate3::ApplicationComponent")],
      [], { rules, catalogue }
    );
    const g = r.positions.get("group")!;
    const c = r.positions.get("comp")!;
    assert.ok(c.x >= g.x + g.width || c.x + c.width <= g.x, "free element outside the frame's band");
    assert.equal(scoreLayout(boxes(r, new Set(["group"])), []).overlappingPairs, 0);
  });

  it("treats a container TYPE that holds nothing as an ordinary box in its row", () => {
    const r = layoutRows(
      [el("comp", "ArchiMate3::ApplicationComponent", { type: "Component", isContainer: true }),
       el("svc", "ArchiMate3::ApplicationService")],
      [], { rules, catalogue }
    );
    assert.equal(r.groups.length, 0);
    assert.equal(r.positions.get("comp")!.y, r.positions.get("svc")!.y);
  });

  it("nests frames two deep without overlap", () => {
    const r = layoutRows(
      [el("outer", "", { type: "Boundary", isContainer: true }),
       el("inner", "", { type: "Boundary", isContainer: true, parentId: "outer" }),
       el("comp", "ArchiMate3::ApplicationComponent", { parentId: "inner" }),
       el("node", "ArchiMate3::Node", { parentId: "outer" })],
      [], { rules, catalogue }
    );
    assert.equal(r.maxDepth, 2);
    assert.equal(scoreLayout(boxes(r, new Set(["outer", "inner"])), []).overlappingPairs, 0);
    const o = r.positions.get("outer")!, i = r.positions.get("inner")!;
    assert.ok(i.x >= o.x && i.y >= o.y && i.x + i.width <= o.x + o.width && i.y + i.height <= o.y + o.height);
  });
});

describe("layoutRows — ordering", () => {
  it("orders a row toward what it connects to in the row above", () => {
    // Actors a1, a2 are ordered by label. p2 serves a1 and p1 serves a2, so the barycentre
    // should swap p1/p2 out of their label order.
    const r = layoutRows(
      [el("a1", "ArchiMate3::BusinessActor"), el("a2", "ArchiMate3::BusinessActor"),
       el("p1", "ArchiMate3::ApplicationService"), el("p2", "ArchiMate3::ApplicationService")],
      [{ from: "p2", to: "a1" }, { from: "p1", to: "a2" }],
      { rules, catalogue }
    );
    assert.ok(r.positions.get("p2")!.x < r.positions.get("p1")!.x);
  });

  it("is deterministic", () => {
    const input = [el("c", "ArchiMate3::ApplicationComponent"), el("a", "ArchiMate3::BusinessActor"), el("n", "ArchiMate3::Node")];
    const edges = [{ from: "a", to: "c" }, { from: "c", to: "n" }];
    const one = layoutRows(input, edges, { rules, catalogue });
    const two = layoutRows([...input].reverse(), edges, { rules, catalogue });
    assert.deepEqual([...one.positions].sort(), [...two.positions].sort());
  });
});

describe("layoutRows — stereotype conventions come from the catalogue", () => {
  // EA's ArchiMate MDG names stereotypes "ArchiMate_<Element>"; an element created over
  // ea-mcp may carry "ArchiMate3::<Element>". One catalogue entry, listed once by name,
  // must place both — the prefixes are data in the catalogue, not a rule in the engine.
  const byName: LayerCatalogue = {
    layers: [{ name: "Business" }, { name: "Application" }],
    stereotypePrefixes: ["ArchiMate3::ArchiMate_", "ArchiMate3::"],
    elements: [
      { name: "Business Actor", layer: "Business" },
      { name: "Application Component", layer: "Application" },
    ],
  };

  it("places an EA-MDG stereotype and a short one in the same layer", () => {
    const r = layoutRows(
      [el("mdg", "ArchiMate3::ArchiMate_ApplicationComponent"), el("short", "ArchiMate3::ApplicationComponent"),
       el("actor", "ArchiMate3::ArchiMate_BusinessActor")],
      [], { rules, catalogue: byName }
    );
    assert.deepEqual(r.rows, [{ layer: "Business", elements: 1 }, { layer: "Application", elements: 2 }]);
    assert.equal(r.positions.get("mdg")!.y, r.positions.get("short")!.y);
  });

  it("does not strip a prefix the catalogue did not declare", () => {
    const r = layoutRows(
      [el("mdg", "ArchiMate3::ArchiMate_ApplicationComponent")],
      [], { rules, catalogue: { ...byName, stereotypePrefixes: [] } }
    );
    assert.deepEqual(r.rows, [{ layer: "Other", elements: 1 }]);
  });
});

describe("layoutRows — connectors within a row", () => {
  // Regression: on the ArchiMate view a component related to three elements of its own row
  // was drawn straight through two of them.
  const star = [
    el("comp", "ArchiMate3::ApplicationComponent", { label: "b comp" }),
    el("svc", "ArchiMate3::ApplicationService", { label: "a svc" }),
    el("data", "ArchiMate3::DataObject", { label: "d data" }),
    el("ifc", "ArchiMate3::ApplicationService", { label: "c ifc" }),
  ];
  const starEdges = [{ from: "comp", to: "svc" }, { from: "comp", to: "data" }, { from: "comp", to: "ifc" }];

  it("routes a same-row edge around what lies between, below the row", () => {
    const r = layoutRows(star, starEdges, { rules, catalogue });
    const scored = [...r.positions].map(([id, p]) => ({ id, left: p.x, top: p.y, right: p.x + p.width, bottom: p.y + p.height }));
    const edges = starEdges.map(e => ({ ...e, ...(r.edgeRoutes.has(`${e.from}->${e.to}`) ? { points: r.edgeRoutes.get(`${e.from}->${e.to}`)! } : {}) }));
    assert.ok(r.edgeRoutes.size > 0, "at least one edge had to be routed");
    assert.equal(scoreLayout(scored, edges).linesThroughBoxes, 0);
    const rowBottom = Math.max(...[...r.positions.values()].map(p => p.y + p.height));
    for (const pts of r.edgeRoutes.values()) assert.ok(pts[1]!.y > rowBottom, "channel below the row");
  });

  it("does not route neighbours", () => {
    const r = layoutRows(star.slice(0, 2), [{ from: "comp", to: "svc" }], { rules, catalogue });
    assert.equal(r.edgeRoutes.size, 0);
  });

  it("staggers several routed edges so they do not merge", () => {
    const r = layoutRows(star, starEdges, { rules, catalogue });
    const ys = [...r.edgeRoutes.values()].map(p => p[1]!.y);
    assert.equal(new Set(ys).size, ys.length);
  });
});

describe("layoutRows — a large layer wraps", () => {
  it("wraps a row at maxPerRow and keeps the next layer below all its lines", () => {
    const comps = Array.from({ length: 7 }, (_, i) => el(`c${i}`, "ArchiMate3::ApplicationComponent"));
    const r = layoutRows([...comps, el("n", "ArchiMate3::Node")], [],
      { rules: { ...rules, rows: { ...rules.rows, maxPerRow: 3 } }, catalogue });
    const tops = new Set(comps.map(c => r.positions.get(c.id)!.y));
    assert.equal(tops.size, 3, "7 elements at 3 per line make 3 lines");
    const lowest = Math.max(...comps.map(c => r.positions.get(c.id)!.y + 70));
    assert.ok(r.positions.get("n")!.y > lowest);
    assert.equal(scoreLayout([...r.positions].map(([id, p]) => ({ id, left: p.x, top: p.y, right: p.x + p.width, bottom: p.y + p.height })), []).overlappingPairs, 0);
  });

  it("balances the lines: six at five per line are three and three", () => {
    const comps = Array.from({ length: 6 }, (_, i) => el(`c${i}`, "ArchiMate3::ApplicationComponent"));
    const r = layoutRows(comps, [], { rules: { ...rules, rows: { ...rules.rows, maxPerRow: 5 } }, catalogue });
    const perLine = new Map<number, number>();
    for (const c of comps) perLine.set(r.positions.get(c.id)!.y, (perLine.get(r.positions.get(c.id)!.y) ?? 0) + 1);
    assert.deepEqual([...perLine.values()], [3, 3]);
  });

  it("puts what relates upward on the upper line, what relates downward on the lower one, lineGap apart", () => {
    // c0 and c1 (alphabetically first) relate to a node below, c2 and c3 to an actor above.
    const comps = Array.from({ length: 4 }, (_, i) => el(`c${i}`, "ArchiMate3::ApplicationComponent"));
    const r = layoutRows([...comps, el("actor", "ArchiMate3::BusinessActor"), el("node", "ArchiMate3::Node")],
      [{ from: "c0", to: "node" }, { from: "c1", to: "node" }, { from: "c2", to: "actor" }, { from: "c3", to: "actor" }],
      { rules: { ...rules, rows: { ...rules.rows, maxPerRow: 2, lineGap: 40 } }, catalogue });
    const y = (id: string) => r.positions.get(id)!.y;
    assert.equal(y("c2"), y("c3"));
    assert.equal(y("c0"), y("c1"));
    assert.equal(y("c0") - (y("c2") + 70), 40);
  });

  it("centres a narrower row under the widest one", () => {
    const comps = Array.from({ length: 5 }, (_, i) => el(`c${i}`, "ArchiMate3::ApplicationComponent"));
    const r = layoutRows([...comps, el("actor", "ArchiMate3::BusinessActor")], [], { rules, catalogue });
    const xs = comps.map(c => r.positions.get(c.id)!.x);
    const middle = (Math.min(...xs) + Math.max(...xs) + 200) / 2;
    const actor = r.positions.get("actor")!;
    assert.equal(actor.x + actor.width / 2, middle);
  });

  it("does not wrap without maxPerRow", () => {
    const comps = Array.from({ length: 7 }, (_, i) => el(`c${i}`, "ArchiMate3::ApplicationComponent"));
    const r = layoutRows(comps, [], { rules, catalogue });
    assert.equal(new Set(comps.map(c => r.positions.get(c.id)!.y)).size, 1);
  });
});

describe("layoutRows — a layer split by aspect", () => {
  const withAspects: LayerCatalogue = {
    ...catalogue,
    elements: catalogue.elements.map(e => ({
      ...e,
      aspect: /Service|Process/.test(e.name) ? "behavior" : /Data/.test(e.name) ? "passive structure" : "active structure",
    })),
  };
  const split = { ...rules, rows: { ...rules.rows, aspectOrder: ["behavior", "active structure", "passive structure"], aspectGap: 40 } };
  const app = [el("svc", "ArchiMate3::ApplicationService"), el("comp", "ArchiMate3::ApplicationComponent"),
    el("data", "ArchiMate3::DataObject")];

  it("gives each aspect of a layer its own row, in the declared order, closer than two layers", () => {
    const r = layoutRows([...app, el("node", "ArchiMate3::Node")], [], { rules: split, catalogue: withAspects });
    const y = (id: string) => r.positions.get(id)!.y;
    assert.ok(y("svc") < y("comp") && y("comp") < y("data") && y("data") < y("node"));
    assert.equal(y("comp") - (y("svc") + 70), 40, "aspect rows of one layer: aspectGap");
    assert.equal(y("node") - (y("data") + 70), 60, "the next layer: rowGap");
    assert.deepEqual(r.rows, [
      { layer: "Application", aspect: "behavior", elements: 1 },
      { layer: "Application", aspect: "active structure", elements: 1 },
      { layer: "Application", aspect: "passive structure", elements: 1 },
      { layer: "Technology", aspect: "active structure", elements: 1 },
    ]);
  });

  it("keeps one row per layer without an aspect order, or with a catalogue that gives no aspects", () => {
    assert.equal(new Set([...layoutRows(app, [], { rules, catalogue: withAspects }).positions.values()].map(p => p.y)).size, 1);
    assert.equal(new Set([...layoutRows(app, [], { rules: split, catalogue }).positions.values()].map(p => p.y)).size, 1);
  });

  it("orders an aspect row toward what it connects to in the aspect row above", () => {
    const svcs = [el("s1", "ArchiMate3::ApplicationService"), el("s2", "ArchiMate3::ApplicationService")];
    // c_a realises s2 and c_b realises s1: below their services, c_b comes first.
    const comps = [el("c_a", "ArchiMate3::ApplicationComponent"), el("c_b", "ArchiMate3::ApplicationComponent")];
    const r = layoutRows([...svcs, ...comps], [{ from: "c_a", to: "s2" }, { from: "c_b", to: "s1" }],
      { rules: split, catalogue: withAspects });
    const x = (id: string) => r.positions.get(id)!.x;
    assert.ok(x("s1") < x("s2"));
    assert.ok(x("c_b") < x("c_a"));
  });
});

describe("normaliseTypeName", () => {
  it("meets a qualified stereotype and a spaced name at one key", () => {
    assert.equal(normaliseTypeName("ArchiMate3::ApplicationComponent"), normaliseTypeName("Application Component"));
  });
});
