import { DiagramEdge, DiagramElement } from "../types/diagram.js";
import { LayoutOptions } from "./dagre-layout.js";

/**
 * Force-directed layout — Fruchterman-Reingold simulation.
 * Repels all node pairs, attracts connected pairs, iterates until stable.
 */
export class D3ForceLayoutEngine {
  apply(
    elements: DiagramElement[],
    edges: DiagramEdge[],
    options: LayoutOptions = {}
  ): Map<string, any> {
    const {
      nodeSpacing = 150,
      nodeWidth = 120,
      nodeHeight = 60
    } = options;

    const positions = new Map<string, any>();
    if (elements.length === 0) return positions;

    // Initialise positions on a circle to avoid degenerate start
    const radius = Math.max(150, elements.length * nodeSpacing / (2 * Math.PI));
    const pos: Map<string, { x: number; y: number }> = new Map();
    elements.forEach((el, i) => {
      const angle = (i / elements.length) * 2 * Math.PI;
      pos.set(el.id, { x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
    });

    const k    = Math.sqrt((radius * 2 * radius * 2) / Math.max(elements.length, 1));
    const iters = Math.min(100, 30 + elements.length * 5);
    let temp = radius / 2;
    const cooling = temp / iters;

    for (let iter = 0; iter < iters; iter++) {
      const disp: Map<string, { dx: number; dy: number }> = new Map();
      elements.forEach(el => disp.set(el.id, { dx: 0, dy: 0 }));

      // Repulsion between all pairs
      for (let i = 0; i < elements.length; i++) {
        for (let j = i + 1; j < elements.length; j++) {
          const u = elements[i]!, v = elements[j]!;
          const pu = pos.get(u.id)!, pv = pos.get(v.id)!;
          const dx = pu.x - pv.x, dy = pu.y - pv.y;
          const dist = Math.max(Math.sqrt(dx*dx + dy*dy), 0.01);
          const force = (k * k) / dist;
          const nx = (dx / dist) * force, ny = (dy / dist) * force;
          const du = disp.get(u.id)!, dv = disp.get(v.id)!;
          du.dx += nx; du.dy += ny;
          dv.dx -= nx; dv.dy -= ny;
        }
      }

      // Attraction along edges
      for (const e of edges) {
        const pu = pos.get(e.from), pv = pos.get(e.to);
        if (!pu || !pv) continue;
        const dx = pu.x - pv.x, dy = pu.y - pv.y;
        const dist = Math.max(Math.sqrt(dx*dx + dy*dy), 0.01);
        const force = (dist * dist) / k;
        const nx = (dx / dist) * force, ny = (dy / dist) * force;
        const du = disp.get(e.from)!, dv = disp.get(e.to)!;
        du.dx -= nx; du.dy -= ny;
        dv.dx += nx; dv.dy += ny;
      }

      // Apply displacements with temperature cap
      elements.forEach(el => {
        const p = pos.get(el.id)!, d = disp.get(el.id)!;
        const len = Math.max(Math.sqrt(d.dx*d.dx + d.dy*d.dy), 0.01);
        p.x += (d.dx / len) * Math.min(len, temp);
        p.y += (d.dy / len) * Math.min(len, temp);
      });

      temp = Math.max(temp - cooling, 1);
    }

    // Normalise to (0,0) origin with padding
    let minX = Infinity, minY = Infinity;
    pos.forEach(p => { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); });
    const pad = nodeSpacing;

    elements.forEach(el => {
      const p = pos.get(el.id)!;
      positions.set(el.id, {
        x: Math.round(p.x - minX + pad),
        y: Math.round(p.y - minY + pad),
        width: nodeWidth,
        height: nodeHeight
      });
    });

    return positions;
  }
}
