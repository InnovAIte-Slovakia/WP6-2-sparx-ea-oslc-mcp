/**
 * Layered-view layout: one row per layer, rows stacked in the order the knowledge base
 * declares, frames (Grouping / Boundary) drawn around what they hold.
 *
 * This is the engine an ArchiMate view needs and none of the others provides. A layered
 * view is read by its rows — Business above Application above Technology — so the row an
 * element sits in carries meaning. A force or Sugiyama layout places boxes by graph
 * distance instead, and on a real ArchiMate view put four elements of ONE layer on four
 * different heights.
 *
 * What is POLICY here comes in as data: which layer an element belongs to (the catalogue
 * rule), the row order, box sizes, padding and gaps (the layout profile). What is
 * ALGORITHM stays here: the column construction and the barycentre ordering.
 *
 * Deterministic by construction — same input, same output, no randomness, ties broken by
 * label. Overlap-free by construction too: every frame reserves the same horizontal band
 * in every row it spans, so nothing else can be placed inside that band. The overlap
 * guard therefore never has to retry this engine.
 */

import { DiagramElement, DiagramEdge } from "../types/diagram.js";
import { LayerCatalogue, LayoutRuleData } from "../rules/types.js";

export interface RowsLayoutResult {
  positions: Map<string, { x: number; y: number; width: number; height: number; sequence: number }>;
  /** Keyed `${from}->${to}`, first and last point on the boxes' borders — same shape as ELK's. */
  edgeRoutes: Map<string, Array<{ x: number; y: number }>>;
  groups: Array<{ containerId: string; label: string; members: number; depth: number }>;
  /** Frame levels around the most deeply nested leaf. 0 when nothing is framed. */
  maxDepth: number;
  /** Non-empty rows, top to bottom, with how many elements each holds; `aspect` when layers are split. */
  rows: Array<{ layer: string; aspect?: string; elements: number }>;
}

const DEFAULT_ROW_GAP = 60;
const DEFAULT_UNKNOWN_LAYER = "Other";
const BARYCENTRE_PASSES = 4;

/** "ArchiMate3::ApplicationComponent" and "Application Component" meet at "applicationcomponent". */
export function normaliseTypeName(value: string | undefined): string {
  if (!value) return "";
  const bare = value.includes("::") ? value.slice(value.lastIndexOf("::") + 2) : value;
  return bare.toLowerCase().replace(/[\s_-]+/g, "");
}

/** Where the catalogue puts an element: its layer and, when it says, its aspect. */
export interface LayerPlace {
  layer: string;
  aspect?: string;
}

/** Layer lookup keyed by normalised stereotype AND by normalised element name. */
export function buildLayerIndex(catalogue: LayerCatalogue | null): Map<string, LayerPlace> {
  const index = new Map<string, LayerPlace>();
  for (const entry of catalogue?.elements ?? []) {
    if (!entry?.layer) continue;
    const place: LayerPlace = entry.aspect ? { layer: entry.layer, aspect: entry.aspect } : { layer: entry.layer };
    const names = [entry.stereotype, ...(entry.stereotypes ?? []), entry.name];
    for (const key of names.map(normaliseTypeName)) {
      if (key && !index.has(key)) index.set(key, place);
    }
  }
  return index;
}

/**
 * The layer of one element, trying the stereotype with each prefix the catalogue declares
 * stripped (longest first), then the stereotype as is, then the EA type. The prefixes are
 * the catalogue's to state — "ArchiMate3::ArchiMate_" for EA's ArchiMate MDG — so the
 * notation's naming convention lives in the knowledge base, not in this function.
 */
export function resolveLayer(
  index: Map<string, LayerPlace>,
  prefixes: string[] | undefined,
  stereotype: string | undefined,
  eaType: string | undefined
): LayerPlace | undefined {
  const candidates: string[] = [];
  if (stereotype) {
    for (const p of [...(prefixes ?? [])].sort((a, b) => b.length - a.length)) {
      if (p && stereotype.toLowerCase().startsWith(p.toLowerCase())) candidates.push(stereotype.slice(p.length));
    }
    candidates.push(stereotype);
  }
  if (eaType) candidates.push(eaType);
  for (const c of candidates) {
    const place = index.get(normaliseTypeName(c));
    if (place) return place;
  }
  return undefined;
}

interface Column {
  id: string;             // "" for the diagram itself
  frames: Column[];       // child frames, each a sub-column spanning its own rows
  leaves: DiagramElement[];
  depth: number;          // frame nesting level; the diagram is -1
  rowFrom: number;
  rowTo: number;
  width: number;          // computed, including padding for a frame
  leavesWidth: number;    // computed: the widest line of leaves, which narrower lines are centred in
}

export function layoutRows(
  elements: DiagramElement[],
  edges: DiagramEdge[],
  options: { rules: LayoutRuleData; catalogue: LayerCatalogue | null }
): RowsLayoutResult {
  const { rules, catalogue } = options;
  const gap = rules.gap;
  const pad = rules.padding;
  const rowGap = rules.rows?.rowGap ?? DEFAULT_ROW_GAP;
  const aspectGap = rules.rows?.aspectGap ?? rowGap;
  const aspectOrder = rules.rows?.aspectOrder ?? [];
  const unknownLayer = rules.rows?.unknownLayer ?? DEFAULT_UNKNOWN_LAYER;
  const labelOf = (el: DiagramElement) => (el.label ?? el.id).toLowerCase();

  // ── Structure: a frame is an element that actually holds something ───────────
  // Component and Node are container TYPES, but an ApplicationComponent that owns
  // nothing is a box in its row like any other, not an empty frame.
  const byId = new Map(elements.map(el => [el.id, el]));
  const childrenOf = new Map<string, DiagramElement[]>();
  for (const el of elements) {
    const parent = el.parentId && byId.has(el.parentId) ? el.parentId : "";
    (childrenOf.get(parent) ?? childrenOf.set(parent, []).get(parent)!).push(el);
  }
  const isFrame = (el: DiagramElement) => (childrenOf.get(el.id)?.length ?? 0) > 0;

  // ── Which row each leaf belongs in ────────────────────────────────────────────
  // A row is a layer or, when the profile splits layers by aspect, one aspect of a layer.
  const layerIndex = buildLayerIndex(catalogue);
  const layerOfLeaf = new Map<string, string>();
  const aspectOfLeaf = new Map<string, string>();
  for (const el of elements) {
    if (isFrame(el)) continue;
    const place = resolveLayer(layerIndex, catalogue?.stereotypePrefixes, el.stereotype, el.type);
    layerOfLeaf.set(el.id, place?.layer ?? unknownLayer);
    if (aspectOrder.length && place?.aspect) aspectOfLeaf.set(el.id, place.aspect);
  }
  const declaredOrder = rules.rows?.order ?? catalogue?.layers.map(l => l.name) ?? [];
  const order = [...declaredOrder.filter(l => l !== unknownLayer), unknownLayer];
  const leafLayers = new Set(layerOfLeaf.values());
  const usedLayers = order.filter(layer => leafLayers.has(layer));
  // A layer the catalogue assigns but an explicit `order` leaves out still gets a row —
  // after the listed ones, before the unknown row, alphabetically so the result does not
  // depend on the order elements arrived in.
  for (const layer of [...leafLayers].filter(l => !usedLayers.includes(l)).sort()) {
    usedLayers.splice(usedLayers.at(-1) === unknownLayer ? usedLayers.length - 1 : usedLayers.length, 0, layer);
  }
  // Aspect rows inside a layer: the declared aspects in order, then others alphabetically,
  // then elements without an aspect ("" sorts last).
  const aspectRank = (aspect: string) => {
    const i = aspectOrder.indexOf(aspect);
    return aspect === "" ? Infinity : i >= 0 ? i : aspectOrder.length;
  };
  const used: Array<{ layer: string; aspect: string }> = usedLayers.flatMap(layer => {
    const aspects = new Set([...layerOfLeaf].filter(([, l]) => l === layer).map(([id]) => aspectOfLeaf.get(id) ?? ""));
    return [...aspects]
      .sort((a, b) => aspectRank(a) - aspectRank(b) || a.localeCompare(b))
      .map(aspect => ({ layer, aspect }));
  });
  const rowIndex = new Map([...layerOfLeaf].map(([id, layer]) => {
    const aspect = aspectOfLeaf.get(id) ?? "";
    return [id, used.findIndex(r => r.layer === layer && r.aspect === aspect)];
  }));
  const rowOf = (id: string) => rowIndex.get(id)!;
  // Rows of one layer sit closer together than rows of different layers.
  const gapBefore = (r: number) => (used[r]!.layer === used[r - 1]!.layer ? aspectGap : rowGap);

  // ── Columns: the diagram, and one per frame ───────────────────────────────────
  const buildColumn = (id: string, depth: number): Column => {
    const kids = [...(childrenOf.get(id) ?? [])].sort((a, b) => labelOf(a).localeCompare(labelOf(b)));
    const frames = kids.filter(isFrame).map(f => buildColumn(f.id, depth + 1));
    const leaves = kids.filter(k => !isFrame(k));
    const spans = [...leaves.map(l => rowOf(l.id)), ...frames.flatMap(f => [f.rowFrom, f.rowTo])];
    return {
      id, frames, leaves, depth,
      rowFrom: spans.length ? Math.min(...spans) : 0,
      rowTo: spans.length ? Math.max(...spans) : 0,
      width: 0,
      leavesWidth: 0,
    };
  };
  const root = buildColumn("", -1);

  const sizeOf = (el: DiagramElement) => rules.sizes[el.type] ?? rules.sizes.default ?? { width: 200, height: 70 };

  // Leaves of one column in one row, in the current order.
  const leafOrder = new Map<string, DiagramElement[]>();   // key `${columnId}|${row}`
  const walk = (col: Column, fn: (c: Column) => void) => { fn(col); col.frames.forEach(f => walk(f, fn)); };
  walk(root, col => {
    for (const leaf of [...col.leaves].sort((a, b) => labelOf(a).localeCompare(labelOf(b)))) {
      const key = `${col.id}|${rowOf(leaf.id)}`;
      (leafOrder.get(key) ?? leafOrder.set(key, []).get(key)!).push(leaf);
    }
  });

  const neighbours = new Map<string, string[]>();
  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
    (neighbours.get(e.from) ?? neighbours.set(e.from, []).get(e.from)!).push(e.to);
    (neighbours.get(e.to) ?? neighbours.set(e.to, []).get(e.to)!).push(e.from);
  }

  // A layer with many elements wraps onto further lines inside its own row rather than
  // running off to one side — fifteen components at 200 wide are a 3,200-pixel strip.
  // The lines are balanced (six at five per line are three and three, not five and one),
  // and an element related to rows above goes on an upper line, one related to rows below
  // on a lower one: otherwise its connectors cross the other lines of its own row. Within
  // a line the row's order (the barycentre's) is kept.
  const maxPerRow = rules.rows?.maxPerRow && rules.rows.maxPerRow > 0 ? rules.rows.maxPerRow : Infinity;
  const lineGap = rules.rows?.lineGap ?? gap;
  const linesOf = (leaves: DiagramElement[]): DiagramElement[][] => {
    if (!leaves.length) return [];
    if (leaves.length <= maxPerRow) return [leaves];
    const count = Math.ceil(leaves.length / maxPerRow);
    const perLine = Math.ceil(leaves.length / count);
    const row = rowOf(leaves[0]!.id);
    const position = new Map(leaves.map((l, i) => [l.id, i]));
    const leaning = (l: DiagramElement) => (neighbours.get(l.id) ?? []).reduce((sum, n) => {
      const other = layerOfLeaf.has(n) ? rowOf(n) : row;
      return sum + Math.sign(other - row);
    }, 0);
    const byLeaning = [...leaves].sort((a, b) => leaning(a) - leaning(b) || position.get(a.id)! - position.get(b.id)!);
    const out: DiagramElement[][] = [];
    for (let i = 0; i < byLeaning.length; i += perLine) {
      out.push(byLeaning.slice(i, i + perLine).sort((a, b) => position.get(a.id)! - position.get(b.id)!));
    }
    return out;
  };
  const lineWidth = (line: DiagramElement[]) => line.reduce((w, l, i) => w + sizeOf(l).width + (i ? gap : 0), 0);
  const lineHeight = (line: DiagramElement[]) => line.reduce((h, l) => Math.max(h, sizeOf(l).height), 0);
  const blockHeight = (leaves: DiagramElement[]) =>
    linesOf(leaves).reduce((h, line, i) => h + lineHeight(line) + (i ? lineGap : 0), 0);
  const rowLeafWidth = (col: Column, row: number) =>
    linesOf(leafOrder.get(`${col.id}|${row}`) ?? []).reduce((w, line) => Math.max(w, lineWidth(line)), 0);
  const measure = (col: Column): number => {
    col.frames.forEach(measure);
    const framesWidth = col.frames.reduce((w, f, i) => w + f.width + (i ? gap : 0), 0);
    let leavesWidth = 0;
    for (let r = 0; r < used.length; r++) leavesWidth = Math.max(leavesWidth, rowLeafWidth(col, r));
    col.leavesWidth = leavesWidth;
    const content = framesWidth + (framesWidth && leavesWidth ? gap : 0) + leavesWidth;
    col.width = col.depth >= 0 ? content + pad.left + pad.right : content;
    return col.width;
  };

  // ── Vertical: row tops, leaving room for frames that open or close there ──────
  const framesOpening = new Array(used.length).fill(0);
  const framesClosing = new Array(used.length).fill(0);
  const openAt = (col: Column, row: number): number =>
    col.frames.reduce((m, f) => Math.max(m, f.rowFrom === row ? 1 + openAt(f, row) : 0), 0);
  const closeAt = (col: Column, row: number): number =>
    col.frames.reduce((m, f) => Math.max(m, f.rowTo === row ? 1 + closeAt(f, row) : 0), 0);
  for (let r = 0; r < used.length; r++) {
    framesOpening[r] = openAt(root, r);
    framesClosing[r] = closeAt(root, r);
  }
  const rowHeight = used.map((_, r) => {
    let h = 0;
    for (const [key, leaves] of leafOrder) if (key.endsWith(`|${r}`)) h = Math.max(h, blockHeight(leaves));
    return h;
  });
  const rowTop: number[] = [];
  for (let r = 0; r < used.length; r++) {
    rowTop[r] = r === 0
      ? rules.margin + framesOpening[0] * pad.top
      : rowTop[r - 1]! + rowHeight[r - 1]! + framesClosing[r - 1] * pad.bottom + gapBefore(r) + framesOpening[r] * pad.top;
  }

  // ── Horizontal placement ──────────────────────────────────────────────────────
  const positions = new Map<string, { x: number; y: number; width: number; height: number; sequence: number }>();
  const frameDepths: number[] = [];
  const place = (col: Column, x: number) => {
    const inner = col.depth >= 0 ? x + pad.left : x;
    let cursor = inner;
    for (const f of col.frames) {
      place(f, cursor);
      cursor += f.width + gap;
    }
    const leavesStart = col.frames.length ? cursor : inner;
    for (let r = 0; r < used.length; r++) {
      const lines = linesOf(leafOrder.get(`${col.id}|${r}`) ?? []);
      // A single line is centred on the row, so a row reads as one line even when a
      // neighbouring group wrapped; wrapped lines stack from the row's top.
      let ly = lines.length === 1 ? rowTop[r]! + Math.round((rowHeight[r]! - lineHeight(lines[0]!)) / 2) : rowTop[r]!;
      for (const line of lines) {
        const lh = lineHeight(line);
        // Centred under the widest line: three actors over nine services sat at the left end,
        // and their relationships to the services on the right crossed the whole view.
        let lx = leavesStart + Math.round((col.leavesWidth - lineWidth(line)) / 2);
        for (const leaf of line) {
          const s = sizeOf(leaf);
          const y = ly + Math.round((lh - s.height) / 2);
          positions.set(leaf.id, { x: lx, y, width: s.width, height: s.height, sequence: rules.zOrder.leaf });
          lx += s.width + gap;
        }
        ly += lh + lineGap;
      }
    }
    if (col.depth >= 0) {
      const opening = openAt(col, col.rowFrom);
      const closing = closeAt(col, col.rowTo);
      const top = rowTop[col.rowFrom]! - (opening + 1) * pad.top;
      const bottom = rowTop[col.rowTo]! + rowHeight[col.rowTo]! + (closing + 1) * pad.bottom;
      positions.set(col.id, {
        x, y: top, width: col.width, height: bottom - top,
        // EA draws a HIGHER sequence further back: outer frames behind inner ones.
        sequence: rules.zOrder.container + (100 - col.depth),
      });
      frameDepths.push(col.depth);
    }
  };

  // ── Barycentre: order each row's leaves toward what they connect to ───────────
  const centreX = (id: string) => {
    const p = positions.get(id);
    return p ? p.x + p.width / 2 : 0;
  };
  const run = () => { positions.clear(); frameDepths.length = 0; measure(root); place(root, rules.margin); };
  run();

  // Row by row, each against rows already settled — down, then up. Reordering every row at
  // once against the old positions makes two connected rows swap together and cross again.
  const rowIndexOf = (id: string) => (layerOfLeaf.has(id) ? rowOf(id) : -1);
  const reorderRow = (row: number, towards: (other: number) => boolean): boolean => {
    let changed = false;
    for (const [key, leaves] of leafOrder) {
      if (!key.endsWith(`|${row}`)) continue;
      const scored = leaves.map(l => {
        const ns = (neighbours.get(l.id) ?? []).filter(n => towards(rowIndexOf(n)));
        return { l, bary: ns.length ? ns.reduce((s, n) => s + centreX(n), 0) / ns.length : centreX(l.id) };
      });
      scored.sort((a, b) => a.bary - b.bary || labelOf(a.l).localeCompare(labelOf(b.l)));
      const next = scored.map(s => s.l);
      if (next.some((l, i) => l !== leaves[i])) { leafOrder.set(key, next); changed = true; }
    }
    if (changed) run();
    return changed;
  };
  for (let pass = 0; pass < BARYCENTRE_PASSES; pass++) {
    let changed = false;
    for (let r = 1; r < used.length; r++) changed = reorderRow(r, o => o >= 0 && o < r) || changed;
    for (let r = used.length - 2; r >= 0; r--) changed = reorderRow(r, o => o > r) || changed;
    if (!changed) break;
  }

  // ── Routes for edges that stay inside one row ───────────────────────────────────
  // A relationship between two elements of the same layer that are NOT neighbours would
  // be drawn straight through everything between them — measured on an ArchiMate view:
  // a component related to three elements of its own row crossed two of them. Such an
  // edge is sent down into the channel below its row (the gap before the next layer),
  // along it, and back up. Several in one channel are staggered so they do not merge.
  const edgeRoutes = new Map<string, Array<{ x: number; y: number }>>();
  const channelUse = new Map<number, number>();
  const CHANNEL_OFFSET = 12;
  const CHANNEL_STAGGER = 8;
  for (const e of edges) {
    if (!layerOfLeaf.has(e.from) || !layerOfLeaf.has(e.to) || e.from === e.to) continue;
    const r = rowOf(e.from);
    if (r !== rowOf(e.to)) continue;
    const a = positions.get(e.from), b = positions.get(e.to);
    if (!a || !b) continue;
    // Only within one LINE of the row: from an upper wrapped line, a drop into the channel
    // below the row would cut straight down through the lines beneath it.
    const lastLineTop = Math.max(...[...layerOfLeaf.keys()].filter(id => rowOf(id) === r).map(id => positions.get(id)?.y ?? 0));
    if (a.y !== b.y || a.y < lastLineTop) continue;
    const [lo, hi] = a.x < b.x ? [a.x, b.x] : [b.x, a.x];
    const blocked = [...layerOfLeaf.keys()].some(id => {
      if (id === e.from || id === e.to || rowOf(id) !== r) return false;
      const p = positions.get(id);
      return !!p && p.y === a.y && p.x > lo && p.x < hi;
    });
    if (!blocked) continue;
    const n = channelUse.get(r) ?? 0;
    channelUse.set(r, n + 1);
    const base = rowTop[r]! + rowHeight[r]! + framesClosing[r] * pad.bottom;
    const limit = r + 1 < used.length ? rowTop[r + 1]! - framesOpening[r + 1] * pad.top - CHANNEL_OFFSET : Infinity;
    const y = Math.min(base + CHANNEL_OFFSET + n * CHANNEL_STAGGER, limit);
    const ax = a.x + a.width / 2, bx = b.x + b.width / 2;
    edgeRoutes.set(`${e.from}->${e.to}`, [
      { x: ax, y: a.y + a.height }, { x: ax, y }, { x: bx, y }, { x: bx, y: b.y + b.height },
    ]);
  }

  // ── Report ────────────────────────────────────────────────────────────────────
  const groups: RowsLayoutResult["groups"] = [];
  walk(root, col => {
    if (col.depth < 0) return;
    const el = byId.get(col.id)!;
    groups.push({ containerId: col.id, label: el.label ?? col.id, members: col.frames.length + col.leaves.length, depth: col.depth });
  });
  const depthOf = (id: string): number => {
    let d = 0;
    let cursor = byId.get(id)?.parentId;
    while (cursor && byId.has(cursor)) { d++; cursor = byId.get(cursor)!.parentId; }
    return d;
  };
  const maxDepth = elements.filter(el => !isFrame(el)).reduce((m, el) => Math.max(m, depthOf(el.id)), 0);

  return {
    positions,
    edgeRoutes,
    groups,
    maxDepth,
    rows: used.map((row, r) => ({
      layer: row.layer,
      ...(row.aspect ? { aspect: row.aspect } : {}),
      elements: [...layerOfLeaf.keys()].filter(id => rowOf(id) === r).length,
    })),
  };
}
