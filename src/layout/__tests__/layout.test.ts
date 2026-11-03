/**
 * Layout engine + algorithm selector tests.
 *
 * Run with:  npx tsx src/layout/__tests__/layout.test.ts
 *   or:      node --import tsx/esm src/layout/__tests__/layout.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AlgorithmSelector } from "../algorithm-selector.js";
import { DagreLayoutEngine, withoutBackEdges } from "../dagre-layout.js";
import { D3ForceLayoutEngine } from "../d3-force-layout.js";
import { PlanarLayoutEngine } from "../planar-layout.js";
import { SequenceLayoutEngine, DEFAULT_SEQUENCE_RULES } from "../sequence-layout.js";
import type { DiagramElement, DiagramEdge } from "../../types/diagram.js";

// ─── helpers ────────────────────────────────────────────────────────────────

function makeElements(ids: string[]): DiagramElement[] {
  return ids.map(id => ({ id, label: id, type: "Element" }));
}

function makeChain(ids: string[]): DiagramEdge[] {
  return ids.slice(0, -1).map((id, i) => ({ from: id, to: ids[i + 1]! }));
}

function makeFull(ids: string[]): DiagramEdge[] {
  const edges: DiagramEdge[] = [];
  for (const a of ids)
    for (const b of ids)
      if (a !== b) edges.push({ from: a, to: b });
  return edges;
}

// ─── AlgorithmSelector — diagram type routing ────────────────────────────────

describe("AlgorithmSelector — diagram type routing", () => {
  const sel = new AlgorithmSelector();
  const els = makeElements(["A", "B", "C", "D"]);
  const edges = makeChain(["A", "B", "C", "D"]);

  // UML Behavioural — sequence family → sequence engine
  for (const t of ["sequence", "timing", "interaction"]) {
    it(`diagramType="${t}" → sequence engine`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "sequence");
      assert.equal(r.diagramTypeMatched, true);
      assert.ok(r.confidence >= 0.9);
    });
  }

  // UML Structural — dagre TB
  for (const t of ["class", "logical", "deployment", "package", "usecase", "use case", "activity"]) {
    it(`diagramType="${t}" → dagre TB`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "dagre");
      assert.equal(r.direction, "TB");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  // UML Structural — dagre LR
  for (const t of ["component", "object", "state", "statechart", "statemachine"]) {
    it(`diagramType="${t}" → dagre LR`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "dagre");
      assert.equal(r.direction, "LR");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  // ArchiMate — component-level views read left→right (see DIAGRAM_TYPE_MAP: TB collapsed
  // every connector into one vertical line on 3–5 element pipelines).
  for (const t of ["archimate", "archimate3", "technology", "application",
      "implementation", "migration", "physical"]) {
    it(`diagramType="${t}" → dagre LR (ArchiMate component-level)`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "dagre");
      assert.equal(r.direction, "LR");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  // ArchiMate — layered strategic views stay top-down, their layering is semantic.
  for (const t of ["business", "motivation", "strategy"]) {
    it(`diagramType="${t}" → dagre TB (ArchiMate strategic)`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "dagre");
      assert.equal(r.direction, "TB");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  // Database / ERD — dagre LR
  for (const t of ["erd", "entity relationship", "entity-relationship", "data model", "database", "schema"]) {
    it(`diagramType="${t}" → dagre LR (ERD)`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "dagre");
      assert.equal(r.direction, "LR");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  // BPMN / process — dagre LR
  for (const t of ["bpmn", "process", "workflow"]) {
    it(`diagramType="${t}" → dagre LR (process)`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "dagre");
      assert.equal(r.direction, "LR");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  it(`diagramType="flowchart" → dagre TB`, () => {
    const r = sel.selectAlgorithm(els, edges, "flowchart");
    assert.equal(r.primaryAlgorithm, "dagre");
    assert.equal(r.direction, "TB");
    assert.equal(r.diagramTypeMatched, true);
  });

  // Network — d3-force
  for (const t of ["network", "infrastructure", "topology"]) {
    it(`diagramType="${t}" → d3-force`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "d3-force");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  // Communication — d3-force
  for (const t of ["communication", "collaboration"]) {
    it(`diagramType="${t}" → d3-force`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "d3-force");
      assert.equal(r.diagramTypeMatched, true);
    });
  }

  // Free-form — planar
  for (const t of ["custom", "free form", "freeform", "whiteboard"]) {
    it(`diagramType="${t}" → planar`, () => {
      const r = sel.selectAlgorithm(els, edges, t);
      assert.equal(r.primaryAlgorithm, "planar");
      assert.equal(r.diagramTypeMatched, true);
    });
  }
});

// ─── AlgorithmSelector — metric heuristics ───────────────────────────────────

describe("AlgorithmSelector — metric heuristics (no diagramType)", () => {
  const sel = new AlgorithmSelector();

  it("DAG chain (sparse, few leaves) → planar (density<0.3, not hierarchical)", () => {
    // 5-node chain: only 1 leaf (E) = 20% — below 30% threshold → not hierarchical
    // density = 4/(5*4) = 0.2 < 0.3 → planar
    const els = makeElements(["A", "B", "C", "D", "E"]);
    const edges = makeChain(["A", "B", "C", "D", "E"]);
    const r = sel.selectAlgorithm(els, edges);
    assert.equal(r.primaryAlgorithm, "planar");
    assert.equal(r.diagramTypeMatched, false);
  });

  it("wide tree (many leaves) → dagre (hierarchical)", () => {
    // root → A, B, C, D: 4 leaves out of 5 = 80% > 30% threshold → hierarchical → dagre
    const els = makeElements(["root", "A", "B", "C", "D"]);
    const edges: DiagramEdge[] = [
      {from:"root",to:"A"},{from:"root",to:"B"},{from:"root",to:"C"},{from:"root",to:"D"},
    ];
    const r = sel.selectAlgorithm(els, edges);
    assert.equal(r.primaryAlgorithm, "dagre");
    assert.equal(r.diagramTypeMatched, false);
  });

  it("dense cyclic graph → d3-force", () => {
    const els = makeElements(["A", "B", "C", "D"]);
    const edges = makeFull(["A", "B", "C", "D"]);
    const r = sel.selectAlgorithm(els, edges);
    assert.equal(r.primaryAlgorithm, "d3-force");
  });

  it("isolated nodes (no edges) → dagre (all nodes are 'leaves' = >30%)", () => {
    // With no edges, leafCount = all 4 nodes = 100% > 30% → isHierarchical=true → dagre
    const els = makeElements(["A", "B", "C", "D"]);
    const r = sel.selectAlgorithm(els, []);
    assert.equal(r.primaryAlgorithm, "dagre");
  });

  it("diagramType casing is normalised", () => {
    const els = makeElements(["A", "B"]);
    const r = sel.selectAlgorithm(els, [], "  Sequence  ");
    assert.equal(r.primaryAlgorithm, "sequence");
    assert.equal(r.diagramTypeMatched, true);
  });
});

// ─── DagreLayoutEngine ───────────────────────────────────────────────────────

describe("DagreLayoutEngine", () => {
  const dagre = new DagreLayoutEngine();

  it("places all nodes", () => {
    const pos = dagre.apply(makeElements(["A","B","C"]), makeChain(["A","B","C"]));
    assert.equal(pos.size, 3);
  });

  it("TB: later layers have larger y", () => {
    const pos = dagre.apply(makeElements(["r","c","l"]), makeChain(["r","c","l"]), { direction: "TB" });
    assert.ok((pos.get("r") as any).y < (pos.get("c") as any).y);
    assert.ok((pos.get("c") as any).y < (pos.get("l") as any).y);
  });

  it("LR: later layers have larger x", () => {
    const pos = dagre.apply(makeElements(["r","c","l"]), makeChain(["r","c","l"]), { direction: "LR" });
    assert.ok((pos.get("r") as any).x < (pos.get("c") as any).x);
    assert.ok((pos.get("c") as any).x < (pos.get("l") as any).x);
  });

  it("BT: later layers have smaller y", () => {
    const pos = dagre.apply(makeElements(["r","c","l"]), makeChain(["r","c","l"]), { direction: "BT" });
    assert.ok((pos.get("r") as any).y > (pos.get("c") as any).y);
  });

  it("RL: later layers have smaller x", () => {
    const pos = dagre.apply(makeElements(["r","c","l"]), makeChain(["r","c","l"]), { direction: "RL" });
    assert.ok((pos.get("r") as any).x > (pos.get("c") as any).x);
  });

  it("nodeSpacing increases spread", () => {
    const els = makeElements(["A","B","C"]);
    const tight = dagre.apply(els, [], { nodeSpacing: 10, direction: "TB" });
    const wide  = dagre.apply(els, [], { nodeSpacing: 200, direction: "TB" });
    const spread = (pos: Map<string,any>) => {
      const xs = [...pos.values()].map((p:any) => p.x).sort((a:number,b:number)=>a-b);
      return xs[xs.length-1]! - xs[0]!;
    };
    assert.ok(spread(wide) > spread(tight));
  });

  it("handles empty elements", () => {
    assert.equal(dagre.apply([], []).size, 0);
  });

  it("handles cyclic graphs without hanging", () => {
    const els = makeElements(["A","B","C"]);
    const edges: DiagramEdge[] = [{from:"A",to:"B"},{from:"B",to:"C"},{from:"C",to:"A"}];
    assert.equal(dagre.apply(els, edges).size, 3);
  });

  it("nodeWidth/nodeHeight are reflected in positions", () => {
    const pos = dagre.apply(makeElements(["X"]), [], { nodeWidth: 200, nodeHeight: 80 });
    assert.equal((pos.get("X") as any).width, 200);
    assert.equal((pos.get("X") as any).height, 80);
  });
});

// ─── D3ForceLayoutEngine ─────────────────────────────────────────────────────

describe("D3ForceLayoutEngine", () => {
  const d3 = new D3ForceLayoutEngine();

  it("places all nodes", () => {
    assert.equal(d3.apply(makeElements(["A","B","C","D"]), makeFull(["A","B","C","D"])).size, 4);
  });

  it("all positions are finite", () => {
    const pos = d3.apply(makeElements(["A","B","C"]), [{from:"A",to:"B"},{from:"B",to:"C"}]);
    for (const [,p] of pos) {
      assert.ok(isFinite((p as any).x));
      assert.ok(isFinite((p as any).y));
    }
  });

  it("nodeSpacing affects spread", () => {
    const els = makeElements(["A","B","C","D","E"]);
    const spread = (pos: Map<string,any>) => {
      const xs = [...pos.values()].map((p:any) => p.x);
      return Math.max(...xs) - Math.min(...xs);
    };
    const tight = d3.apply(els, [], { nodeSpacing: 20 });
    const wide  = d3.apply(els, [], { nodeSpacing: 300 });
    assert.ok(spread(wide) > spread(tight));
  });

  it("handles empty elements", () => { assert.equal(d3.apply([], []).size, 0); });

  it("single node gets a position", () => {
    assert.ok(d3.apply(makeElements(["Solo"]), []).has("Solo"));
  });
});

// ─── PlanarLayoutEngine ──────────────────────────────────────────────────────

describe("PlanarLayoutEngine", () => {
  const planar = new PlanarLayoutEngine();

  it("places all nodes in a grid", () => {
    assert.equal(planar.apply(makeElements(["A","B","C","D","E","F"]), []).size, 6);
  });

  it("LR: 9 nodes → 3 distinct x values (ceil(sqrt(9))=3 cols)", () => {
    const els = makeElements(["A","B","C","D","E","F","G","H","I"]);
    const pos = planar.apply(els, [], { direction: "LR", nodeSpacing: 10 });
    const xs = new Set([...pos.values()].map((p:any) => p.x));
    assert.equal(xs.size, 3);
  });

  it("wider nodeSpacing increases cell gap", () => {
    const els = makeElements(["A","B"]);
    const tight = planar.apply(els, [], { nodeSpacing: 10, direction: "LR" });
    const wide  = planar.apply(els, [], { nodeSpacing: 200, direction: "LR" });
    const xs = (pos: Map<string,any>) => [...pos.values()].map((p:any) => p.x).sort((a:number,b:number)=>a-b);
    const tightXs = xs(tight), wideXs = xs(wide);
    assert.ok(wideXs[1]! - wideXs[0]! > tightXs[1]! - tightXs[0]!);
  });

  it("handles empty elements", () => { assert.equal(planar.apply([], []).size, 0); });
});

// ─── SequenceLayoutEngine ────────────────────────────────────────────────────

describe("SequenceLayoutEngine", () => {
  const seq = new SequenceLayoutEngine();

  // The invariant is that heads share ONE row, not that the row is y=0. The engine now
  // respects the profile margin like every other engine — a diagram flush against the
  // canvas edge was never right, it just happened to be what the old constant produced.
  it("all lifeline heads sit on the same row", () => {
    const els = makeElements(["Alice","Bob","Charlie"]);
    const pos = seq.apply(els, [{from:"Alice",to:"Bob"},{from:"Bob",to:"Charlie"}]);
    const ys = new Set([...pos.values()].map((p:any) => p.y));
    assert.equal(ys.size, 1, "heads must be level with each other");
    assert.ok([...ys][0]! >= 0);
  });

  it("lifelines have distinct x values", () => {
    const pos = seq.apply(makeElements(["Alice","Bob","Charlie"]), [{from:"Alice",to:"Bob"}]);
    const xs = new Set([...pos.values()].map((p:any) => p.x));
    assert.equal(xs.size, 3);
  });

  it("first message sender is leftmost", () => {
    // Bob is first in array but Alice sends first message
    const els = makeElements(["Bob","Alice","Charlie"]);
    const edges: DiagramEdge[] = [{from:"Alice",to:"Bob"},{from:"Bob",to:"Charlie"}];
    const pos = seq.apply(els, edges);
    const ax = (pos.get("Alice") as any).x;
    const bx = (pos.get("Bob") as any).x;
    const cx = (pos.get("Charlie") as any).x;
    assert.ok(ax < bx && bx < cx);
  });

  it("nodeSpacing controls horizontal gap", () => {
    const els = makeElements(["A","B","C"]);
    const edges: DiagramEdge[] = [{from:"A",to:"B"},{from:"B",to:"C"}];
    const tight = seq.apply(els, edges, { nodeSpacing: 10, nodeWidth: 100 });
    const wide  = seq.apply(els, edges, { nodeSpacing: 300, nodeWidth: 100 });
    const gap = (pos: Map<string,any>, a: string, b: string) =>
      Math.abs((pos.get(b) as any).x - (pos.get(a) as any).x);
    assert.ok(gap(wide,"A","B") > gap(tight,"A","B"));
  });

  it("a single lifeline still starts inside the margin", () => {
    const pos = seq.apply(makeElements(["Solo"]), []);
    const p = pos.get("Solo") as any;
    assert.ok(p.x > 0 && p.y > 0, "one participant is still a diagram, not a corner");
    assert.equal(p.x, p.y, "both axes start at the same margin");
  });

  it("handles empty elements", () => { assert.equal(seq.apply([], []).size, 0); });

  it("no-edge lifelines preserve original array order", () => {
    const pos = seq.apply(makeElements(["A","B","C"]), []);
    const [ax,bx,cx] = ["A","B","C"].map(id => (pos.get(id) as any).x);
    assert.ok(ax < bx! && bx! < cx!);
  });

  // nodeWidth/nodeHeight are deliberately NOT honoured any more: a head is sized to the
  // participant name it has to show, which is the whole point of the rewrite. A fixed 120
  // put "Správa vstupných kariet (Access card management)" outside its own box.
  it("head width is derived from the label, not from a caller constant", () => {
    const pos = seq.apply(
      [{ id: "short", label: "HR", type: "Element" },
       { id: "long", label: "Správa vstupných kariet (Access card management)", type: "Element" }],
      [], { nodeWidth: 150, nodeHeight: 70 }
    );
    const short = pos.get("short") as any;
    const long = pos.get("long") as any;
    assert.ok(long.width > short.width, "a longer participant name needs a wider head");
    for (const [, p] of pos) {
      assert.ok((p as any).width > 0 && (p as any).height > 0);
    }
  });

  it("head width is capped so one long name cannot stretch the page", () => {
    const pos = seq.apply(
      [{ id: "huge", label: "x".repeat(400), type: "Element" }], []
    );
    assert.ok((pos.get("huge") as any).width <= DEFAULT_SEQUENCE_RULES.maxHeadWidth);
  });

  it("the page grows with the number of messages", () => {
    const els = makeElements(["A","B"]);
    const few = seq.layout(els, [{from:"A",to:"B"}]);
    const many = seq.layout(els, Array.from({ length: 12 }, () => ({ from: "A", to: "B" })));
    assert.ok(many.extent.height > few.extent.height,
      "a 12-message interaction needs a deeper canvas than a 1-message one");
  });

  it("every message gets its own row, in scenario order", () => {
    const els = makeElements(["A","B"]);
    // Includes a self-message: skipping those would renumber everything after a step the
    // actor performs alone.
    const edges: DiagramEdge[] = [
      {from:"A",to:"B"}, {from:"B",to:"A"}, {from:"A",to:"A"}, {from:"A",to:"B"},
    ];
    const { messageY } = seq.layout(els, edges);
    assert.equal(messageY.size, edges.length, "one row per message, self-messages included");
    const rows = [...messageY.values()];
    for (let i = 1; i < rows.length; i++) {
      assert.ok(rows[i]! > rows[i - 1]!, `message ${i + 1} must sit below message ${i}`);
    }
  });
});

// ─── Integration: selector → correct engine → all nodes placed ───────────────

describe("Integration: selector → engine → all nodes placed", () => {
  const selector = new AlgorithmSelector();
  const engines = {
    dagre:      new DagreLayoutEngine(),
    "d3-force": new D3ForceLayoutEngine(),
    planar:     new PlanarLayoutEngine(),
    sequence:   new SequenceLayoutEngine(),
  };

  const scenarios: Array<{ type: string; nodes: string[]; edges: DiagramEdge[] }> = [
    {
      type: "sequence",
      nodes: ["User","Frontend","Backend","DB"],
      edges: [
        {from:"User",to:"Frontend",label:"click"},
        {from:"Frontend",to:"Backend",label:"API call"},
        {from:"Backend",to:"DB",label:"query"},
      ],
    },
    {
      type: "timing",
      nodes: ["Sensor","Controller","Actuator"],
      edges: [{from:"Sensor",to:"Controller"},{from:"Controller",to:"Actuator"}],
    },
    {
      type: "class",
      nodes: ["Animal","Dog","Cat"],
      edges: [{from:"Dog",to:"Animal"},{from:"Cat",to:"Animal"}],
    },
    {
      type: "archimate",
      nodes: ["AppService","TechService","BusinessProcess"],
      edges: [{from:"BusinessProcess",to:"AppService"},{from:"AppService",to:"TechService"}],
    },
    {
      type: "technology",
      nodes: ["Server","OS","Container"],
      edges: makeChain(["Server","OS","Container"]),
    },
    {
      type: "application",
      nodes: ["UI","Service","DB"],
      edges: makeChain(["UI","Service","DB"]),
    },
    {
      type: "erd",
      nodes: ["Customer","Order","Product"],
      edges: [{from:"Customer",to:"Order"},{from:"Order",to:"Product"}],
    },
    {
      type: "database",
      nodes: ["TableA","TableB","TableC"],
      edges: [{from:"TableA",to:"TableB"},{from:"TableB",to:"TableC"}],
    },
    {
      type: "bpmn",
      nodes: ["Start","Task1","Gateway","Task2","End"],
      edges: makeChain(["Start","Task1","Gateway","Task2","End"]),
    },
    {
      type: "workflow",
      nodes: ["Init","Step1","Step2","Done"],
      edges: makeChain(["Init","Step1","Step2","Done"]),
    },
    {
      type: "network",
      nodes: ["Router","Switch1","Switch2","PC1","PC2"],
      edges: [
        {from:"Router",to:"Switch1"},{from:"Router",to:"Switch2"},
        {from:"Switch1",to:"PC1"},{from:"Switch2",to:"PC2"},
      ],
    },
    {
      type: "infrastructure",
      nodes: ["LB","Web1","Web2","DB"],
      edges: [{from:"LB",to:"Web1"},{from:"LB",to:"Web2"},{from:"Web1",to:"DB"},{from:"Web2",to:"DB"}],
    },
    {
      type: "state",
      nodes: ["Idle","Processing","Done","Error"],
      edges: [
        {from:"Idle",to:"Processing"},{from:"Processing",to:"Done"},
        {from:"Processing",to:"Error"},{from:"Error",to:"Idle"},
      ],
    },
    {
      type: "activity",
      nodes: ["Start","Validate","Process","Notify","End"],
      edges: makeChain(["Start","Validate","Process","Notify","End"]),
    },
    {
      type: "component",
      nodes: ["UI","API","Service","Repository"],
      edges: makeChain(["UI","API","Service","Repository"]),
    },
    {
      type: "deployment",
      nodes: ["WebServer","AppServer","DBServer"],
      edges: makeChain(["WebServer","AppServer","DBServer"]),
    },
    {
      type: "usecase",
      nodes: ["Actor","Login","Checkout","Search"],
      edges: [{from:"Actor",to:"Login"},{from:"Actor",to:"Checkout"},{from:"Actor",to:"Search"}],
    },
    {
      type: "communication",
      nodes: ["A","B","C","D"],
      edges: makeFull(["A","B","C","D"]).slice(0,6),
    },
    {
      type: "custom",
      nodes: ["X","Y","Z"],
      edges: [],
    },
  ];

  for (const s of scenarios) {
    it(`${s.type}: selector matched + all ${s.nodes.length} nodes placed with finite coords`, () => {
      const els = makeElements(s.nodes);
      const result = selector.selectAlgorithm(els, s.edges, s.type);
      assert.equal(result.diagramTypeMatched, true, `diagramType="${s.type}" should be matched`);

      const engine = engines[result.primaryAlgorithm as keyof typeof engines];
      assert.ok(engine, `engine "${result.primaryAlgorithm}" should exist`);

      const pos = engine.apply(els, s.edges, { nodeSpacing: 80, direction: result.direction });

      assert.equal(pos.size, s.nodes.length, `all ${s.nodes.length} nodes should be placed`);
      for (const node of s.nodes) {
        const p = pos.get(node) as any;
        assert.ok(p, `node "${node}" missing from positions`);
        assert.ok(isFinite(p.x), `node "${node}" x=${p.x} is not finite`);
        assert.ok(isFinite(p.y), `node "${node}" y=${p.y} is not finite`);
        assert.ok(p.width > 0, `node "${node}" width=${p.width} must be > 0`);
        assert.ok(p.height > 0, `node "${node}" height=${p.height} must be > 0`);
      }
    });
  }
});

describe("flows with a loop back", () => {
  const els = ["start", "submitted", "review", "approved", "end"].map(id => ({ id, type: "State" }));
  const edges = [
    { from: "start", to: "submitted" }, { from: "submitted", to: "review" },
    { from: "review", to: "submitted" },                       // back edge
    { from: "review", to: "approved" }, { from: "approved", to: "end" },
  ];

  it("the selector keeps a state machine layered despite the cycle", () => {
    const r = new AlgorithmSelector().selectAlgorithm(els as any, edges, "statechart");
    assert.equal(r.primaryAlgorithm, "dagre");
  });

  it("dagre layers it start → end top-down, the back edge ignored for layering", () => {
    const pos = new DagreLayoutEngine().apply(els as any, edges, { direction: "TB", nodeSpacing: 50 });
    const y = (id: string) => pos.get(id)!.y;
    assert.ok(y("start") < y("submitted") && y("submitted") < y("review") && y("review") < y("approved") && y("approved") < y("end"));
  });

  it("withoutBackEdges drops exactly the edge that closes the cycle", () => {
    const kept = withoutBackEdges(els as any, edges);
    assert.deepEqual(kept.map(e => `${e.from}->${e.to}`).sort(),
      ["approved->end", "review->approved", "start->submitted", "submitted->review"]);
  });
});
