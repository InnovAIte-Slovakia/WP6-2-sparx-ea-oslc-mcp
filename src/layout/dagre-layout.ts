import { DiagramEdge, DiagramElement } from "../types/diagram.js";

export interface LayoutOptions {
  nodeSpacing?: number;
  direction?: "TB" | "BT" | "LR" | "RL";
  nodeWidth?: number;
  nodeHeight?: number;
}

/**
 * Layered directed-graph layout (Sugiyama-style, simplified).
 *
 * Performs topological sort → assigns layers → places nodes with
 * configurable direction and spacing.
 *
 * direction TB (default) — layers go top→bottom, nodes spread left→right
 * direction LR           — layers go left→right, nodes spread top→bottom
 * direction BT           — layers go bottom→top
 * direction RL           — layers go right→left
 */
export class DagreLayoutEngine {
  apply(
    elements: DiagramElement[],
    edges: DiagramEdge[],
    options: LayoutOptions = {}
  ): Map<string, any> {
    const {
      nodeSpacing = 150,
      direction = "TB",
      nodeWidth = 120,
      nodeHeight = 60
    } = options;

    const positions = new Map<string, any>();
    if (elements.length === 0) return positions;

    // ── Build adjacency + in-degree ──────────────────────────────────────────
    const outEdges = new Map<string, string[]>();
    const inDegree  = new Map<string, number>();
    // ── Break cycles before layering ──────────────────────────────────────────
    // A loop back ("return for completion") would otherwise stall Kahn's algorithm and
    // hand the whole cycle to the undirected BFS fallback, which ignores direction —
    // measured live: a state machine came out with its initial state at the BOTTOM and
    // its final state at the top. A DFS from the sources marks each edge that closes a
    // cycle as a back edge; layering ignores those (they are still drawn).
    const layeringEdges = withoutBackEdges(elements, edges);
    elements.forEach(el => { outEdges.set(el.id, []); inDegree.set(el.id, 0); });
    for (const e of layeringEdges) {
      outEdges.get(e.from)?.push(e.to);
      inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    }

    // ── Kahn's algorithm — topological layer assignment ──────────────────────
    const layer = new Map<string, number>();
    const queue: string[] = [];
    // Roots must be recorded at layer 0 here. Assigning a layer only to CHILDREN leaves
    // every root absent from `layer`, the orphan pass below then mistakes it for an
    // unreachable node and pushes it past the deepest layer — inverting the whole graph
    // (a chain r→c→l came out as c, l, r).
    inDegree.forEach((deg, id) => {
      if (deg === 0) {
        queue.push(id);
        layer.set(id, 0);
      }
    });

    while (queue.length > 0) {
      const node = queue.shift()!;
      const currentLayer = layer.get(node) ?? 0;
      for (const child of (outEdges.get(node) ?? [])) {
        const childLayer = Math.max(layer.get(child) ?? 0, currentLayer + 1);
        layer.set(child, childLayer);
        const newDeg = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, newDeg);
        if (newDeg === 0) queue.push(child);
      }
    }

    // ── BFS fallback for orphans ────────────────────────────────────────────
    // Kahn's stalls when graph has cycles or bidirectional edges — remaining
    // nodes would collapse into layer 0 and render as a flat stack/line.
    // Treat edges as undirected and BFS from the first unassigned node so
    // orphans still get distinct layers based on graph distance.
    const orphans = elements.filter(el => !layer.has(el.id));
    if (orphans.length > 0) {
      const undirected = new Map<string, Set<string>>();
      elements.forEach(el => undirected.set(el.id, new Set()));
      for (const e of edges) {
        undirected.get(e.from)?.add(e.to);
        undirected.get(e.to)?.add(e.from);
      }

      const maxExistingLayer = Array.from(layer.values()).reduce(
        (acc, v) => Math.max(acc, v),
        -1,
      );
      let nextBase = maxExistingLayer + 1;

      const visited = new Set<string>(layer.keys());
      for (const seed of orphans) {
        if (visited.has(seed.id)) continue;
        const bfs: Array<[string, number]> = [[seed.id, 0]];
        visited.add(seed.id);
        layer.set(seed.id, nextBase);
        while (bfs.length > 0) {
          const [node, depth] = bfs.shift()!;
          for (const neighbour of undirected.get(node) ?? []) {
            if (visited.has(neighbour)) continue;
            visited.add(neighbour);
            layer.set(neighbour, nextBase + depth + 1);
            bfs.push([neighbour, depth + 1]);
          }
        }
        nextBase =
          Array.from(layer.values()).reduce((acc, v) => Math.max(acc, v), -1) + 1;
      }
    }

    // Last-resort: isolated nodes with no edges at all.
    elements.forEach(el => { if (!layer.has(el.id)) layer.set(el.id, 0); });

    // ── Group by layer ───────────────────────────────────────────────────────
    const byLayer = new Map<number, string[]>();
    layer.forEach((l, id) => {
      if (!byLayer.has(l)) byLayer.set(l, []);
      byLayer.get(l)!.push(id);
    });

    const layerCount = Math.max(...Array.from(byLayer.keys())) + 1;
    const maxNodesInLayer = Math.max(...Array.from(byLayer.values()).map(v => v.length));

    const layerGap  = nodeSpacing + (direction === "TB" || direction === "BT" ? nodeHeight : nodeWidth);
    const nodeGap   = nodeSpacing + (direction === "TB" || direction === "BT" ? nodeWidth  : nodeHeight);

    // ── Anti-overlap stagger ─────────────────────────────────────────────────
    // Dagre keeps nodes within a layer centred on the same cross-axis. When
    // EVERY layer in the graph holds a single node (pure linear chain),
    // adjacent nodes share the same cross coordinate and their connectors
    // collapse into one line.
    //
    // Zig-zag only triggers when the whole graph is a linear chain — in trees
    // (some multi-node layers) staggering would break parent-child vertical
    // alignment. In trees the siblings already spread along the cross axis,
    // so no anti-overlap help is needed.
    //
    // Stagger magnitude is direction-aware: for LR/RL the cross axis is Y, so
    // we stagger by node HEIGHT plus spacing; for TB/BT the cross axis is X,
    // so we stagger by node WIDTH plus spacing.
    const isVertical = direction === "TB" || direction === "BT";
    const crossStagger =
      (isVertical ? nodeWidth : nodeHeight) + Math.round(nodeSpacing * 0.6);
    const isLinearChain =
      layerCount >= 3 &&
      Array.from(byLayer.values()).every(nodes => nodes.length === 1);

    // ── Place nodes ──────────────────────────────────────────────────────────
    byLayer.forEach((nodeIds, l) => {
      const mainAxis   = l * layerGap;
      const crossTotal = (nodeIds.length - 1) * nodeGap;
      const crossStart = -crossTotal / 2 + (maxNodesInLayer * nodeGap) / 2;

      nodeIds.forEach((id, i) => {
        let crossAxis = crossStart + i * nodeGap;

        // Odd layer in a pure linear chain → offset so connectors go diagonal.
        if (isLinearChain && l % 2 === 1) {
          crossAxis += crossStagger;
        }

        let x: number, y: number;
        switch (direction) {
          case "LR": x = mainAxis;              y = crossAxis;              break;
          case "RL": x = (layerCount-1-l)*layerGap; y = crossAxis;         break;
          case "BT": x = crossAxis; y = (layerCount-1-l)*layerGap;         break;
          default:   x = crossAxis; y = mainAxis;                           break; // TB
        }

        positions.set(id, { x: Math.round(x), y: Math.round(y), width: nodeWidth, height: nodeHeight });
      });
    });

    // ── Normalize to top-left ──────────────────────────────────────────────
    // Shift layout so its top-left corner sits at (pad, pad). EA's diagram
    // canvas grows rightward/downward from (0,0), so placing origin near the
    // top-left keeps the diagram in view without centring logic (EA users
    // scroll right/down if the diagram is large).
    let minX = Infinity, minY = Infinity;
    positions.forEach(p => {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
    });
    const pad = Math.round(nodeSpacing / 2);
    positions.forEach((p, id) => {
      positions.set(id, { ...p, x: p.x - minX + pad, y: p.y - minY + pad });
    });

    return positions;
  }
}

/**
 * The edges minus those that close a cycle, found by a DFS from the sources (in-degree 0,
 * in element order) and then from anything not yet reached. An edge into a node still on
 * the DFS stack is a back edge. Deterministic for a given element/edge order.
 */
export function withoutBackEdges(elements: DiagramElement[], edges: DiagramEdge[]): DiagramEdge[] {
  const out = new Map<string, string[]>(elements.map(el => [el.id, []]));
  const inDeg = new Map<string, number>(elements.map(el => [el.id, 0]));
  for (const e of edges) {
    if (!out.has(e.from) || !out.has(e.to)) continue;
    out.get(e.from)!.push(e.to);
    inDeg.set(e.to, inDeg.get(e.to)! + 1);
  }
  const state = new Map<string, 1 | 2>();
  const back = new Set<string>();
  const visit = (start: string) => {
    // Iterative DFS: a long chain must not exhaust the call stack.
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, 1);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const targets = out.get(top.id)!;
      if (top.next < targets.length) {
        const m = targets[top.next++]!;
        const s = state.get(m);
        if (s === 1) back.add(`${top.id}->${m}`);
        else if (s === undefined) { state.set(m, 1); stack.push({ id: m, next: 0 }); }
      } else {
        state.set(top.id, 2);
        stack.pop();
      }
    }
  };
  for (const el of elements) if (inDeg.get(el.id) === 0 && !state.has(el.id)) visit(el.id);
  for (const el of elements) if (!state.has(el.id)) visit(el.id);
  return edges.filter(e => !back.has(`${e.from}->${e.to}`));
}
