/**
 * Container-aware layout via ELK (Eclipse Layout Kernel), run locally through elkjs.
 *
 * Why ELK rather than extending the flat engines: nesting is the whole problem here, and
 * ELK does compound graphs natively — it sizes a parent from its children bottom-up and
 * routes edges that cross a hierarchy boundary. The ELK docs also make swimlanes a case of
 * the same mechanism ("parent nodes can represent the swim lanes in a hierarchical graph"),
 * so wrap-boxes and lanes come out of one implementation instead of two.
 *
 * Three things ELK does not do for us, handled here:
 *   1. ELK reports child coordinates RELATIVE to their parent; EA needs absolute.
 *   2. EA needs a z-order (Sequence) so a container is drawn behind its children.
 *   3. Lanes must share one height; ELK sizes each to its own content.
 */

import ElkConstructor from "elkjs/lib/elk.bundled.js";
import { createRequire } from "node:module";
import { DiagramEdge, DiagramElement } from "../types/diagram.js";
import { LayoutRuleData } from "../rules/types.js";
import { containmentDepth, groupByParent, isContainerType } from "./containment.js";

/**
 * A box that lays out its children: a container TYPE (policy), or any element the caller
 * explicitly made a container through `membership` (e.g. a Class holding its Parts on a
 * composite-structure diagram — Class is deliberately not a container type in general).
 */
const holdsChildren = (el: { type: string; isContainer?: boolean }): boolean =>
  el.isContainer === true || isContainerType(el.type);
import { countWrappedLines, DEFAULT_TEXT_SIZING, grownToLabel, isFixedGlyph, sizeForLabel } from "./text-sizing.js";

export type ElkDirection = "DOWN" | "UP" | "RIGHT" | "LEFT";

/**
 * A caller's `direction` (LR, TB, …) in ELK's terms. Without it the container engine took the
 * profile's direction only: a C4 context with two Components went to ELK, and direction LR
 * still came out top-down, the people in a row above the system.
 */
export function elkDirectionOf(direction: "LR" | "TB" | "RL" | "BT" | undefined): ElkDirection | undefined {
  return direction ? ({ LR: "RIGHT", TB: "DOWN", RL: "LEFT", BT: "UP" } as const)[direction] : undefined;
}

export interface ElkPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  /** EA z-order. Higher is drawn further back, so containers exceed their children. */
  sequence: number;
}

export interface ElkLayoutOptions {
  rules: LayoutRuleData;
  direction?: ElkDirection;
  /** Overrides rules.gap when given. */
  nodeSpacing?: number;
  /** Give every container at the same depth one height (BPMN lanes) or one width. */
  equalise?: "none" | "height" | "width";
  /** Keep sizes elements already have in EA instead of computing them (default true). */
  preserveElementSizes?: boolean;
  /**
   * Explicit left-to-right order of sibling lanes (container ids). Lanes not listed keep
   * ELK's order after the listed ones. Without it, lanes stay where ELK put them.
   */
  containerOrder?: string[];
}

export interface ElkLayoutResult {
  positions: Map<string, ElkPlacement>;
  /**
   * Bend points per edge, keyed `from->to`, in the same coordinate space as positions.
   *
   * ELK routes edges around the nodes in its way; EA stores exactly such a point list in
   * t_diagramlinks.Path. Dropping these is what leaves connectors cutting across boxes.
   */
  edgeRoutes: Map<string, Array<{ x: number; y: number }>>;
  /** One entry per container that received children — for explaining the result. */
  groups: Array<{ containerId: string; label: string; members: number; depth: number }>;
  /** Deepest containment level actually used. 0 means nothing was nested. */
  maxDepth: number;
}

interface ElkPoint { x: number; y: number }

interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  /** Present only in the RESULT: the route ELK chose, with any bend points. */
  sections?: Array<{ startPoint: ElkPoint; endPoint: ElkPoint; bendPoints?: ElkPoint[] }>;
}

interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  layoutOptions?: Record<string, string>;
  children?: ElkNode[];
  edges?: ElkEdge[];
  x?: number;
  y?: number;
}

/**
 * elkjs ships CJS with `export default ElkConstructor`; under NodeNext resolution TS does
 * not see a construct signature on that default even though the runtime value is the
 * constructor. Asserted once here rather than at every call site.
 */
type ElkEngine = { layout(graph: unknown): Promise<unknown> };
const Elk = ElkConstructor as unknown as new (opts?: { workerFactory?: (url?: string) => unknown }) => ElkEngine;

/**
 * The ELK instance, built on first use — never at module load, where a failure takes the
 * whole server down with it.
 *
 * On Node the bundled build runs ELK in-process through its "fake worker". On Bun that
 * fake worker cannot be built: elk-worker.min.js only exports its Worker class when it
 * does NOT look like a web worker, and Bun defines `self` and `Worker` globally, so the
 * export is skipped and `new ELK()` threw "undefined is not a constructor" — measured in
 * the Docker image, where the server died on startup. Bun has real web workers, so there
 * the worker script runs as one, which is ELK's own documented mode.
 */
let elkInstance: ElkEngine | null = null;
function elk(): ElkEngine {
  if (elkInstance) return elkInstance;
  const g = globalThis as { Bun?: unknown; Worker?: new (url: string) => unknown };
  if (g.Bun !== undefined && g.Worker) {
    const WebWorker = g.Worker;
    const workerPath = createRequire(import.meta.url).resolve("elkjs/lib/elk-worker.min.js");
    elkInstance = new Elk({ workerFactory: () => new WebWorker(workerPath) });
  } else {
    elkInstance = new Elk();
  }
  return elkInstance;
}

/**
 * Size for a leaf, in order of precedence:
 *   1. the size it already has in EA, when the caller asked to keep it
 *   2. a per-type constant for shapes EA draws as glyphs (Event, Decision, Actor …) —
 *      their caption sits outside the shape, so growing the box would leave a hole
 *   3. computed from the label, so the caption actually fits
 *   4. the per-type or global fallback
 */
function leafSize(
  el: DiagramElement,
  rules: LayoutRuleData,
  preserveExisting: boolean
): { width: number; height: number } {
  const text = rules.textSizing ?? DEFAULT_TEXT_SIZING;

  if (isFixedGlyph(el.type, text)) {
    if (preserveExisting && el.width && el.height) return { width: el.width, height: el.height };
    return rules.sizes[el.type] ?? rules.sizes.default ?? { width: 120, height: 60 };
  }
  // A kept size still has to hold its caption: grown, never shrunk.
  if (preserveExisting && el.width && el.height) {
    return grownToLabel({ width: el.width, height: el.height }, el.label, el.stereotype, text);
  }
  if (el.label?.trim()) {
    return grownToLabel(sizeForLabel(el.label, text), el.label, el.stereotype, text);
  }
  return rules.sizes[el.type] ?? rules.sizes.default ?? { width: 120, height: 60 };
}

function padding(rules: LayoutRuleData, top = rules.padding.top): string {
  const p = rules.padding;
  return `[top=${top},left=${p.left},bottom=${p.bottom},right=${p.right}]`;
}

/**
 * Room for a frame's name. A frame sized only to its contents wrapped a long name into the
 * contents' width and the lines ran down over the first member (a C4 system boundary around one
 * column of containers: three lines over the Web UI box). The frame is made wide enough for the
 * name on one line — up to the profile's frameTitle.maxLineWidth (knowledge base) — and the top
 * padding grows with whatever still wraps, plus a line for the «stereotype» drawn above it.
 * A profile without frameTitle keeps frames sized to their contents.
 */
export function frameTitleRoom(el: DiagramElement, rules: LayoutRuleData): { minWidth: number; padTop: number } | null {
  const text = rules.textSizing ?? DEFAULT_TEXT_SIZING;
  const label = (el.label ?? "").trim();
  if (!label || !rules.frameTitle) return null;
  const lineWidth = Math.min(label.length * text.charWidth, rules.frameTitle.maxLineWidth);
  const lines = countWrappedLines(label, lineWidth, text.charWidth) + (el.stereotype ? 1 : 0);
  return {
    minWidth: Math.round(lineWidth + rules.padding.left + rules.padding.right),
    padTop: Math.max(rules.padding.top, Math.round(lines * text.lineHeight + text.paddingY)),
  };
}

/**
 * True when some edge connects elements that do not share an immediate parent — i.e. a
 * relationship crosses a container boundary rather than staying within one group or at the
 * top level.
 *
 * This decides whether ELK needs `hierarchyHandling: INCLUDE_CHILDREN`. That setting exists
 * so cross-boundary edges route sensibly, but it has a side effect that has nothing to do
 * with edges: it disables the normal per-level packing of disconnected siblings into a
 * landscape-ish block, so EVERY sibling with no edge at all — the common case for a group
 * of Requirements or unconnected Activities — is spread across one endless row instead.
 * Measured: with it on, two 3-member groups came out 1279×168 (ratio 7.6); with it off,
 * the same groups came out 491×376 (ratio 1.3). It should only be paid for when it is
 * actually needed.
 */
function hasCrossHierarchyEdge(elements: DiagramElement[], edges: DiagramEdge[]): boolean {
  const parentOf = new Map(elements.map(el => [el.id, el.parentId ?? ""]));
  return edges.some(e => parentOf.get(e.from) !== parentOf.get(e.to));
}

/**
 * Build the ELK tree. Containers get NO fixed width/height on purpose — that is what makes
 * ELK compute their size from the children, which is the behaviour we want.
 */
function buildTree(
  elements: DiagramElement[],
  edges: DiagramEdge[],
  opts: ElkLayoutOptions
): ElkNode {
  const byParent = groupByParent(elements);
  const spacing = String(opts.nodeSpacing ?? opts.rules.gap);
  // Lane-style layouts (equalise !== "none") never use INCLUDE_CHILDREN, even when a
  // cross-lane edge exists — measured: ELK's hierarchyHandling shares ONE direction across
  // every level once active, silently overriding the RIGHT direction set on the Pool to lay
  // its lanes side by side. A pool with two lanes both set to DOWN collapsed onto the same
  // X and overlapped almost completely (86% overlap on the reference diagram). Correctness
  // (lanes never overlap) outranks routing quality — under SEPARATE_CHILDREN a cross-lane
  // edge gets no ELK-computed bend points (its `sections` come back empty), so it draws as
  // a straight line via our own edgeTowards() fallback instead of an obstacle-routed one.
  const needsIncludeChildren =
    (opts.equalise ?? "none") === "none" && hasCrossHierarchyEdge(elements, edges);
  // Landscape target for a block of otherwise-unordered siblings. NOT the same knob as
  // textSizing.aspect (that shapes one label's box) — only takes effect under
  // SEPARATE_CHILDREN, see needsIncludeChildren above.
  const aspectRatio = String(opts.rules.blockAspectRatio ?? 1.6);
  const verticalFlow = ["DOWN", "UP"].includes(opts.direction ?? "DOWN");

  const build = (el: DiagramElement): ElkNode => {
    const children = byParent.get(el.id) ?? [];
    if (children.length === 0 || !holdsChildren(el)) {
      // An EMPTY container's stored size is the frame an earlier layout fitted to children
      // it no longer has (measured: a package kept 166x123 after un-nesting), so it is not
      // preserved — it gets the size a leaf of its type would.
      const preserve = opts.preserveElementSizes !== false && !holdsChildren(el);
      return { id: el.id, ...leafSize(el, opts.rules, preserve) };
    }
    // A container whose children are themselves containers is a pool of lanes. Its lanes
    // belong SIDE BY SIDE, across the flow direction — laid out along the flow they end up
    // stacked, and equalising their heights then stretches them straight through each
    // other. The lanes themselves keep the flow direction for their own contents.
    const holdsContainers = children.some(child => holdsChildren(child));
    // Lanes carry their name along the side (EA draws a BPMN lane's title vertically), so only
    // ordinary frames are widened for it.
    const title = (opts.equalise ?? "none") === "none" ? frameTitleRoom(el, opts.rules) : null;
    const crossAxis = (opts.direction ?? "DOWN") === "DOWN" || (opts.direction ?? "DOWN") === "UP"
      ? "RIGHT"
      : "DOWN";

    return {
      id: el.id,
      layoutOptions: {
        // The algorithm has to be restated on each container: ELK only honours per-node
        // direction/spacing for a node that runs its own layout, so without this the
        // cross-axis setting below is silently ignored and lanes come out stacked.
        "elk.algorithm": "layered",
        "elk.padding": padding(opts.rules, title?.padTop),
        // Measured on elkjs: with INCLUDE_CHILDREN and a vertical flow ELK applies a node's
        // minimum size transposed — "(335, 0)" left the frame 166 wide and 335 TALL. So it is
        // handed over swapped there, and the frame comes out 335 wide as meant.
        ...(title ? { "elk.nodeSize.minimum": needsIncludeChildren && verticalFlow
          ? `(0, ${title.minWidth})`
          : `(${title.minWidth}, 0)` } : {}),
        "elk.spacing.nodeNode": spacing,
        "elk.layered.spacing.nodeNodeBetweenLayers": spacing,
        // Without this a container is sized to its label, not its contents.
        "elk.nodeSize.constraints": "NODE_LABELS MINIMUM_SIZE",
        "elk.direction": holdsContainers && opts.equalise === "height"
          ? crossAxis
          : (opts.direction ?? "DOWN"),
        ...(needsIncludeChildren ? {} : { "elk.aspectRatio": aspectRatio }),
      },
      children: children.map(build),
    };
  };

  const roots = (byParent.get("") ?? []).map(build);

  return {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": opts.direction ?? "DOWN",
      "elk.spacing.nodeNode": spacing,
      "elk.layered.spacing.nodeNodeBetweenLayers": spacing,
      "elk.padding": `[top=${opts.rules.margin},left=${opts.rules.margin},bottom=${opts.rules.margin},right=${opts.rules.margin}]`,
      ...(needsIncludeChildren
        // Lets edges cross container boundaries instead of being dropped or forcing the
        // endpoints out of their groups — paid for only when an edge actually needs it.
        ? { "elk.hierarchyHandling": "INCLUDE_CHILDREN" }
        : { "elk.aspectRatio": aspectRatio }),
    },
    children: roots,
    edges: edges.map((e, i) => ({ id: `e${i}`, sources: [e.from], targets: [e.to] })),
  };
}

/**
 * Collect edge routes from anywhere in the laid-out tree.
 *
 * ELK attaches an edge to the deepest node containing both endpoints, so with nesting the
 * routes are spread across levels and their coordinates are relative to that node — the
 * same offset the boxes at that level get.
 */
function collectRoutes(
  node: ElkNode,
  offsetX: number,
  offsetY: number,
  idToKey: Map<string, string>,
  into: Map<string, ElkPoint[]>
): void {
  for (const edge of node.edges ?? []) {
    const key = idToKey.get(edge.id);
    const section = edge.sections?.[0];
    if (!key || !section) continue;
    const points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
    into.set(key, points.map(p => ({ x: offsetX + p.x, y: offsetY + p.y })));
  }
  for (const child of node.children ?? []) {
    collectRoutes(child, offsetX + (child.x ?? 0), offsetY + (child.y ?? 0), idToKey, into);
  }
}

/** Walk the laid-out tree, converting ELK's parent-relative coordinates to absolute. */
function flatten(
  node: ElkNode,
  offsetX: number,
  offsetY: number,
  into: Map<string, { x: number; y: number; width: number; height: number }>
): void {
  for (const child of node.children ?? []) {
    const x = offsetX + (child.x ?? 0);
    const y = offsetY + (child.y ?? 0);
    into.set(child.id, { x, y, width: child.width ?? 0, height: child.height ?? 0 });
    flatten(child, x, y, into);
  }
}

/**
 * Give every container at one depth the same extent.
 *
 * BPMN lanes in the reference model all span the full pool (measured: every lane on
 * reference process diagram shares top -147 and bottom -1460). ELK sizes each lane to its own content,
 * which reads as a ragged staircase rather than a pool.
 */
function equaliseContainers(
  elements: DiagramElement[],
  depth: Map<string, number>,
  boxes: Map<string, { x: number; y: number; width: number; height: number }>,
  mode: "height" | "width"
): void {
  const containersByDepth = new Map<number, string[]>();
  for (const el of elements) {
    if (!holdsChildren(el) || !boxes.has(el.id)) continue;
    const d = depth.get(el.id) ?? 0;
    const bucket = containersByDepth.get(d);
    if (bucket) bucket.push(el.id);
    else containersByDepth.set(d, [el.id]);
  }

  for (const ids of containersByDepth.values()) {
    if (ids.length < 2) continue;
    const rects = ids.map(id => boxes.get(id)!);
    if (mode === "height") {
      const top = Math.min(...rects.map(r => r.y));
      const bottom = Math.max(...rects.map(r => r.y + r.height));
      for (const r of rects) { r.y = top; r.height = bottom - top; }
    } else {
      const left = Math.min(...rects.map(r => r.x));
      const right = Math.max(...rects.map(r => r.x + r.width));
      for (const r of rects) { r.x = left; r.width = right - left; }
    }
  }
}

/**
 * Put every lane's flow nodes on ONE shared grid of rows, ranked by the whole flow.
 *
 * Lanes are laid out under SEPARATE_CHILDREN (see needsIncludeChildren), so ELK orders each
 * lane on its own and never sees the edges that leave it. A lane whose steps are connected
 * only THROUGH another lane got them in arbitrary order — measured on a booking process:
 * step 1 sat below step 3 in the same lane and the flow read bottom-up. Ranking by longest
 * path over all flow edges, across lanes, gives each step a row; every lane uses the same
 * rows, so the flow reads top-down and a hand-over to another lane goes down, not back up.
 *
 * Deterministic: cycles are broken by a DFS in label order, ties sit side by side in label
 * order. Routes of moved edges are dropped — ELK computed them for the old positions and
 * the connector pass draws a straight line from the chosen edge instead.
 */
function alignLanesToFlow(
  elements: DiagramElement[],
  edges: DiagramEdge[],
  boxes: Map<string, { x: number; y: number; width: number; height: number }>,
  routes: Map<string, ElkPoint[]>,
  rules: LayoutRuleData,
  containerOrder: string[] = []
): void {
  const byParent = groupByParent(elements);
  const lanes = elements.filter(el =>
    holdsChildren(el) && boxes.has(el.id) &&
    (byParent.get(el.id) ?? []).some(c => !holdsChildren(c))
  );
  if (lanes.length === 0) return;

  const laneOf = new Map<string, string>();
  for (const lane of lanes) {
    for (const c of byParent.get(lane.id) ?? []) if (!holdsChildren(c) && boxes.has(c.id)) laneOf.set(c.id, lane.id);
  }
  const nodes = [...laneOf.keys()];
  if (nodes.length === 0) return;
  const label = (id: string) => (elements.find(e => e.id === id)?.label ?? id).toLowerCase();
  nodes.sort((a, b) => label(a).localeCompare(label(b)));

  // ── Rank: longest path over flow edges between lane nodes, back edges dropped ──
  const out = new Map<string, string[]>(nodes.map(n => [n, []]));
  for (const e of edges) if (laneOf.has(e.from) && laneOf.has(e.to) && e.from !== e.to) out.get(e.from)!.push(e.to);
  for (const list of out.values()) list.sort((a, b) => label(a).localeCompare(label(b)));
  const state = new Map<string, 0 | 1 | 2>();
  const forward = new Map<string, string[]>(nodes.map(n => [n, []]));
  const visit = (n: string) => {
    state.set(n, 1);
    for (const m of out.get(n)!) {
      const s = state.get(m) ?? 0;
      if (s === 1) continue;                       // back edge — breaks the cycle
      forward.get(n)!.push(m);
      if (s === 0) visit(m);
    }
    state.set(n, 2);
  };
  const hasIncoming = new Set([...out.values()].flat());
  for (const n of nodes) if (!hasIncoming.has(n) && !state.has(n)) visit(n);
  for (const n of nodes) if (!state.has(n)) visit(n);
  const rank = new Map<string, number>(nodes.map(n => [n, 0]));
  const indeg = new Map<string, number>(nodes.map(n => [n, 0]));
  for (const list of forward.values()) for (const m of list) indeg.set(m, indeg.get(m)! + 1);
  const queue = nodes.filter(n => indeg.get(n) === 0);
  while (queue.length) {
    const n = queue.shift()!;
    for (const m of forward.get(n)!) {
      rank.set(m, Math.max(rank.get(m)!, rank.get(n)! + 1));
      indeg.set(m, indeg.get(m)! - 1);
      if (indeg.get(m) === 0) queue.push(m);
    }
  }

  // ── Shared rows ────────────────────────────────────────────────────────────
  const rows = Math.max(...rank.values()) + 1;
  const rowHeight = new Array(rows).fill(0);
  for (const n of nodes) rowHeight[rank.get(n)!] = Math.max(rowHeight[rank.get(n)!], boxes.get(n)!.height);
  const pad = rules.padding;
  const gap = rules.gap;

  // ── Lane widths, then lanes re-spaced left to right keeping ELK's gaps ────────
  const cell = new Map<string, string[]>();       // `${lane}|${row}` → nodes side by side
  for (const n of nodes) {
    const key = `${laneOf.get(n)}|${rank.get(n)}`;
    (cell.get(key) ?? cell.set(key, []).get(key)!).push(n);
  }
  const rowWidth = (lane: string, r: number) =>
    (cell.get(`${lane}|${r}`) ?? []).reduce((w, n, i) => w + boxes.get(n)!.width + (i ? gap : 0), 0);
  const parentOf = new Map(elements.map(el => [el.id, el.parentId ?? ""]));
  const siblingsByParent = new Map<string, string[]>();
  for (const lane of lanes) {
    const p = parentOf.get(lane.id) ?? "";
    (siblingsByParent.get(p) ?? siblingsByParent.set(p, []).get(p)!).push(lane.id);
  }
  const orderIndex = new Map(containerOrder.map((id, i) => [id, i]));
  for (const [parent, ids] of siblingsByParent) {
    const byX = (a: string, b: string) => boxes.get(a)!.x - boxes.get(b)!.x;
    const explicit = ids.some(id => orderIndex.has(id));
    const leftmost = Math.min(...ids.map(id => boxes.get(id)!.x));
    ids.sort(explicit
      ? (a, b) => (orderIndex.get(a) ?? Infinity) - (orderIndex.get(b) ?? Infinity) || byX(a, b)
      : byX);
    const oldRight = ids.map(id => boxes.get(id)!.x + boxes.get(id)!.width);
    // Lanes of one pool share their top edge, so they can share their rows. ELK may have
    // started them at different heights; a row placed against the highest would otherwise
    // land above the top edge of a lower lane.
    const laneTop = Math.min(...ids.map(id => boxes.get(id)!.y));
    const rowTop: number[] = [];
    for (let r = 0; r < rows; r++) rowTop[r] = r === 0 ? laneTop + pad.top : rowTop[r - 1]! + rowHeight[r - 1] + gap;
    const contentBottom = rowTop[rows - 1]! + rowHeight[rows - 1];
    ids.forEach((id, i) => {
      const b = boxes.get(id)!;
      const needed = Math.max(...Array.from({ length: rows }, (_, r) => rowWidth(id, r))) + pad.left + pad.right;
      // Reordered lanes have no meaningful ELK gap between them — the old neighbour may now
      // sit on the other side — so they are packed edge to edge, as BPMN lanes are.
      const gapBefore = i === 0 ? 0 : explicit ? 0 : b.x - oldRight[i - 1]!;
      if (i === 0 && explicit) b.x = leftmost;
      if (i > 0) b.x = boxes.get(ids[i - 1]!)!.x + boxes.get(ids[i - 1]!)!.width + gapBefore;
      b.width = Math.max(b.width, needed);
      b.y = laneTop;
      b.height = contentBottom + pad.bottom - laneTop;
      for (let r = 0; r < rows; r++) {
        const row = cell.get(`${id}|${r}`) ?? [];
        let x = b.x + Math.round((b.width - rowWidth(id, r)) / 2);
        for (const n of row) {
          const nb = boxes.get(n)!;
          nb.x = x;
          nb.y = rowTop[r]! + Math.round((rowHeight[r] - nb.height) / 2);
          x += nb.width + gap;
        }
      }
    });
    // The pool (if any) must still enclose its lanes. When the lanes are all it holds, it is
    // fitted to them exactly: the lanes were just re-sized to the shared rows, usually SMALLER
    // than ELK first made them, and a grow-only pool kept ELK's old height — measured live as
    // a pool running ~240 px below its lanes.
    if (parent && boxes.has(parent)) {
      const pb = boxes.get(parent)!;
      const right = Math.max(...ids.map(id => boxes.get(id)!.x + boxes.get(id)!.width));
      const bottom = Math.max(...ids.map(id => boxes.get(id)!.y + boxes.get(id)!.height));
      const onlyLanes = (byParent.get(parent) ?? []).every(c => ids.includes(c.id));
      const fitWidth = right + pad.right - pb.x;
      const fitHeight = bottom + pad.bottom - pb.y;
      pb.width = onlyLanes ? fitWidth : Math.max(pb.width, fitWidth);
      pb.height = onlyLanes ? fitHeight : Math.max(pb.height, fitHeight);
    }
  }

  for (const key of [...routes.keys()]) {
    const [from, to] = key.split("->");
    if (laneOf.has(from!) || laneOf.has(to!)) routes.delete(key);
  }
}

/**
 * Z-order from containment depth.
 *
 * EA draws a HIGHER Sequence FURTHER BACK, so the outermost frame needs the largest value
 * and leaves the smallest. Measured on the reference diagrams: pool 1000-ish at the top of
 * the range, lanes just below, flow nodes in single digits.
 */
function assignSequence(
  elements: DiagramElement[],
  depth: Map<string, number>,
  rules: LayoutRuleData
): Map<string, number> {
  const maxDepth = depth.size > 0 ? Math.max.apply(null, [...depth.values()]) : 0;
  const { outerContainer, container, leaf } = rules.zOrder;
  const step = maxDepth > 0 ? Math.max(1, Math.floor((outerContainer - container) / maxDepth)) : 0;

  const seq = new Map<string, number>();
  for (const el of elements) {
    const d = depth.get(el.id) ?? 0;
    if (!holdsChildren(el)) {
      seq.set(el.id, leaf);
      continue;
    }
    // Depth 0 container = outermost frame = furthest back.
    seq.set(el.id, Math.max(container, outerContainer - d * step));
  }
  return seq;
}

/** Shift the whole drawing so nothing sits at a negative coordinate. */
function normalise(
  boxes: Map<string, { x: number; y: number; width: number; height: number }>,
  margin: number,
  routes?: Map<string, ElkPoint[]>
): void {
  if (boxes.size === 0) return;
  const xs = [...boxes.values()].map(b => b.x);
  const ys = [...boxes.values()].map(b => b.y);
  const minX = Math.min.apply(null, xs);
  const minY = Math.min.apply(null, ys);
  const dx = margin - minX;
  const dy = margin - minY;
  if (dx === 0 && dy === 0) return;
  for (const b of boxes.values()) { b.x += dx; b.y += dy; }
  // Routes must move with the boxes, or the lines detach from what they connect.
  for (const pts of routes?.values() ?? []) {
    for (const p of pts) { p.x += dx; p.y += dy; }
  }
}

export async function layoutHierarchical(
  elements: DiagramElement[],
  edges: DiagramEdge[],
  opts: ElkLayoutOptions
): Promise<ElkLayoutResult> {
  if (elements.length === 0) {
    return { positions: new Map(), edgeRoutes: new Map(), groups: [], maxDepth: 0 };
  }

  const known = new Set(elements.map(el => el.id));
  const usableEdges = edges.filter(e => known.has(e.from) && known.has(e.to) && e.from !== e.to);

  const laidOut = (await elk().layout(buildTree(elements, usableEdges, opts) as never)) as ElkNode;

  const boxes = new Map<string, { x: number; y: number; width: number; height: number }>();
  flatten(laidOut, 0, 0, boxes);

  const idToKey = new Map(usableEdges.map((e, i) => [`e${i}`, `${e.from}->${e.to}`]));
  const routes = new Map<string, ElkPoint[]>();
  collectRoutes(laidOut, 0, 0, idToKey, routes);

  const depth = containmentDepth(elements);
  // Vertical lanes with a top-down flow: rank the steps by the WHOLE flow first, then give
  // every lane of a pool one height. Horizontal lanes (equalise "width") are not handled.
  if (opts.equalise === "height") {
    alignLanesToFlow(elements, usableEdges, boxes, routes, opts.rules, opts.containerOrder ?? []);
  }
  if (opts.equalise && opts.equalise !== "none") {
    equaliseContainers(elements, depth, boxes, opts.equalise);
  }
  normalise(boxes, opts.rules.margin, routes);

  const seq = assignSequence(elements, depth, opts.rules);
  const positions = new Map<string, ElkPlacement>();
  for (const el of elements) {
    const b = boxes.get(el.id);
    if (!b) continue;   // ELK drops nothing, but never trust a missing key silently
    positions.set(el.id, {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
      sequence: seq.get(el.id) ?? opts.rules.zOrder.leaf,
    });
  }

  const byParent = groupByParent(elements);
  const groups = elements
    .filter(el => holdsChildren(el) && (byParent.get(el.id)?.length ?? 0) > 0)
    .map(el => ({
      containerId: el.id,
      label: el.label ?? "",
      members: byParent.get(el.id)!.length,
      depth: depth.get(el.id) ?? 0,
    }));

  const edgeRoutes = new Map<string, Array<{ x: number; y: number }>>();
  for (const [key, pts] of routes) {
    edgeRoutes.set(key, pts.map(p => ({ x: Math.round(p.x), y: Math.round(p.y) })));
  }

  return { positions, edgeRoutes, groups, maxDepth: depth.size > 0 ? Math.max.apply(null, [...depth.values()]) : 0 };
}
