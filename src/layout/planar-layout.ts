import { DiagramEdge, DiagramElement } from "../types/diagram.js";
import { LayoutOptions } from "./dagre-layout.js";

/**
 * Grid layout — places nodes in a compact grid.
 * Respects nodeSpacing. Direction LR = row-major, TB = col-major.
 */
export class PlanarLayoutEngine {
  apply(
    elements: DiagramElement[],
    _edges: DiagramEdge[],
    options: LayoutOptions = {}
  ): Map<string, any> {
    const {
      nodeSpacing = 150,
      direction = "TB",
      nodeWidth = 120,
      nodeHeight = 60
    } = options;

    const positions = new Map<string, any>();
    const cols = Math.max(1, Math.ceil(Math.sqrt(elements.length)));
    const xStep = nodeWidth  + nodeSpacing;
    const yStep = nodeHeight + nodeSpacing;

    elements.forEach((el, idx) => {
      let x: number, y: number;
      if (direction === "LR" || direction === "RL") {
        // Row-major: spread across rows
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        x = (direction === "LR" ? col : (cols - 1 - col)) * xStep;
        y = row * yStep;
      } else {
        // Col-major (TB/BT): spread across columns
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        x = col * xStep;
        y = (direction === "TB" ? row : -row) * yStep;
      }
      positions.set(el.id, { x: Math.round(x), y: Math.round(y), width: nodeWidth, height: nodeHeight });
    });

    return positions;
  }
}
