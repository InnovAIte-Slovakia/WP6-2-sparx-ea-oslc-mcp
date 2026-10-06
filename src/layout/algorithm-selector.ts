import { DiagramEdge, DiagramElement, GraphMetrics } from "../types/diagram.js";

// All algorithm identifiers that layout engines support
export type EngineAlgorithm = "dagre" | "d3-force" | "planar" | "sequence";

/** Diagram types that read as a flow from a start: kept layered even when they loop back. */
const FLOW_TYPES = new Set([
  "activity", "state", "statechart", "state machine", "statemachine",
  "bpmn", "process", "flowchart",
]);

export interface AlgorithmSelection {
  primaryAlgorithm: EngineAlgorithm;
  direction: "TB" | "LR" | "BT" | "RL";
  alternatives: Array<{ algorithm: EngineAlgorithm; score: number }>;
  metrics: GraphMetrics;
  confidence: number;
  diagramTypeMatched: boolean;
}

/**
 * Diagram-type → { engine, direction } lookup table.
 *
 * Keys are lower-cased EA diagram type strings (as returned by
 * normalizeDiagramType / diagramType field).  The lookup is done before
 * any graph-metric analysis so diagram semantics always win.
 *
 * Diagram families:
 *   UML structural   : class, component, deployment, package, object
 *   UML behavioural  : sequence, communication, timing, activity, state, usecase, interaction
 *   ArchiMate        : archimate, technology, application (arch), business, motivation, strategy,
 *                      implementation, migration, physical
 *   Database / ERD   : erd, entity relationship, data model, database
 *   Process / BPMN   : bpmn, flowchart, process, workflow
 *   Network / infra  : network, infrastructure
 *   Free-form        : custom, free form, whiteboard
 */
const DIAGRAM_TYPE_MAP: Record<string, { engine: EngineAlgorithm; direction: "TB" | "LR" | "BT" | "RL" }> = {
  // ── UML Structural ──────────────────────────────────────────────────────────
  "class":                  { engine: "dagre",    direction: "TB" },
  "logical":                { engine: "dagre",    direction: "TB" },
  "class diagram":          { engine: "dagre",    direction: "TB" },
  "object":                 { engine: "dagre",    direction: "LR" },
  "component":              { engine: "dagre",    direction: "LR" },
  "composite structure":    { engine: "dagre",    direction: "LR" },
  "deployment":             { engine: "dagre",    direction: "TB" },
  "package":                { engine: "dagre",    direction: "TB" },

  // ── UML Behavioural ─────────────────────────────────────────────────────────
  "sequence":               { engine: "sequence", direction: "LR" },  // lifelines horizontal
  "timing":                 { engine: "sequence", direction: "LR" },  // same as sequence
  "communication":          { engine: "d3-force", direction: "LR" },  // network of objects
  "collaboration":          { engine: "d3-force", direction: "LR" },
  "interaction":            { engine: "sequence", direction: "LR" },
  "interaction overview":   { engine: "dagre",    direction: "TB" },
  "activity":               { engine: "dagre",    direction: "TB" },
  "state":                  { engine: "dagre",    direction: "LR" },
  "statechart":             { engine: "dagre",    direction: "LR" },
  "state machine":          { engine: "dagre",    direction: "LR" },
  "statemachine":           { engine: "dagre",    direction: "LR" },
  "usecase":                { engine: "dagre",    direction: "TB" },
  "use case":               { engine: "dagre",    direction: "TB" },
  "use-case":               { engine: "dagre",    direction: "TB" },
  "protocol":               { engine: "dagre",    direction: "LR" },

  // ── ArchiMate ───────────────────────────────────────────────────────────────
  // Component-level views (application, technology) use LR — pipelines read
  // naturally left→right and neighbouring layers avoid overlapping flow
  // connectors when elements share the same X axis (seen with TB on 3–5
  // element pipelines where every connector collapses into one vertical line).
  // Layered strategic views (business, motivation, strategy) stay TB because
  // their semantic layering is top-down.
  "archimate":              { engine: "dagre",    direction: "LR" },
  "archimate3":             { engine: "dagre",    direction: "LR" },
  "technology":             { engine: "dagre",    direction: "LR" },
  "application":            { engine: "dagre",    direction: "LR" },
  "business":               { engine: "dagre",    direction: "TB" },
  "motivation":             { engine: "dagre",    direction: "TB" },
  "strategy":               { engine: "dagre",    direction: "TB" },
  "implementation":         { engine: "dagre",    direction: "LR" },
  "migration":              { engine: "dagre",    direction: "LR" },
  "physical":               { engine: "dagre",    direction: "LR" },
  "full":                   { engine: "dagre",    direction: "TB" },

  // ── Database / ERD ──────────────────────────────────────────────────────────
  "erd":                    { engine: "dagre",    direction: "LR" },
  "entity relationship":    { engine: "dagre",    direction: "LR" },
  "entity-relationship":    { engine: "dagre",    direction: "LR" },
  "data model":             { engine: "dagre",    direction: "LR" },
  "database":               { engine: "dagre",    direction: "LR" },
  "schema":                 { engine: "dagre",    direction: "LR" },

  // ── Process / BPMN / Flowchart ───────────────────────────────────────────────
  "bpmn":                   { engine: "dagre",    direction: "LR" },
  "flowchart":              { engine: "dagre",    direction: "TB" },
  "process":                { engine: "dagre",    direction: "LR" },
  "workflow":               { engine: "dagre",    direction: "LR" },
  "value stream":           { engine: "dagre",    direction: "LR" },

  // ── Network / Infrastructure ─────────────────────────────────────────────────
  "network":                { engine: "d3-force", direction: "LR" },
  "infrastructure":         { engine: "d3-force", direction: "LR" },
  "topology":               { engine: "d3-force", direction: "LR" },

  // ── Free-form ────────────────────────────────────────────────────────────────
  "custom":                 { engine: "planar",   direction: "TB" },
  "free form":              { engine: "planar",   direction: "TB" },
  "freeform":               { engine: "planar",   direction: "TB" },
  "whiteboard":             { engine: "planar",   direction: "TB" },
};

/**
 * Intelligent Algorithm Selector.
 *
 * Priority:
 *   1. diagramType lookup (semantic, always wins when matched)
 *   2. Graph-metric heuristics (structural analysis fallback)
 */
export class AlgorithmSelector {
  selectAlgorithm(
    elements: DiagramElement[],
    edges: DiagramEdge[],
    diagramType?: string
  ): AlgorithmSelection {
    const metrics = this.analyzeGraph(elements, edges);
    const maxOutDegree = this.computeMaxOutDegree(elements, edges);

    // ── 1. Diagram-type lookup ─────────────────────────────────────────────────
    const key = diagramType?.trim().toLowerCase();
    const typeEntry = key ? DIAGRAM_TYPE_MAP[key] : undefined;

    if (typeEntry) {
      // Refine based on graph structure:
      //   - Cycles or high density → mesh (d3-force), regardless of type hint.
      //     Fan-out / fan-in patterns are visually clearer in a force layout.
      //   - Branching DAG (some node has out-degree ≥ 2) → tree: force TB so
      //     the hierarchy reads top-down with branches fanning sideways.
      //   - Linear chain (max out-deg ≤ 1) → keep the type hint's direction;
      //     dagre's zig-zag will break overlapping connectors.
      //
      // Sequence diagrams stay with their dedicated engine regardless — they
      // are laid out as lifelines, not as a DAG.
      let engine = typeEntry.engine;
      let direction = typeEntry.direction;

      if (engine !== "sequence") {
        if (FLOW_TYPES.has(key!) && metrics.hasCycles) {
          // A flow (activity, state machine, process) keeps its layered reading order even
          // with a loop back: dagre breaks the cycle and the flow still runs start → end.
          // A force layout put the initial state at the bottom — measured live.
          engine = "dagre";
        } else if (metrics.hasCycles || metrics.density > 0.3) {
          engine = "d3-force";
          direction = "LR";
        } else if (maxOutDegree >= 2) {
          engine = "dagre";
          direction = "TB";
        }
      }

      return {
        primaryAlgorithm: engine,
        direction,
        alternatives: this.buildAlternatives(engine, metrics),
        metrics,
        confidence: 0.95,
        diagramTypeMatched: true,
      };
    }

    // ── 2. Graph-metric heuristics ────────────────────────────────────────────
    const isHierarchical = this.isHierarchical(elements, edges);
    const density = metrics.density;

    let primaryAlgorithm: EngineAlgorithm;
    let direction: "TB" | "LR" | "BT" | "RL";
    let score: number;

    if (metrics.hasCycles || density > 0.3) {
      // Mesh / cyclic graph → force-directed spreads nodes organically.
      primaryAlgorithm = "d3-force";
      direction = "LR";
      score = 75;
    } else if (maxOutDegree >= 2) {
      // DAG with fan-out → tree-like top-down layout.
      primaryAlgorithm = "dagre";
      direction = "TB";
      score = 90;
    } else if (isHierarchical) {
      primaryAlgorithm = "dagre";
      direction = "TB";
      score = 90;
    } else {
      // Linear or sparse → planar grid as safe default.
      primaryAlgorithm = "planar";
      direction = "TB";
      score = 65;
    }

    return {
      primaryAlgorithm,
      direction,
      alternatives: this.buildAlternatives(primaryAlgorithm, metrics),
      metrics,
      confidence: Math.min(1, score / 100),
      diagramTypeMatched: false,
    };
  }

  private buildAlternatives(
    primary: EngineAlgorithm,
    metrics: GraphMetrics
  ): Array<{ algorithm: EngineAlgorithm; score: number }> {
    const all: Array<{ algorithm: EngineAlgorithm; score: number }> = [
      { algorithm: "dagre",    score: metrics.isDAG ? 80 : 50 },
      { algorithm: "d3-force", score: metrics.hasCycles ? 75 : 45 },
      { algorithm: "planar",   score: metrics.density < 0.15 ? 60 : 30 },
      { algorithm: "sequence", score: 20 },
    ];
    return all.filter(a => a.algorithm !== primary).sort((a, b) => b.score - a.score);
  }

  private analyzeGraph(elements: DiagramElement[], edges: DiagramEdge[]): GraphMetrics {
    const nodeCount = elements.length;
    const edgeCount = edges.length;
    const maxPossible = nodeCount > 1 ? nodeCount * (nodeCount - 1) : 1;
    const density = edgeCount / maxPossible;
    const hasCycles = this.hasCycles(elements, edges);
    return {
      nodeCount,
      edgeCount,
      density,
      isDAG: !hasCycles,
      averageDegree: edgeCount / Math.max(nodeCount, 1),
      hasCycles,
    };
  }

  private isHierarchical(elements: DiagramElement[], edges: DiagramEdge[]): boolean {
    if (elements.length === 0) return false;
    const hasOutgoing = new Set(edges.map(e => e.from));
    const leafCount = elements.filter(el => !hasOutgoing.has(el.id)).length;
    return leafCount > elements.length * 0.3;
  }

  /**
   * Highest outgoing-edge count of any single node. When ≥ 2 the graph has
   * fan-out (a node triggers/serves/assigns multiple downstream elements),
   * which rules out a linear-chain layout and calls for tree (DAG) or
   * mesh (cyclic) engines.
   */
  private computeMaxOutDegree(elements: DiagramElement[], edges: DiagramEdge[]): number {
    if (elements.length === 0) return 0;
    const outDegree = new Map<string, number>();
    elements.forEach(el => outDegree.set(el.id, 0));
    for (const e of edges) {
      outDegree.set(e.from, (outDegree.get(e.from) ?? 0) + 1);
    }
    let max = 0;
    outDegree.forEach(v => { if (v > max) max = v; });
    return max;
  }

  private hasCycles(elements: DiagramElement[], edges: DiagramEdge[]): boolean {
    const graph = new Map<string, string[]>();
    elements.forEach(el => graph.set(el.id, []));
    edges.forEach(edge => graph.get(edge.from)?.push(edge.to));
    const visited = new Set<string>();
    const recursionStack = new Set<string>();
    const dfs = (node: string): boolean => {
      visited.add(node);
      recursionStack.add(node);
      for (const neighbor of graph.get(node) ?? []) {
        if (!visited.has(neighbor)) {
          if (dfs(neighbor)) return true;
        } else if (recursionStack.has(neighbor)) {
          return true;
        }
      }
      recursionStack.delete(node);
      return false;
    };
    for (const el of elements) {
      if (!visited.has(el.id) && dfs(el.id)) return true;
    }
    return false;
  }
}
