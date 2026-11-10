/**
 * Containment derivation + ELK container layout.
 *
 * Run with:  npm test
 *
 * The assertions encode what was MEASURED on the reference model, so a regression
 * here means the output stopped matching the reference, not merely that a number changed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyExplicitMembership, deriveContainment, containmentDepth, groupByParent, isContainerType, ownershipEdges, synthesiseContainment } from "../containment.js";
import { elkDirectionOf, layoutHierarchical } from "../elk-layout.js";
import { LAYOUT_DEFAULTS } from "../../rules/layout-defaults.js";
import type { DiagramElement } from "../../types/diagram.js";

const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });

function group(id: string, geom: ReturnType<typeof rect>): DiagramElement {
  return { id, label: id, type: "Boundary", existing: geom };
}
function req(id: string, geom: ReturnType<typeof rect>): DiagramElement {
  return { id, label: id, type: "Requirement", width: geom.width, height: geom.height, existing: geom };
}

// ─── containment derivation ──────────────────────────────────────────────────

describe("deriveContainment", () => {
  it("assigns a child to the container whose rect encloses it", () => {
    const els = deriveContainment([group("g", rect(0, 0, 400, 300)), req("r", rect(20, 50, 175, 75))]);
    assert.equal(els.find(e => e.id === "r")!.parentId, "g");
    assert.equal(els.find(e => e.id === "g")!.isContainer, true);
  });

  it("leaves an element outside every container at the top level", () => {
    const els = deriveContainment([group("g", rect(0, 0, 100, 100)), req("r", rect(500, 500, 175, 75))]);
    assert.equal(els.find(e => e.id === "r")!.parentId, undefined);
  });

  it("picks the INNERMOST container when they nest (the reference model nests 2–3 deep)", () => {
    const els = deriveContainment([
      group("outer", rect(0, 0, 800, 600)),
      group("inner", rect(50, 50, 300, 200)),
      req("r", rect(70, 90, 100, 50)),
    ]);
    assert.equal(els.find(e => e.id === "r")!.parentId, "inner");
    assert.equal(els.find(e => e.id === "inner")!.parentId, "outer");
  });

  it("tolerates a child a few pixels past the edge", () => {
    const els = deriveContainment([group("g", rect(0, 0, 200, 200)), req("r", rect(-2, 2, 100, 50))]);
    assert.equal(els.find(e => e.id === "r")!.parentId, "g");
  });

  it("never lets two identical rects adopt each other", () => {
    const els = deriveContainment([group("a", rect(0, 0, 200, 200)), group("b", rect(0, 0, 200, 200))]);
    assert.equal(els.find(e => e.id === "a")!.parentId, undefined);
    assert.equal(els.find(e => e.id === "b")!.parentId, undefined);
  });

  it("ignores elements with no existing geometry", () => {
    const els = deriveContainment([group("g", rect(0, 0, 400, 300)), { id: "n", type: "Requirement" }]);
    assert.equal(els.find(e => e.id === "n")!.parentId, undefined);
  });

  it("recognises every EA container type", () => {
    for (const t of ["Boundary", "Package", "ActivityPartition"]) assert.ok(isContainerType(t));
    for (const t of ["Requirement", "UseCase", "Actor", ""]) assert.ok(!isContainerType(t));
  });
});

describe("containmentDepth", () => {
  it("counts nesting levels from the top", () => {
    const els = deriveContainment([
      group("outer", rect(0, 0, 800, 600)),
      group("inner", rect(50, 50, 300, 200)),
      req("r", rect(70, 90, 100, 50)),
    ]);
    const d = containmentDepth(els);
    assert.equal(d.get("outer"), 0);
    assert.equal(d.get("inner"), 1);
    assert.equal(d.get("r"), 2);
  });

  it("does not hang on a cyclic parent chain", () => {
    const els: DiagramElement[] = [
      { id: "a", type: "Boundary", parentId: "b" },
      { id: "b", type: "Boundary", parentId: "a" },
    ];
    const d = containmentDepth(els);
    assert.ok(d.get("a")! < 3 && d.get("b")! < 3);
  });
});

describe("groupByParent", () => {
  it("buckets top-level elements under the empty key", () => {
    const byParent = groupByParent([
      { id: "g", type: "Boundary" },
      { id: "r", type: "Requirement", parentId: "g" },
    ]);
    assert.equal(byParent.get("")!.length, 1);
    assert.equal(byParent.get("g")!.length, 1);
  });
});

// ─── ELK container layout ────────────────────────────────────────────────────

describe("layoutHierarchical", () => {
  const rules = LAYOUT_DEFAULTS.requirement!;

  const twoGroups = () =>
    deriveContainment([
      group("gA", rect(0, 0, 400, 300)),
      group("gB", rect(500, 0, 400, 300)),
      req("r1", rect(20, 50, 175, 75)),
      req("r2", rect(20, 150, 175, 75)),
      req("r3", rect(520, 50, 175, 75)),
    ]);

  const encloses = (o: { x: number; y: number; width: number; height: number },
                    i: { x: number; y: number; width: number; height: number }) =>
    i.x >= o.x && i.y >= o.y && i.x + i.width <= o.x + o.width && i.y + i.height <= o.y + o.height;

  it("places every element", async () => {
    const els = twoGroups();
    const res = await layoutHierarchical(els, [], { rules });
    assert.equal(res.positions.size, els.length);
  });

  it("does not keep the old frame of a container left with no children", async () => {
    // gB's stored 400x300 was fitted to children it no longer has.
    const els = deriveContainment([
      group("gA", rect(0, 0, 400, 300)),
      group("gB", rect(500, 0, 400, 300)),
      req("r1", rect(20, 50, 175, 75)),
    ]).map(e => ({ ...e, width: e.width ?? 0, height: e.height ?? 0 }));
    const res = await layoutHierarchical(els, [], { rules });
    const gB = res.positions.get("gB")!;
    assert.ok(gB.width < 400 && gB.height < 300, `empty gB kept ${gB.width}x${gB.height}`);
    // a leaf still keeps its own size
    assert.equal(res.positions.get("r1")!.width, 175);
  });

  it("makes each container enclose all of its children", async () => {
    const els = twoGroups();
    const res = await layoutHierarchical(els, [{ from: "r1", to: "r2" }], { rules });
    for (const child of els.filter(e => e.parentId)) {
      assert.ok(
        encloses(res.positions.get(child.parentId!)!, res.positions.get(child.id)!),
        `${child.id} escaped ${child.parentId}`
      );
    }
  });

  it("respects the measured padding on every side", async () => {
    const res = await layoutHierarchical(twoGroups(), [], { rules });
    const gA = res.positions.get("gA")!;
    const members = ["r1", "r2"].map(id => res.positions.get(id)!);
    assert.equal(Math.min(...members.map(m => m.x)) - gA.x, rules.padding.left);
    assert.equal(Math.min(...members.map(m => m.y)) - gA.y, rules.padding.top);
    assert.equal(gA.x + gA.width - Math.max(...members.map(m => m.x + m.width)), rules.padding.right);
    assert.equal(gA.y + gA.height - Math.max(...members.map(m => m.y + m.height)), rules.padding.bottom);
  });

  it("gives containers a HIGHER sequence than their children (EA draws high = behind)", async () => {
    const els = twoGroups();
    const res = await layoutHierarchical(els, [], { rules });
    for (const child of els.filter(e => e.parentId)) {
      assert.ok(res.positions.get(child.parentId!)!.sequence > res.positions.get(child.id)!.sequence);
    }
  });

  it("keeps leaf sizes exactly as supplied", async () => {
    const res = await layoutHierarchical(twoGroups(), [], { rules });
    const r1 = res.positions.get("r1")!;
    assert.equal(r1.width, 175);
    assert.equal(r1.height, 75);
  });

  it("sizes a container from its content, not from its previous rect", async () => {
    const res = await layoutHierarchical(twoGroups(), [], { rules });
    const gB = res.positions.get("gB")!;
    // one 175x75 member + padding — nowhere near the original 400x300
    assert.equal(gB.width, 175 + rules.padding.left + rules.padding.right);
    assert.equal(gB.height, 75 + rules.padding.top + rules.padding.bottom);
  });

  it("never emits a negative coordinate", async () => {
    const res = await layoutHierarchical(twoGroups(), [{ from: "r1", to: "r3" }], { rules });
    for (const p of res.positions.values()) {
      assert.ok(p.x >= 0 && p.y >= 0, `negative coordinate at (${p.x},${p.y})`);
    }
  });

  it("reports the groups it formed", async () => {
    const res = await layoutHierarchical(twoGroups(), [], { rules });
    assert.deepEqual(res.groups.map(g => [g.containerId, g.members]).sort(), [["gA", 2], ["gB", 1]]);
    assert.equal(res.maxDepth, 1);
  });

  it("equalises lane heights when asked (BPMN pools share one height)", async () => {
    const els = deriveContainment([
      group("lane1", rect(0, 0, 300, 400)),
      group("lane2", rect(320, 0, 300, 400)),
      req("a", rect(20, 50, 150, 90)),
      req("b", rect(20, 160, 150, 90)),
      req("c", rect(340, 50, 150, 90)),
    ]);
    const res = await layoutHierarchical(els, [], { rules, equalise: "height" });
    const l1 = res.positions.get("lane1")!;
    const l2 = res.positions.get("lane2")!;
    assert.equal(l1.y, l2.y);
    assert.equal(l1.height, l2.height);
  });

  it("handles an empty diagram", async () => {
    const res = await layoutHierarchical([], [], { rules });
    assert.equal(res.positions.size, 0);
    assert.equal(res.maxDepth, 0);
  });

  it("drops edges pointing at elements that are not on the diagram", async () => {
    const res = await layoutHierarchical(twoGroups(), [{ from: "r1", to: "ghost" }], { rules });
    assert.equal(res.positions.size, 5);
  });
});

describe("sequence diagrams are not a containment problem", () => {
  // Regression, measured live on PCS 6.1.168: a sequence diagram whose participants are
  // Components made `hasContainers` true, the container engine claimed the diagram even
  // though the selector had correctly chosen "sequence", and the lifelines came out
  // stacked down the page (tops 30/270/270/510) instead of side by side along the top.
  //
  // The guard lives in auto_layout_diagram; what this test pins is the premise behind it —
  // Component really is a container type, so the guard cannot be dropped as redundant.
  it("Component counts as a container type, which is why sequence needs an explicit guard", () => {
    assert.equal(isContainerType("Component"), true);
    assert.equal(isContainerType("Node"), true);
    assert.equal(isContainerType("Boundary"), true);
  });

  it("a lifeline participant is not nested in another participant", () => {
    // Four participants, no geometry to read and no Aggregation between them: whatever
    // else happens, none of them may be derived as a child of another.
    const participants: DiagramElement[] = [
      { id: "actor", label: "Pracovník HR", type: "Actor" },
      { id: "hr", label: "Integrácia na HR systém", type: "Component" },
      { id: "card", label: "Správa vstupných kariet", type: "Component" },
      { id: "assign", label: "Prideľovanie kariet", type: "Component" },
    ];
    const derived = deriveContainment(participants);
    for (const el of derived) {
      assert.equal(el.parentId ?? null, null, `${el.id} must stay top-level`);
    }
    // containmentDepth returns a per-element map; every participant must sit at depth 0.
    for (const [id, depth] of containmentDepth(derived)) {
      assert.equal(depth, 0, `${id} must be at depth 0`);
    }
  });
});

describe("applyExplicitMembership", () => {
  const els = (): import("../../types/diagram.js").DiagramElement[] => [
    { id: "pool", type: "ActivityPartition" },
    { id: "laneA", type: "ActivityPartition", parentId: "pool" },
    { id: "laneB", type: "ActivityPartition", parentId: "pool" },
    { id: "s1", type: "Activity", parentId: "laneA" },
    { id: "s2", type: "Activity" },
    { id: "note", type: "Note" },
  ];

  it("puts members into the given container, overriding what was derived", () => {
    const r = applyExplicitMembership(els(), { laneB: ["s1", "s2"] });
    const byId = new Map(r.elements.map(e => [e.id, e]));
    assert.equal(byId.get("s1")!.parentId, "laneB");
    assert.equal(byId.get("s2")!.parentId, "laneB");
    assert.equal(r.applied, 2);
    assert.deepEqual(r.ignored, []);
  });

  it("ignores unknown ids and cycles; first container wins", () => {
    const r = applyExplicitMembership(els(), {
      ghostBox: ["s1"],        // key not on the diagram
      laneA: ["ghost", "s2"],  // ghost unknown
      laneB: ["s2", "pool"],   // s2 already placed; pool under its own lane = cycle
    });
    const byId = new Map(r.elements.map(e => [e.id, e]));
    assert.equal(byId.get("s2")!.parentId, "laneA");
    assert.equal(byId.get("pool")!.parentId, undefined);
    assert.deepEqual(r.ignored.sort(), ["ghost", "ghostBox", "pool"]);
  });

  it("makes an explicit key a container even when its type is not one (Class holding Parts)", () => {
    const r = applyExplicitMembership(els(), { note: ["s2"] });
    const byId = new Map(r.elements.map(e => [e.id, e]));
    assert.equal(byId.get("s2")!.parentId, "note");
    assert.equal(byId.get("note")!.isContainer, true);
  });
});

describe("Package connectors", () => {
  const pk = (id: string) => ({ id, type: "Package" }) as import("../../types/diagram.js").DiagramElement;
  it("an «import» between packages is a dependency, not containment", () => {
    const r = synthesiseContainment([pk("frontend"), pk("common")],
      [{ from: "frontend", to: "common", connectorType: "Package", connectorStereotype: "import" }], "generic");
    assert.equal(r.elements.find(e => e.id === "common")!.parentId, undefined);
    assert.equal(r.consumedEdges.size, 0);
  });
  it("a plain Package connector still nests", () => {
    const r = synthesiseContainment([pk("parent"), pk("child")],
      [{ from: "parent", to: "child", connectorType: "Package" }], "generic");
    assert.equal(r.elements.find(e => e.id === "child")!.parentId, "parent");
  });
});

describe("stale geometric nesting", () => {
  it("is dropped when the pair is joined by a non-membership relationship", () => {
    const els = [
      { id: "frontend", type: "Package" },
      { id: "common", type: "Package", parentId: "frontend" },   // from old rectangles
    ] as import("../../types/diagram.js").DiagramElement[];
    const r = synthesiseContainment(els,
      [{ from: "frontend", to: "common", connectorType: "Package", connectorStereotype: "import" }], "generic");
    assert.equal(r.elements.find(e => e.id === "common")!.parentId, undefined);
  });
  it("is kept when nothing contradicts it", () => {
    const els = [
      { id: "frame", type: "Boundary" },
      { id: "box", type: "Class", parentId: "frame" },
    ] as import("../../types/diagram.js").DiagramElement[];
    const r = synthesiseContainment(els, [], "generic");
    assert.equal(r.elements.find(e => e.id === "box")!.parentId, "frame");
  });
});

describe("ownershipEdges", () => {
  const el = (id: string, type: string): DiagramElement => ({ id, label: id, type });
  const parents: Record<string, string> = { r2: "r1", r3: "r1", uc: "r1", r4: "pkg", r5: "gone" };
  const parentOf = (id: string) => parents[id];

  it("links a requirement to its sub-requirements, layout-only", () => {
    const els = [el("r1", "Requirement"), el("r2", "Requirement"), el("r3", "Requirement")];
    assert.deepEqual(ownershipEdges(els, parentOf, []), [
      { from: "r1", to: "r2", layoutOnly: true },
      { from: "r1", to: "r3", layoutOnly: true },
    ]);
  });

  it("skips other types, containers, absent parents and pairs already connected", () => {
    const els = [el("r1", "Requirement"), el("r2", "Requirement"), el("r3", "Requirement"),
                 el("uc", "UseCase"), el("pkg", "Package"), el("r4", "Requirement"), el("r5", "Requirement")];
    const edges = ownershipEdges(els, parentOf, [{ from: "r3", to: "r1" }]);
    assert.deepEqual(edges.map(e => `${e.from}->${e.to}`), ["r1->r2"]);
  });
});

describe("a frame's name", () => {
  // As in a C4 run: a system boundary with a long name around one column of containers.
  const name = "System Boundary: Rezervačný systém zasadačiek";
  const els: DiagramElement[] = [
    { id: "b", type: "Boundary", label: name, stereotype: "Software System", isContainer: true },
    { id: "web", type: "Component", label: "Web UI", parentId: "b" },
    { id: "app", type: "Component", label: "Aplikačný server", parentId: "b" },
    { id: "user", type: "Actor", label: "Recepcia" },
  ];

  it("gets a frame wide enough for one line, and room above the first member", async () => {
    const rules = LAYOUT_DEFAULTS.generic;
    const text = rules.textSizing!;
    // A person outside using a container inside: an edge across the frame, which lays the whole
    // graph out at once (INCLUDE_CHILDREN) — where a frame's own options were not honoured.
    const res = await layoutHierarchical(els, [{ from: "web", to: "app" }, { from: "user", to: "web" }], { rules });
    const frame = res.positions.get("b")!;
    assert.ok(frame.width! >= name.length * text.charWidth, `frame ${frame.width} wide`);
    const firstTop = Math.min(res.positions.get("web")!.y, res.positions.get("app")!.y);
    // «Software System» and the name, each a line, below the frame's top edge.
    assert.ok(firstTop - frame.y >= 2 * text.lineHeight + text.paddingY, `first member ${firstTop - frame.y} below the top`);
  });

  it("is the knowledge base's call: a profile without frameTitle sizes the frame to its contents", async () => {
    const { frameTitle: _, ...rules } = LAYOUT_DEFAULTS.generic;
    assert.ok(LAYOUT_DEFAULTS.generic.frameTitle, "the seed's generic profile carries frameTitle");
    const res = await layoutHierarchical(els, [{ from: "web", to: "app" }], { rules });
    assert.ok(res.positions.get("b")!.width! < name.length * rules.textSizing!.charWidth);
  });
});

describe("the caller's direction in the container engine", () => {
  it("lays a C4 context left to right when asked, people first", async () => {
    const actor = (id: string): DiagramElement => ({ id, label: id, type: "Actor", stereotype: "Person" });
    const els: DiagramElement[] = [
      actor("employee"), actor("manager"), actor("reception"),
      { id: "system", label: "Booking System", type: "Component", stereotype: "Software System" },
      { id: "calendar", label: "Calendar System", type: "Component", stereotype: "External Software System" },
    ];
    const edges = [
      { from: "employee", to: "system" }, { from: "manager", to: "system" },
      { from: "reception", to: "system" }, { from: "system", to: "calendar" },
    ];
    assert.equal(elkDirectionOf("LR"), "RIGHT");
    assert.equal(elkDirectionOf(undefined), undefined);
    const res = await layoutHierarchical(els, edges, { rules: LAYOUT_DEFAULTS.generic, direction: elkDirectionOf("LR")! });
    const x = (id: string) => res.positions.get(id)!.x;
    assert.ok(x("employee") < x("system") && x("system") < x("calendar"), `x: ${["employee", "system", "calendar"].map(x).join(", ")}`);
  });
});
