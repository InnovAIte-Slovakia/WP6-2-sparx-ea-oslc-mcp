/**
 * Which engine and direction a diagram type starts from is layout policy (LAYOUT_ENGINE_POLICY:
 * diagramTypeLayouts, flowDiagramTypes); the selector only reads it.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AlgorithmSelector } from "../algorithm-selector.js";
import { ENGINE_POLICY_DEFAULTS, policyProblems, resetEnginePolicy, setEnginePolicy } from "../engine-policy.js";
import type { DiagramEdge, DiagramElement } from "../../types/diagram.js";

const chain = (n: number): { elements: DiagramElement[]; edges: DiagramEdge[] } => ({
  elements: Array.from({ length: n }, (_, i) => ({ id: `e${i}`, type: "Class" })),
  edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `e${i}`, to: `e${i + 1}` })),
});
const loop = (n: number) => {
  const { elements, edges } = chain(n);
  return { elements, edges: [...edges, { from: `e${n - 1}`, to: "e0" }] };
};
const select = (graph: { elements: DiagramElement[]; edges: DiagramEdge[] }, type?: string) =>
  new AlgorithmSelector().selectAlgorithm(graph.elements, graph.edges, type);

describe("diagram type layouts from the policy", () => {
  afterEach(resetEnginePolicy);

  it("starts from the seed's engine and direction for a type, in any case", () => {
    const selection = select(chain(4), "Sequence");
    assert.equal(selection.primaryAlgorithm, "sequence");
    assert.equal(selection.direction, "LR");
    assert.equal(selection.diagramTypeMatched, true);
    assert.equal(select(chain(4), "  ArchiMate ").direction, "LR");
  });

  it("falls back to graph metrics for a type the policy does not name", () => {
    assert.equal(select(chain(4), "Unheard Of").diagramTypeMatched, false);
  });

  it("keeps a flow type layered when it loops back, and lets the policy say which types are flows", () => {
    assert.equal(select(loop(4), "Activity").primaryAlgorithm, "dagre");
    setEnginePolicy({ flowDiagramTypes: [] });
    assert.equal(select(loop(4), "Activity").primaryAlgorithm, "d3-force");
  });

  it("takes a type the knowledge base adds, and keeps the seed's other types", () => {
    setEnginePolicy({ diagramTypeLayouts: { "c4 container": { engine: "planar", direction: "TB" } } });
    assert.equal(select(chain(6), "C4 Container").primaryAlgorithm, "planar");
    assert.equal(select(chain(3), "Sequence").primaryAlgorithm, "sequence");
  });

  it("names a malformed entry", () => {
    assert.deepEqual(policyProblems(ENGINE_POLICY_DEFAULTS), []);
    assert.deepEqual(policyProblems({
      diagramTypeLayouts: { Class: { engine: "dagre", direction: "TB" }, x: { engine: "elk" as never, direction: "TB" } },
      flowDiagramTypes: "activity" as never,
    }), [
      'diagramTypeLayouts."Class" must be a lower-case diagram type',
      'diagramTypeLayouts."x" needs engine dagre|d3-force|planar|sequence and direction TB|LR|BT|RL',
      "flowDiagramTypes must be a list of diagram types",
    ]);
  });
});
