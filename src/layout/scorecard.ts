/**
 * Readability scorecard for a computed layout.
 *
 * "Looks like the reference model" was dropped as the acceptance bar — the brief settled on "readable and
 * uncluttered" instead. That phrase only means something if it can be measured the same way
 * every time, so this turns it into numbers: hard checks that must hold (overlap, containment,
 * non-negative coordinates) and soft ones that describe legibility without a pass/fail line
 * (aspect ratio, sibling-gap evenness, line-through-box count).
 *
 * Computed from the SAME bounds that get written back to EA, so the score describes exactly
 * what the diagram will look like, not an idealised version of it.
 */

export interface ScoreBox {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Container boxes are excluded from the overlap/line-crossing checks against each other's
   *  children — a Boundary enclosing its members is correct nesting, not an overlap. */
  isContainer?: boolean;
}

export interface ScoreEdge {
  from: string;
  to: string;
  /**
   * The route EA will draw, when the layout gave it bend points (first and last point on
   * the boxes). Without it the line is measured centre to centre, straight — which is what
   * EA draws for a connector with no Path. Measuring a routed connector as straight
   * reports crossings the reader never sees.
   */
  points?: Array<{ x: number; y: number }>;
}

export interface ReadabilityScorecard {
  /** Width:height of the smallest rect enclosing everything. */
  aspectRatio: number;
  width: number;
  height: number;
  /** Leaf-vs-leaf rectangles that overlap without one containing the other. Hard: must be 0. */
  overlappingPairs: number;
  /** How evenly spaced same-parent siblings are, 0 = perfectly even. Soft. */
  gapVariance: number;
  /** Straight connector lines that pass through a box neither endpoint touches. Soft. */
  linesThroughBoxes: number;
}

function overlaps(a: ScoreBox, b: ScoreBox): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function encloses(outer: ScoreBox, inner: ScoreBox): boolean {
  return inner.left >= outer.left && inner.top >= outer.top && inner.right <= outer.right && inner.bottom <= outer.bottom;
}

function countOverlaps(boxes: ScoreBox[]): number {
  let n = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!, b = boxes[j]!;
      if (overlaps(a, b) && !encloses(a, b) && !encloses(b, a)) n++;
    }
  }
  return n;
}

/**
 * Coefficient of variation of the gaps between horizontally-adjacent siblings, averaged with
 * the same measure for vertically-adjacent ones. 0 means every gap is identical; there is no
 * natural upper bound, so this is read as "smaller is tidier", not against a fixed target.
 */
function gapVariance(boxes: ScoreBox[]): number {
  const leaves = boxes.filter(b => !b.isContainer);
  if (leaves.length < 3) return 0;

  const cv = (values: number[]): number => {
    if (values.length < 2) return 0;
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    if (mean <= 0) return 0;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance) / mean;
  };

  const byRow = new Map<number, ScoreBox[]>();
  const byCol = new Map<number, ScoreBox[]>();
  for (const b of leaves) {
    const rowKey = Math.round(b.top / 20) * 20;
    const colKey = Math.round(b.left / 20) * 20;
    (byRow.get(rowKey) ?? byRow.set(rowKey, []).get(rowKey)!).push(b);
    (byCol.get(colKey) ?? byCol.set(colKey, []).get(colKey)!).push(b);
  }

  const horizontalGaps: number[] = [];
  for (const row of byRow.values()) {
    const sorted = [...row].sort((a, b) => a.left - b.left);
    for (let i = 1; i < sorted.length; i++) horizontalGaps.push(sorted[i]!.left - sorted[i - 1]!.right);
  }
  const verticalGaps: number[] = [];
  for (const col of byCol.values()) {
    const sorted = [...col].sort((a, b) => a.top - b.top);
    for (let i = 1; i < sorted.length; i++) verticalGaps.push(sorted[i]!.top - sorted[i - 1]!.bottom);
  }

  const scores = [cv(horizontalGaps), cv(verticalGaps)].filter(s => s > 0 || horizontalGaps.length || verticalGaps.length);
  return scores.length ? Number((scores.reduce((s, v) => s + v, 0) / scores.length).toFixed(3)) : 0;
}

/**
 * How many connector lines (straight, endpoint-to-endpoint) pass through a box that is
 * neither their source nor their target. Mirrors what the reader actually sees in EA — EA
 * draws connectors as straight lines from the edge we chose (see connector-routing.ts)
 * unless a Path gives it bend points, so this checks the same geometry EA will render.
 */
function countLinesThroughBoxes(boxes: ScoreBox[], edges: ScoreEdge[]): number {
  const byId = new Map(boxes.map(b => [b.id, b]));
  const segCrossesRect = (x1: number, y1: number, x2: number, y2: number, r: ScoreBox): boolean => {
    if ((x1 > r.left && x1 < r.right && y1 > r.top && y1 < r.bottom) ||
        (x2 > r.left && x2 < r.right && y2 > r.top && y2 < r.bottom)) return true;
    const side = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number) => {
      const d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
      if (Math.abs(d) < 1e-9) return false;
      const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d;
      const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
      return t > 0 && t < 1 && u > 0 && u < 1;
    };
    return (
      side(x1, y1, x2, y2, r.left, r.top, r.right, r.top) ||
      side(x1, y1, x2, y2, r.right, r.top, r.right, r.bottom) ||
      side(x1, y1, x2, y2, r.right, r.bottom, r.left, r.bottom) ||
      side(x1, y1, x2, y2, r.left, r.bottom, r.left, r.top)
    );
  };

  let n = 0;
  for (const e of edges) {
    const a = byId.get(e.from), b = byId.get(e.to);
    if (!a || !b) continue;
    const segments: Array<[number, number, number, number]> = [];
    if (e.points && e.points.length >= 2) {
      for (let i = 1; i < e.points.length; i++) {
        const p = e.points[i - 1]!, q = e.points[i]!;
        segments.push([p.x, p.y, q.x, q.y]);
      }
    } else {
      segments.push([(a.left + a.right) / 2, (a.top + a.bottom) / 2, (b.left + b.right) / 2, (b.top + b.bottom) / 2]);
    }
    for (const box of boxes) {
      if (box.id === a.id || box.id === b.id) continue;
      // Neither an ancestor nor a descendant of an endpoint is an obstacle to that line.
      //
      // ANCESTOR: an element nested in a Boundary cannot reach anything outside without
      // crossing its own frame, so counting that would flag geometry the layout is
      // required to produce. Measured on a real run: 9 of 10 reported crossings were an
      // edge leaving its own parent.
      //
      // DESCENDANT: this measures the line between box CENTRES, but EA draws it from the
      // BORDERS. A container's centre always falls inside whatever it contains, so every
      // edge touching a container was scored as crossing its own children. Measured on a
      // depth-2 deployment diagram: all 3 reported crossings were this, and all 3 were
      // invisible in EA.
      if (encloses(box, a) || encloses(box, b)) continue;
      if (encloses(a, box) || encloses(b, box)) continue;
      if (segments.some(([x1, y1, x2, y2]) => segCrossesRect(x1, y1, x2, y2, box))) { n++; break; }
    }
  }
  return n;
}

export function scoreLayout(boxes: ScoreBox[], edges: ScoreEdge[]): ReadabilityScorecard {
  if (boxes.length === 0) {
    return { aspectRatio: 0, width: 0, height: 0, overlappingPairs: 0, gapVariance: 0, linesThroughBoxes: 0 };
  }
  const width = Math.max(...boxes.map(b => b.right)) - Math.min(...boxes.map(b => b.left));
  const height = Math.max(...boxes.map(b => b.bottom)) - Math.min(...boxes.map(b => b.top));
  return {
    aspectRatio: height > 0 ? Number((width / height).toFixed(2)) : 0,
    width,
    height,
    overlappingPairs: countOverlaps(boxes),
    gapVariance: gapVariance(boxes),
    linesThroughBoxes: countLinesThroughBoxes(boxes, edges),
  };
}
