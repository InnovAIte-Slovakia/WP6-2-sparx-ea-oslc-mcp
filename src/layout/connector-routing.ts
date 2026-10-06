/**
 * Which side of a box a connector leaves from.
 *
 * EA does not store a waypoint list for a connector — measured on the hand-drawn reference
 * diagram, all 44 connectors have an empty `Path` and a `Geometry` that carries no
 * coordinates. What it does store is `EDGE=n`, the edge of the source shape the line
 * attaches to, and EA routes from there itself.
 *
 * So the lever we actually have is choosing that edge well. A line told to leave the top of
 * a box whose target sits below it is dragged straight back across the box; pointing it at
 * the right side removes that class of crossing entirely.
 *
 * Edge numbering, derived by correlating EDGE against relative position on reference
 * use-case overview (dominant case per value):
 *   1 = top (target above, 11x)   2 = right (target right, 6x)
 *   3 = bottom (target below, 4x) 4 = left (target left, 17x)
 */

export const EDGE_TOP = 1;
export const EDGE_RIGHT = 2;
export const EDGE_BOTTOM = 3;
export const EDGE_LEFT = 4;

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Edge of `from` that faces `to`, picked on the dominant axis of the offset between them. */
export function edgeTowards(from: Box, to: Box): number {
  const fx = from.x + from.width / 2;
  const fy = from.y + from.height / 2;
  const tx = to.x + to.width / 2;
  const ty = to.y + to.height / 2;

  const dx = tx - fx;
  const dy = ty - fy;

  if (Math.abs(dx) > Math.abs(dy)) {
    return dx > 0 ? EDGE_RIGHT : EDGE_LEFT;
  }
  return dy > 0 ? EDGE_BOTTOM : EDGE_TOP;
}

/**
 * `Geometry` blob for one connector, in the shape EA writes.
 *
 * The trailing `$LLB=;LLT=;…` are label anchor slots. They are empty on every connector of
 * the reference diagram, and EA fills them itself when a label is moved, so they are emitted
 * empty rather than omitted — a missing section is not the same as an empty one.
 */
export function buildGeometry(edge: number): string {
  return `SX=0;SY=0;EX=0;EY=0;EDGE=${edge};$LLB=;LLT=;LMT=;LMB=;LRT=;LRB=;IRHS=;ILHS=;`;
}

/**
 * `Style` blob binding the line to its two endpoints.
 *
 * SOID/EOID are the DUIDs of the DIAGRAM OBJECTS, not the elements — the same element
 * placed on two diagrams has a different DUID on each. `Mode=3` is what every connector on
 * the reference diagram uses; `Color=-1` means "inherit", so the connector keeps whatever
 * the diagram theme gives it instead of being forced black.
 */
export function buildStyle(sourceDuid: string, targetDuid: string): string {
  return `Mode=3;Color=-1;LWidth=0;SOID=${sourceDuid};EOID=${targetDuid};`;
}

/**
 * `Path` blob: the bend points a connector is dragged through.
 *
 * Format measured from real data — `x:y;` pairs, Y negative like every other EA coordinate:
 *   "652:-102;652:-537;"   (a vertical jog around something)
 *   "500:-460;"            (a single bend)
 *
 * 277 of 1206 connectors in the reference model carry one, so this is EA's real mechanism
 * for a routed connector, not a curiosity. Only the intermediate points belong here — the
 * two endpoints are derived from the shapes, so passing them would put a redundant bend
 * right on the edge of each box.
 */
export function buildPath(points: Array<{ x: number; y: number }>): string {
  const bends = points.slice(1, -1);
  if (bends.length === 0) return "";
  return bends.map(p => `${Math.round(p.x)}:${-Math.round(p.y)};`).join("");
}
