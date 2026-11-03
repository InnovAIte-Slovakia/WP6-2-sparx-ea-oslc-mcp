/**
 * A schematic picture of a diagram, drawn from what the repository stores about it.
 *
 * Why it exists: an agent that builds a diagram through this server never sees it. The
 * layout scorecard reports overlaps and crossings as numbers, but not "this step sits in
 * the wrong lane", "this connector detours around the whole boundary" or "the name runs
 * out of its box" — and a user working in a chat without Enterprise Architect sees nothing
 * at all. PCS serves a diagram image over OSLC only when EA has generated one, which never
 * happens for a diagram nobody opened in the desktop client (measured: 0 of 150 diagrams
 * in the reference model had one).
 *
 * So the server draws its own: boxes where t_diagramobjects places them, names and
 * stereotypes from t_object, connectors along the bend points t_diagramlinks records. It is
 * a schematic, not EA's rendering — no profile icons, no themes, a different font — but
 * every position, size, containment and route is exactly what EA reads.
 *
 * Pure: geometry in, SVG text out. No I/O; the caller does the (read-only) queries.
 */

import type { DiagramConnector, DiagramLink, DiagramObject } from "../db-client.js";

// ── Public shapes ────────────────────────────────────────────────────────────

/** One connector as the picture needs it, whichever table it came from. */
export interface PreviewLink {
  /** con_{GUID} */
  id: string;
  /** el_{GUID} of t_connector.Start_Object_ID */
  source: string;
  /** el_{GUID} of t_connector.End_Object_ID */
  target: string;
  type: string;
  subType?: string;
  stereotype?: string;
  name: string;
  /** t_diagramlinks.Path — "x:-y;" bend points. Empty: EA draws a straight line. */
  path: string;
  /** t_diagramlinks.Geometry — its SX / EX move the line's ends off the boxes' centres. */
  geometry?: string;
  /** t_connector.SeqNo — message order on a sequence diagram. */
  seqNo?: number | null;
}

export interface DiagramSvgInput {
  name: string;
  /** t_diagram.Diagram_Type */
  diagramType: string;
  objects: DiagramObject[];
  links: PreviewLink[];
  /**
   * The knowledge base's textSizing — the glyph width and line height the layout sized every box
   * by. The preview draws its font at the size that makes its glyphs that wide, so a box that
   * overflows here overflows by the layout's own measure. Omitted: the preview's own defaults.
   */
  text?: { charWidth: number; lineHeight: number };
}

export interface DiagramSvg {
  svg: string;
  /** Canvas size in SVG units (= EA diagram units). */
  width: number;
  height: number;
  drawn: { objects: number; links: number };
  /**
   * What could not be drawn: objects with no area (EA stores some markers that way) and
   * connectors whose other end is not on this diagram.
   */
  skipped: { objects: number; links: number };
}

// ── Layout constants ─────────────────────────────────────────────────────────

/** The font the PNG step embeds (see png.ts). Named first so the SVG measures what it gets. */
export const PREVIEW_FONT_FAMILY = "DejaVu Sans";
const FONT_STACK = `${PREVIEW_FONT_FAMILY}, Arial, sans-serif`;
/** Average advance of DejaVu Sans, in em. Deliberately generous: overflow beats a cut name. */
const GLYPH_EM = 0.6;
// Set per drawing from DiagramSvgInput.text (renderDiagramSvg is synchronous, so one drawing
// never sees another's): the font drawn just as wide as the layout measured its glyphs.
let FONT_SIZE = 11;
let SMALL_FONT_SIZE = 10;
let LINE_HEIGHT = 13;

function useTextMetrics(text: DiagramSvgInput["text"]): void {
  FONT_SIZE = text ? Math.round((text.charWidth / GLYPH_EM) * 10) / 10 : 11;
  SMALL_FONT_SIZE = Math.round(FONT_SIZE * 10 / 11 * 10) / 10;
  LINE_HEIGHT = text ? text.lineHeight : 13;
}
const MAX_LABEL_LINES = 5;
const MARGIN = 20;
const TITLE_HEIGHT = 26;
const LIFELINE_HEAD_HEIGHT = 50;
const MESSAGE_GAP = 32;

const INK = "#333333";
const MUTED = "#5f6673";
const FRAME_STROKE = "#7d8696";

/** Always drawn as a frame: label top-left, painted behind whatever lies inside. */
const FRAME_TYPES: ReadonlySet<string> = new Set([
  "Boundary", "Package", "ActivityPartition", "Partition", "InteractionFragment",
  "Region", "ExpansionRegion", "InterruptibleActivityRegion", "DiagramFrame",
]);

/** A frame only when another object lies inside it; on its own it is an ordinary box. */
const CONTAINER_TYPES: ReadonlySet<string> = new Set([
  "Component", "Node", "Device", "ExecutionEnvironment", "StateMachine", "Activity", "Class",
]);

/**
 * ArchiMate layer colours, keyed by the stereotype prefix EA's ArchiMate 3 profile uses.
 * The same convention the specification's examples follow, so a misplaced layer is visible.
 */
const ARCHIMATE_FILLS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^ArchiMate_(Business|Contract|Product|Representation)/, "#fff8c4"],
  [/^ArchiMate_(Application|DataObject)/, "#cdeffd"],
  [/^ArchiMate_(Node|Device|SystemSoftware|Technology|CommunicationNetwork|Path|Artifact|Equipment|Facility|DistributionNetwork|Material)/, "#d6f5d1"],
  [/^ArchiMate_(Stakeholder|Driver|Assessment|Goal|Outcome|Principle|Requirement|Constraint|Meaning|Value)/, "#e6dcfa"],
  [/^ArchiMate_(Capability|Resource|ValueStream|CourseOfAction)/, "#f9e3c8"],
  [/^ArchiMate_(WorkPackage|Deliverable|Plateau|Gap|ImplementationEvent)/, "#fde3e1"],
];
const DEFAULT_FILL = "#fff9e0";

// ── Entry points ─────────────────────────────────────────────────────────────

/**
 * The connectors EA draws on a diagram: every t_diagramlinks row that is not hidden, plus
 * every model connector between two of the diagram's elements that has no row yet — EA
 * shows those as a straight line. A row marked hidden stays hidden.
 */
export function linksFromDiagram(rows: DiagramLink[], modelConnectors: DiagramConnector[] = []): PreviewLink[] {
  const hasRow = new Set(rows.map(r => r.connectorGuid));
  const drawnRows = rows
    .filter(r => !r.hidden)
    .map(r => ({ ...previewLink(r.connectorGuid, r, r.path, r.seqNo), ...(r.geometry ? { geometry: r.geometry } : {}) }));
  const implicit = modelConnectors
    .filter(c => !hasRow.has(c.connectorGuid))
    .map(c => previewLink(c.connectorGuid, c, "", null));
  return [...drawnRows, ...implicit];
}

export function renderDiagramSvg(input: DiagramSvgInput): DiagramSvg {
  useTextMetrics(input.text);
  const objects = input.objects.filter(o => o.logicalWidth > 0 && o.logicalHeight > 0);
  const skippedObjects = input.objects.length - objects.length;
  if (objects.length === 0) return emptyDiagram(input, skippedObjects);

  const isSequence = input.diagramType === "Sequence";
  const frames = new Set(objects.filter(o => isFrame(o, objects)).map(o => o.elementGuid));
  const byGuid = new Map(objects.map(o => [o.elementGuid, o]));
  const links = input.links.filter(l => byGuid.has(l.source) && byGuid.has(l.target));
  // On a sequence diagram the messages are drawn in order between lifelines; anything else
  // there (a note link, a dependency) is an ordinary line.
  const messages = isSequence ? links.filter(l => l.type === "Sequence") : [];
  const lines = links.filter(l => !messages.includes(l));

  // Canvas: EA's coordinates shifted so the drawing starts at the margin. Bend points count —
  // a connector detouring outside every box is exactly what the picture must not clip.
  const bends = lines.flatMap(l => parsePath(l.path));
  // An actor's name runs wider than its figure (see drawObject), so it counts too: an actor at
  // the left edge lost the start of its name ("cepcia (Reception)").
  const overhang = (o: DiagramObject): number =>
    classify(o, frames.has(o.elementGuid), isSequence) === "actor"
      ? Math.max(0, (Math.max(...actorLabelLines(o).map(line => textWidth(line, FONT_SIZE))) - o.logicalWidth) / 2)
      : 0;
  const minX = Math.min(...objects.map(o => o.logicalLeft - overhang(o)), ...bends.map(p => p.x));
  const minY = Math.min(...objects.map(o => o.logicalTop), ...bends.map(p => p.y));
  const offset = { x: MARGIN - minX, y: MARGIN + TITLE_HEIGHT - minY };
  const boxOf = (o: DiagramObject): Rect => ({
    x: o.logicalLeft + offset.x, y: o.logicalTop + offset.y, w: o.logicalWidth, h: o.logicalHeight,
  });

  let right = Math.max(...objects.map(o => boxOf(o).x + o.logicalWidth + overhang(o)), ...bends.map(p => p.x + offset.x));
  let bottom = Math.max(...objects.map(o => boxOf(o).y + o.logicalHeight), ...bends.map(p => p.y + offset.y));

  // EA paints a HIGHER t_diagramobjects.Sequence further back, and a frame behind its content.
  const paintOrder = [...objects].sort((a, b) =>
    Number(frames.has(b.elementGuid)) - Number(frames.has(a.elementGuid)) ||
    b.sequence - a.sequence ||
    area(b) - area(a));

  const shapeOf = new Map(objects.map(o => [o.elementGuid, classify(o, frames.has(o.elementGuid), isSequence)]));
  const frameObjects = paintOrder.filter(o => frames.has(o.elementGuid));
  const body: string[] = [
    ...frameObjects.map(o => drawFrame(o, boxOf(o))),
    // A frame's name goes on top of every other frame: lanes are drawn over their pool and
    // would otherwise hide the pool's name.
    ...frameObjects.map(o => frameLabel(o, boxOf(o))),
    ...paintOrder.filter(o => !frames.has(o.elementGuid)).map(o => drawObject(o, boxOf(o), shapeOf.get(o.elementGuid)!)),
  ];

  for (const l of lines) {
    const s = byGuid.get(l.source)!;
    const t = byGuid.get(l.target)!;
    body.push(drawLink(l, boxOf(s), shapeOf.get(s.elementGuid)!, boxOf(t), shapeOf.get(t.elementGuid)!, offset));
  }
  if (messages.length) {
    const ordered = [...messages].sort((a, b) => (a.seqNo ?? 0) - (b.seqNo ?? 0));
    const lifelines = objects.filter(o => shapeOf.get(o.elementGuid) === "lifeline");
    const firstY = Math.max(...lifelines.map(o => boxOf(o).y + Math.min(LIFELINE_HEAD_HEIGHT, o.logicalHeight))) + MESSAGE_GAP;
    ordered.forEach((l, i) =>
      body.push(drawMessage(l, boxOf(byGuid.get(l.source)!), boxOf(byGuid.get(l.target)!), firstY + i * MESSAGE_GAP, i)));
    bottom = Math.max(bottom, firstY + (ordered.length - 1) * MESSAGE_GAP + LINE_HEIGHT);
  }

  right = Math.max(right, MARGIN + textWidth(input.name, 13) + 200);
  const width = Math.ceil(right + MARGIN);
  const height = Math.ceil(bottom + MARGIN);
  const header = titleBar(input, width);

  return {
    svg: svgDocument(width, height, [...header, ...body]),
    width,
    height,
    drawn: { objects: objects.length, links: links.length },
    skipped: { objects: skippedObjects, links: input.links.length - links.length },
  };
}

// ── Connector notation ───────────────────────────────────────────────────────

export type Marker = "none" | "open" | "filled" | "triangle" | "diamond" | "filledDiamond";

export interface ConnectorNotation {
  dashed: boolean;
  /** Marker at the source end. */
  start: Marker;
  /** Marker at the target end. */
  end: Marker;
  /** Text shown on the line when the connector has no name of its own. */
  keyword?: string;
}

/**
 * UML notation for the connector types EA stores. SubType matters: EA keeps composition as
 * an Aggregation with SubType 'Strong', and include/extend as a UseCase connector with
 * SubType 'Includes' / 'Extends'.
 */
export function connectorNotation(type: string, subType?: string, stereotype?: string): ConnectorNotation {
  // The default BPMN flow carries no label in EA either; on every arrow it is only noise.
  const keyword = stereotype && shortName(stereotype) !== "SequenceFlow" ? `«${displayStereotype(stereotype)}»` : undefined;
  const withKeyword = (notation: Omit<ConnectorNotation, "keyword">, fallback?: string): ConnectorNotation => {
    const label = keyword ?? fallback;
    return label ? { ...notation, keyword: label } : notation;
  };

  switch (type) {
    case "Generalization":
      return withKeyword({ dashed: false, start: "none", end: "triangle" });
    case "Realisation": case "Realization":
      return withKeyword({ dashed: true, start: "none", end: "triangle" });
    case "Aggregation":
      return withKeyword({ dashed: false, start: "none", end: subType === "Strong" ? "filledDiamond" : "diamond" });
    case "UseCase":
      if (subType === "Includes") return withKeyword({ dashed: true, start: "none", end: "open" }, "«include»");
      if (subType === "Extends") return withKeyword({ dashed: true, start: "none", end: "open" }, "«extend»");
      return withKeyword({ dashed: false, start: "none", end: "none" });
    case "Dependency": case "Abstraction": case "Package": case "Substitution":
      return withKeyword({ dashed: true, start: "none", end: "open" });
    case "Usage":
      return withKeyword({ dashed: true, start: "none", end: "open" }, "«use»");
    case "InformationFlow":
      return withKeyword({ dashed: true, start: "none", end: "filled" }, "«flow»");
    case "ControlFlow": case "ObjectFlow": case "StateFlow": case "InterruptFlow": case "Sequence":
      return withKeyword({ dashed: false, start: "none", end: "filled" });
    case "NoteLink":
      return { dashed: true, start: "none", end: "none" };
    case "Association": case "Assembly": case "Connector": case "Delegate": case "Nesting":
    case "CommunicationPath": case "Collaboration":
      return withKeyword({ dashed: false, start: "none", end: "none" });
    default:
      return withKeyword({ dashed: false, start: "none", end: "open" });
  }
}

/** "652:-102;652:-537;" → bend points in logical (positive-Y) coordinates; junk is ignored. */
export function parsePath(path: string): Point[] {
  return path.split(";").flatMap(pair => {
    const [x, y] = pair.split(":").map(part => Number(part.trim()));
    return pair.includes(":") && Number.isFinite(x) && Number.isFinite(y) ? [{ x: x!, y: -y! }] : [];
  });
}

// ── Objects ──────────────────────────────────────────────────────────────────

interface Point { x: number; y: number }
interface Rect { x: number; y: number; w: number; h: number }

type Shape =
  | "frame" | "lifeline" | "actor" | "useCase" | "diamond" | "bar"
  | "initial" | "startEvent" | "endEvent" | "intermediateEvent" | "note" | "rounded" | "box";

function isFrame(o: DiagramObject, all: DiagramObject[]): boolean {
  if (FRAME_TYPES.has(o.elementType) || /^(Pool|Lane)$/i.test(shortName(o.elementStereotype))) return true;
  if (!CONTAINER_TYPES.has(o.elementType)) return false;
  return all.some(c => c !== o &&
    c.logicalLeft >= o.logicalLeft && c.logicalTop >= o.logicalTop &&
    c.logicalLeft + c.logicalWidth <= o.logicalLeft + o.logicalWidth &&
    c.logicalTop + c.logicalHeight <= o.logicalTop + o.logicalHeight);
}

/** Decided from type and stereotype only — never from the element's name. */
function classify(o: DiagramObject, frame: boolean, isSequence: boolean): Shape {
  const type = o.elementType;
  const stereotype = shortName(o.elementStereotype);
  if (frame) return "frame";
  if (type === "Note" || type === "Text") return "note";
  if (isSequence) return "lifeline";
  if (type === "Actor" || stereotype === "ArchiMate_BusinessActor") return "actor";
  if (type === "UseCase") return "useCase";
  if (type === "Decision" || type === "MergeNode" || /Gateway$|^ArchiMate_Junction$/.test(stereotype)) return "diamond";
  if (type === "Synchronization") return "bar";
  // Initial and final pseudostates are both StateNode; telling them apart needs
  // t_object.NType, which the preview does not read. Both draw as a filled circle with
  // their name underneath.
  if (type === "StateNode") return "initial";
  if (stereotype === "StartEvent") return "startEvent";
  if (stereotype === "EndEvent") return "endEvent";
  if (/IntermediateEvent$/.test(stereotype)) return "intermediateEvent";
  if (/^(Action|Activity|State|StateMachine)$/.test(type) ||
      /^(Activity|Task|SubProcess)$|^ArchiMate_\w*(Process|Function|Service|Event|Interaction)$/.test(stereotype)) {
    return "rounded";
  }
  return "box";
}

function drawObject(o: DiagramObject, r: Rect, shape: Shape): string {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  switch (shape) {
    case "frame":
      return drawFrame(o, r) + frameLabel(o, r);
    case "lifeline": {
      const head = { ...r, h: Math.min(LIFELINE_HEAD_HEIGHT, r.h) };
      return `<line x1="${n(cx)}" y1="${n(head.y + head.h)}" x2="${n(cx)}" y2="${n(r.y + r.h)}" stroke="#8a8f99" stroke-dasharray="5 4"/>` +
        rect(head, DEFAULT_FILL, "#6b5d2a") + centredLabel(labelLines(o, head.w - 8), cx, head.y + head.h / 2);
    }
    case "actor": {
      const s = Math.min(r.h * 0.75, 46);
      const top = r.y + 2;
      return `<g stroke="${INK}" fill="none">` +
        `<circle cx="${n(cx)}" cy="${n(top + s * 0.15)}" r="${n(s * 0.15)}"/>` +
        `<line x1="${n(cx)}" y1="${n(top + s * 0.3)}" x2="${n(cx)}" y2="${n(top + s * 0.7)}"/>` +
        `<line x1="${n(cx - s * 0.3)}" y1="${n(top + s * 0.45)}" x2="${n(cx + s * 0.3)}" y2="${n(top + s * 0.45)}"/>` +
        `<line x1="${n(cx)}" y1="${n(top + s * 0.7)}" x2="${n(cx - s * 0.25)}" y2="${n(top + s)}"/>` +
        `<line x1="${n(cx)}" y1="${n(top + s * 0.7)}" x2="${n(cx + s * 0.25)}" y2="${n(top + s)}"/></g>` +
        // EA lets an actor's name run wider than the figure.
        stackedLabel(actorLabelLines(o), cx, top + s + LINE_HEIGHT);
    }
    case "useCase":
      return `<ellipse cx="${n(cx)}" cy="${n(cy)}" rx="${n(r.w / 2)}" ry="${n(r.h / 2)}" fill="${DEFAULT_FILL}" stroke="#6b5d2a"/>` +
        centredLabel(labelLines(o, r.w * 0.8), cx, cy);
    case "diamond":
      return `<polygon points="${n(cx)},${n(r.y)} ${n(r.x + r.w)},${n(cy)} ${n(cx)},${n(r.y + r.h)} ${n(r.x)},${n(cy)}" fill="#ffffff" stroke="${INK}"/>` +
        captionBelow(o, cx, r);
    case "bar":
      return `<rect x="${n(r.x)}" y="${n(r.y)}" width="${n(r.w)}" height="${n(r.h)}" fill="#222222"/>`;
    case "initial":
      return circle(cx, cy, Math.min(r.w, r.h) / 2, "#333333", 1) + captionBelow(o, cx, r);
    case "startEvent":
      return circle(cx, cy, Math.min(r.w, r.h) / 2, "#ffffff", 1.5) + captionBelow(o, cx, r);
    case "endEvent":
      return circle(cx, cy, Math.min(r.w, r.h) / 2, "#ffffff", 3.5) + captionBelow(o, cx, r);
    case "intermediateEvent":
      return circle(cx, cy, Math.min(r.w, r.h) / 2, "#ffffff", 1.5) +
        circle(cx, cy, Math.min(r.w, r.h) / 2 - 3, "none", 1.5) + captionBelow(o, cx, r);
    case "note": {
      const fold = 10;
      return `<path d="M${n(r.x)},${n(r.y)} H${n(r.x + r.w - fold)} L${n(r.x + r.w)},${n(r.y + fold)} V${n(r.y + r.h)} H${n(r.x)} Z" fill="#fffbe6" stroke="#998a4a"/>` +
        (o.elementName ? centredLabel(wrap(o.elementName, r.w - 10), cx, cy) : "");
    }
    case "rounded":
      return rect(r, fillFor(o), "#4a5568", 8) + centredLabel(labelLines(o, r.w - 10), cx, cy);
    case "box":
      return rect(r, fillFor(o), "#4a5568") + centredLabel(labelLines(o, r.w - 10), cx, cy);
  }
}

function drawFrame(o: DiagramObject, r: Rect): string {
  const fill = /Lane|Partition/.test(o.elementType + shortName(o.elementStereotype)) ? "#f4f7fb" : "#fafafa";
  return rect(r, fill, FRAME_STROKE);
}

function frameLabel(o: DiagramObject, r: Rect): string {
  const lines = labelLines(o, r.w - 12);
  return lines.map((line, i) =>
    text(r.x + 6, r.y + 14 + i * LINE_HEIGHT, line, { bold: i === lines.length - 1 && !isKeyword(line), muted: isKeyword(line) })).join("");
}

function fillFor(o: DiagramObject): string {
  const stereotype = shortName(o.elementStereotype);
  return ARCHIMATE_FILLS.find(([pattern]) => pattern.test(stereotype))?.[1] ?? DEFAULT_FILL;
}

function labelLines(o: DiagramObject, maxWidth: number): string[] {
  const keyword = o.elementStereotype ? wrap(`«${displayStereotype(o.elementStereotype)}»`, maxWidth) : [];
  return [...keyword, ...wrap(o.elementName || `(${o.elementType})`, maxWidth)];
}

/** An actor's name, wrapped wider than the figure as EA draws it. */
function actorLabelLines(o: DiagramObject): string[] {
  return labelLines(o, Math.max(o.logicalWidth * 3, 120));
}

function captionBelow(o: DiagramObject, cx: number, r: Rect): string {
  return o.elementName ? text(cx, r.y + r.h + 12, o.elementName, { anchor: "middle", size: SMALL_FONT_SIZE, muted: true }) : "";
}

// ── Connectors ───────────────────────────────────────────────────────────────

function drawLink(l: PreviewLink, s: Rect, sShape: Shape, t: Rect, tShape: Shape, offset: Point): string {
  const bends = parsePath(l.path).map(p => ({ x: p.x + offset.x, y: p.y + offset.y }));
  // As EA draws it: from the source's centre plus SX to the target's centre plus EX, through the
  // bends, cut at the outlines (checked in the EA client). The vertical offsets stay at the
  // centre until their sign is checked.
  const { sx, ex } = endOffsets(l.geometry);
  const from = { x: centre(s).x + sx, y: centre(s).y };
  const to = { x: centre(t).x + ex, y: centre(t).y };
  const start = exitPoint(s, sShape, from, bends[0] ?? to);
  const end = exitPoint(t, tShape, to, bends[bends.length - 1] ?? from);
  const points = [start, ...bends, end];
  const notation = connectorNotation(l.type, l.subType, l.stereotype);

  const d = points.map((p, i) => `${i ? "L" : "M"}${n(p.x)},${n(p.y)}`).join(" ");
  let svg = `<path d="${d}" fill="none" stroke="${INK}"${notation.dashed ? ' stroke-dasharray="6 4"' : ""}/>`;
  svg += marker(notation.end, end, points[points.length - 2]!);
  svg += marker(notation.start, start, points[1]!);

  const label = l.name || notation.keyword;
  if (label) {
    // Middle of the middle segment: on a routed connector that is the visible run, not a bend.
    const i = Math.max(1, Math.floor(points.length / 2));
    const a = points[i - 1]!, b = points[i]!;
    svg += text((a.x + b.x) / 2, (a.y + b.y) / 2 - 4, label, { anchor: "middle", size: SMALL_FONT_SIZE, halo: true });
  }
  return svg;
}

/**
 * A message at a fixed vertical step. The ORDER is t_connector.SeqNo, as EA numbers the
 * messages; the spacing is schematic.
 */
function drawMessage(l: PreviewLink, s: Rect, t: Rect, y: number, index: number): string {
  const x1 = s.x + s.w / 2;
  const x2 = t.x + t.w / 2;
  const reply = l.subType === "Return" || /return|reply/i.test(l.stereotype ?? "");
  const label = /^\s*\d+\s*[:.]/.test(l.name) ? l.name : `${index + 1}: ${l.name}`;

  if (Math.abs(x1 - x2) < 1) {
    const loop = 30, drop = 14;
    return `<path d="M${n(x1)},${n(y)} h${loop} v${drop} h-${loop}" fill="none" stroke="${INK}"/>` +
      marker("filled", { x: x1, y: y + drop }, { x: x1 + loop, y: y + drop }) +
      text(x1 + loop + 6, y + 10, label, { size: SMALL_FONT_SIZE });
  }
  return `<line x1="${n(x1)}" y1="${n(y)}" x2="${n(x2)}" y2="${n(y)}" stroke="${INK}"${reply ? ' stroke-dasharray="6 4"' : ""}/>` +
    marker(reply ? "open" : "filled", { x: x2, y }, { x: x1, y }) +
    text((x1 + x2) / 2, y - 4, label, { anchor: "middle", size: SMALL_FONT_SIZE });
}

/** A marker whose tip sits at `tip`, oriented along the segment arriving from `from`. */
function marker(kind: Marker, tip: Point, from: Point): string {
  if (kind === "none") return "";
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
  const at = (back: number, side: number) =>
    `${n(tip.x - back * Math.cos(angle) - side * Math.sin(angle))},${n(tip.y - back * Math.sin(angle) + side * Math.cos(angle))}`;
  const t = `${n(tip.x)},${n(tip.y)}`;
  switch (kind) {
    case "open": return `<polyline points="${at(10, -5)} ${t} ${at(10, 5)}" fill="none" stroke="${INK}"/>`;
    case "filled": return `<polygon points="${at(10, -4.5)} ${t} ${at(10, 4.5)}" fill="${INK}"/>`;
    case "triangle": return `<polygon points="${at(13, -7)} ${t} ${at(13, 7)}" fill="#ffffff" stroke="${INK}"/>`;
    case "diamond": return `<polygon points="${at(8, -5)} ${t} ${at(8, 5)} ${at(16, 0)}" fill="#ffffff" stroke="${INK}"/>`;
    case "filledDiamond": return `<polygon points="${at(8, -5)} ${t} ${at(8, 5)} ${at(16, 0)}" fill="${INK}" stroke="${INK}"/>`;
  }
}

const centre = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Where the line from the centre of a shape towards `towards` leaves its outline. */
/** SX and EX of a t_diagramlinks.Geometry; 0 when absent. */
function endOffsets(geometry: string | undefined): { sx: number; ex: number } {
  const read = (key: string) => Number(new RegExp(`(?:^|;)${key}=(-?[0-9]+)`).exec(geometry ?? "")?.[1] ?? 0);
  return { sx: read("SX"), ex: read("EX") };
}

/**
 * Where a line from `anchor` (inside the box) towards `towards` leaves the box. At the centre
 * it is the shape's own border point; off the centre the shape is taken as its rectangle.
 */
function exitPoint(r: Rect, shape: Shape, anchor: Point, towards: Point): Point {
  const c = centre(r);
  if (anchor.x === c.x && anchor.y === c.y) return borderPoint(r, shape, towards);
  const vx = towards.x - anchor.x, vy = towards.y - anchor.y;
  const hits = [
    vx > 0 ? (r.x + r.w - anchor.x) / vx : vx < 0 ? (r.x - anchor.x) / vx : Infinity,
    vy > 0 ? (r.y + r.h - anchor.y) / vy : vy < 0 ? (r.y - anchor.y) / vy : Infinity,
  ].filter(t => t >= 0);
  const t = Math.min(1, ...hits);
  return { x: anchor.x + vx * t, y: anchor.y + vy * t };
}

function borderPoint(r: Rect, shape: Shape, towards: Point): Point {
  const c = centre(r);
  const vx = towards.x - c.x;
  const vy = towards.y - c.y;
  if (vx === 0 && vy === 0) return c;
  const round = shape === "useCase" || shape === "initial" || shape.endsWith("Event");
  const scale = round
    ? 1 / Math.hypot(vx / (r.w / 2), vy / (r.h / 2))
    : Math.min(vx === 0 ? Infinity : r.w / 2 / Math.abs(vx), vy === 0 ? Infinity : r.h / 2 / Math.abs(vy));
  const s = Math.min(scale, 1);
  return { x: c.x + vx * s, y: c.y + vy * s };
}

function previewLink(
  id: string,
  c: { sourceGuid: string; targetGuid: string; connectorType: string; connectorName: string; subType?: string; stereotype?: string },
  path: string,
  seqNo: number | null
): PreviewLink {
  return {
    id, source: c.sourceGuid, target: c.targetGuid, type: c.connectorType, name: c.connectorName, path, seqNo,
    ...(c.subType ? { subType: c.subType } : {}),
    ...(c.stereotype ? { stereotype: c.stereotype } : {}),
  };
}

// ── Text ─────────────────────────────────────────────────────────────────────

/**
 * Greedy word wrap on an average glyph width. A word longer than the line is kept whole:
 * the estimate is not EA's font metrics, and cutting a name would show a defect that is
 * not in the model.
 */
function wrap(value: string, maxWidth: number): string[] {
  const perLine = Math.max(4, Math.floor(maxWidth / (FONT_SIZE * GLYPH_EM)));
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(/\s+/).filter(Boolean)) {
    if (!line) line = word;
    else if (line.length + 1 + word.length <= perLine) line += " " + word;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  return lines.length > MAX_LABEL_LINES ? [...lines.slice(0, MAX_LABEL_LINES - 1), "…"] : lines;
}

const textWidth = (value: string, size: number) => value.length * size * GLYPH_EM;
const isKeyword = (line: string) => line.startsWith("«");

function centredLabel(lines: string[], cx: number, cy: number): string {
  return stackedLabel(lines, cx, cy - ((lines.length - 1) * LINE_HEIGHT) / 2 + 4);
}

function stackedLabel(lines: string[], cx: number, firstBaseline: number): string {
  return lines.map((line, i) => text(cx, firstBaseline + i * LINE_HEIGHT, line, {
    anchor: "middle", ...(isKeyword(line) ? { size: SMALL_FONT_SIZE, muted: true } : {}),
  })).join("");
}

function text(
  x: number, y: number, value: string,
  opts: { anchor?: "middle" | "end"; size?: number; bold?: boolean; muted?: boolean; halo?: boolean } = {}
): string {
  const attrs = [
    `x="${n(x)}"`, `y="${n(y)}"`, `font-size="${opts.size ?? FONT_SIZE}"`,
    opts.anchor ? `text-anchor="${opts.anchor}"` : "",
    opts.bold ? 'font-weight="bold"' : "",
    `fill="${opts.muted ? MUTED : INK}"`,
    // A white outline keeps a label readable where it crosses a line.
    opts.halo ? 'paint-order="stroke" stroke="#ffffff" stroke-width="3"' : "",
  ].filter(Boolean).join(" ");
  return `<text ${attrs}>${escapeXml(value)}</text>`;
}

// ── SVG primitives ───────────────────────────────────────────────────────────

function rect(r: Rect, fill: string, stroke: string, radius = 0): string {
  return `<rect x="${n(r.x)}" y="${n(r.y)}" width="${n(r.w)}" height="${n(r.h)}"${radius ? ` rx="${radius}"` : ""} fill="${fill}" stroke="${stroke}"/>`;
}

function circle(cx: number, cy: number, radius: number, fill: string, strokeWidth: number): string {
  return `<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(Math.max(radius, 1))}" fill="${fill}" stroke="${INK}" stroke-width="${strokeWidth}"/>`;
}

function titleBar(input: DiagramSvgInput, width: number): string[] {
  return [
    text(MARGIN, MARGIN + 4, input.name, { size: 13, bold: true }),
    text(width - MARGIN, MARGIN + 4, `${input.diagramType} · schematic preview`, { anchor: "end", size: SMALL_FONT_SIZE, muted: true }),
  ];
}

function emptyDiagram(input: DiagramSvgInput, skippedObjects: number): DiagramSvg {
  const width = Math.ceil(Math.max(360, MARGIN * 2 + textWidth(input.name, 13) + 200));
  const height = 100;
  const body = [...titleBar(input, width), text(MARGIN, 70, "No objects on this diagram.", { muted: true })];
  return {
    svg: svgDocument(width, height, body),
    width, height,
    drawn: { objects: 0, links: 0 },
    skipped: { objects: skippedObjects, links: input.links.length },
  };
}

function svgDocument(width: number, height: number, body: string[]): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT_STACK}">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>\n${body.join("\n")}\n</svg>`;
}

// ── Small helpers ────────────────────────────────────────────────────────────

const area = (o: DiagramObject) => o.logicalWidth * o.logicalHeight;

/**
 * The stereotype as a reader knows it. ArchiMate elements carry EA's technical names
 * ("ArchiMate_ApplicationFunction"); the specification calls that an "Application Function",
 * and as two words it also wraps inside the box instead of running over its neighbours.
 */
function displayStereotype(stereotype: string): string {
  const name = shortName(stereotype);
  return name.startsWith("ArchiMate_")
    ? name.slice("ArchiMate_".length).replace(/([a-z])([A-Z])/g, "$1 $2")
    : name;
}

/** "BPMN2.0::StartEvent" → "StartEvent". EA stores either form. */
function shortName(stereotype: string | undefined | null): string {
  return (stereotype ?? "").replace(/^.*::/, "");
}

/** One decimal is below a pixel at any zoom we render; it keeps the SVG small and stable. */
function n(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/** Text content and attribute values; strips control characters XML 1.0 does not allow. */
export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
