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
export function buildGeometry(edge: number, ends: { sx: number; ex: number } = { sx: 0, ex: 0 }): string {
  return `SX=${ends.sx};SY=0;EX=${ends.ex};EY=0;EDGE=${edge};$LLB=;LLT=;LMT=;LMB=;LRT=;LRB=;IRHS=;ILHS=;`;
}

/**
 * Where along a box each line ends, so lines meeting one side of a box do not meet in one point.
 *
 * EA draws a connector from the source's centre plus (SX, SY) to the target's centre plus
 * (EX, EY), cut at the two outlines — checked in the EA client on a C4 container diagram:
 * three people's lines with EX -40 / 0 / +40 ended left, at the top and right of the box they
 * all used, where with 0 they met in one point and their labels ran into each other. EX and SX
 * are horizontal, positive to the right; the sign of EY / SY is not checked yet, so only lines
 * that arrive from above or below are spread.
 *
 * Lines meeting the same side of the same box are spread across `sideShare` of its width, in
 * the order of their other ends from left to right, so they do not cross on the way in.
 *
 * A line with bend points already has its ends chosen by the engine that routed it, but EA aims
 * its last segment at the target's centre plus EX — with EX 0 three orthogonal routes into one
 * box turned and met in the middle again. So a bent line ends straight below or above its last
 * bend (and starts at its first), when that bend is beside the box's top or bottom.
 */
export function spreadEnds(
  links: Array<{ key: string; from: string; to: string; fromBox: Box; toBox: Box;
                 firstBend?: { x: number; y: number }; lastBend?: { x: number; y: number } }>,
  sideShare: number
): Map<string, { sx: number; ex: number }> {
  const out = new Map(links.map(l => [l.key, { sx: 0, ex: 0 }]));
  const cx = (b: Box) => b.x + b.width / 2;
  const cy = (b: Box) => b.y + b.height / 2;
  // Offset of a bend standing over (or under) a box from the box's centre; null when it is beside it.
  const under = (bend: { x: number; y: number } | undefined, b: Box) =>
    bend && bend.x >= b.x && bend.x <= b.x + b.width && (bend.y <= b.y || bend.y >= b.y + b.height)
      ? Math.round(bend.x - cx(b)) : null;
  for (const l of links) {
    if (!l.firstBend) continue;
    out.set(l.key, { sx: under(l.firstBend, l.fromBox) ?? 0, ex: under(l.lastBend ?? l.firstBend, l.toBox) ?? 0 });
  }
  if (!(sideShare > 0)) return out;
  // A line aimed at a box's centre crosses its top or bottom when it is steeper than the box's
  // own diagonal — a wide box takes fairly flat lines on its top too.
  const crossesTopOrBottom = (own: Box, other: Box) =>
    Math.abs(cy(other) - cy(own)) * own.width >= Math.abs(cx(other) - cx(own)) * own.height;

  const spread = (end: "sx" | "ex") => {
    const groups = new Map<string, typeof links>();
    for (const l of links) {
      if (l.firstBend) continue;
      const [own, ownBox, otherBox] = end === "ex" ? [l.to, l.toBox, l.fromBox] : [l.from, l.fromBox, l.toBox];
      if (!crossesTopOrBottom(ownBox, otherBox)) continue;
      const side = cy(otherBox) < cy(ownBox) ? "top" : "bottom";
      const key = `${own}|${side}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(l);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const other = (l: (typeof links)[number]) => cx(end === "ex" ? l.fromBox : l.toBox);
      group.sort((a, b) => other(a) - other(b));
      const width = (end === "ex" ? group[0]!.toBox : group[0]!.fromBox).width * sideShare;
      group.forEach((l, i) => { out.get(l.key)![end] = Math.round(-width / 2 + (width * i) / (group.length - 1)); });
    }
  };
  spread("ex");
  spread("sx");
  return out;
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
