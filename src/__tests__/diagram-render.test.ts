/**
 * Diagram preview: the pure drawing, the connector selection, the orchestration over a fake
 * repository, and the real PNG rasteriser (WebAssembly — no database or PCS involved).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DiagramConnector, DiagramInfo, DiagramLink, DiagramObject } from "../db-client.js";
import {
  connectorNotation, escapeXml, linksFromDiagram, parsePath, PreviewLink, renderDiagramSvg,
} from "../render/diagram-svg.js";
import { DiagramNotFoundError, DiagramReader, renderDiagramPreview } from "../render/diagram-preview.js";
import { fitZoom } from "../render/png.js";

const DG = "dg_{11111111-1111-1111-1111-111111111111}";

function obj(guid: string, name: string, type: string, left: number, top: number, width: number, height: number,
  extra: Partial<DiagramObject> = {}): DiagramObject {
  return {
    diagramObjectId: `do_1_${guid}`, diagramIntId: 1, objectIntId: 1, instanceId: 1,
    elementGuid: guid, elementName: name, elementType: type,
    diagramGuid: DG, diagramName: "D",
    rectLeft: left, rectTop: -top, rectRight: left + width, rectBottom: -(top + height),
    logicalLeft: left, logicalTop: top, logicalWidth: width, logicalHeight: height,
    duid: null, objectStyle: null, elementStereotype: "", sequence: 1, diagramType: "Logical",
    parentGuid: null, parentType: null, classifierGuid: null, classifierName: null,
    ...extra,
  };
}

function link(id: string, source: string, target: string, extra: Partial<PreviewLink> = {}): PreviewLink {
  return { id, source, target, type: "Association", name: "", path: "", ...extra };
}

function row(id: string, source: string, target: string, extra: Partial<DiagramLink> = {}): DiagramLink {
  return {
    diagramId: 1, connectorId: 1, connectorGuid: id, connectorType: "Dependency", connectorName: "",
    seqNo: null, sourceGuid: source, targetGuid: target, geometry: "", style: "", path: "", hidden: 0, ...extra,
  };
}

const svgOf = (objects: DiagramObject[], links: PreviewLink[] = [], diagramType = "Logical") =>
  renderDiagramSvg({ name: "Test diagram", diagramType, objects, links });

describe("parsePath", () => {
  it("reads EA's x:-y; bend points into positive-Y coordinates", () => {
    assert.deepEqual(parsePath("652:-102;652:-537;"), [{ x: 652, y: 102 }, { x: 652, y: 537 }]);
  });

  it("ignores empty and malformed pairs", () => {
    assert.deepEqual(parsePath(""), []);
    assert.deepEqual(parsePath(";;10:-20;abc;5:x;"), [{ x: 10, y: 20 }]);
  });
});

describe("connectorNotation", () => {
  it("reads composition from Aggregation + SubType Strong", () => {
    assert.equal(connectorNotation("Aggregation", "Strong").end, "filledDiamond");
    assert.equal(connectorNotation("Aggregation").end, "diamond");
  });

  it("reads include / extend from the UseCase SubType", () => {
    assert.deepEqual(connectorNotation("UseCase", "Includes"), { dashed: true, start: "none", end: "open", keyword: "«include»" });
    assert.equal(connectorNotation("UseCase", "Extends").keyword, "«extend»");
    assert.equal(connectorNotation("UseCase").dashed, false);
  });

  it("prefers the stereotype as the keyword, named as the reader knows it", () => {
    assert.equal(connectorNotation("Dependency", undefined, "ArchiMate3::ArchiMate_Serving").keyword, "«Serving»");
    assert.equal(connectorNotation("ControlFlow", undefined, "BPMN2.0::SequenceFlow").keyword, undefined);
    assert.equal(connectorNotation("ControlFlow", undefined, "BPMN2.0::MessageFlow").keyword, "«MessageFlow»");
    assert.equal(connectorNotation("Usage", undefined, "call").keyword, "«call»");
    assert.equal(connectorNotation("Usage").keyword, "«use»");
  });

  it("draws realisation dashed with a hollow triangle", () => {
    assert.deepEqual(connectorNotation("Realisation"), { dashed: true, start: "none", end: "triangle" });
  });
});

describe("linksFromDiagram", () => {
  const A = "el_A", B = "el_B";

  it("keeps a row's route and order", () => {
    const [l] = linksFromDiagram([row("con_1", A, B, { path: "1:-2;", seqNo: 3, subType: "Strong", stereotype: "x" })]);
    assert.deepEqual(l, { id: "con_1", source: A, target: B, type: "Dependency", name: "", path: "1:-2;", seqNo: 3, subType: "Strong", stereotype: "x" });
  });

  it("adds a model connector that has no row, as EA does, with no route", () => {
    const model: DiagramConnector[] = [{ connectorId: 2, connectorGuid: "con_2", connectorName: "n", connectorType: "Association", sourceGuid: A, targetGuid: B }];
    const links = linksFromDiagram([], model);
    assert.equal(links.length, 1);
    assert.equal(links[0]!.path, "");
  });

  it("keeps a hidden row hidden even though the model connector exists", () => {
    const model: DiagramConnector[] = [{ connectorId: 1, connectorGuid: "con_1", connectorName: "", connectorType: "Association", sourceGuid: A, targetGuid: B }];
    assert.deepEqual(linksFromDiagram([row("con_1", A, B, { hidden: 1 })], model), []);
  });
});

describe("renderDiagramSvg", () => {
  it("shifts the drawing to the margin wherever EA placed it", () => {
    const { svg } = svgOf([obj("el_A", "Alpha", "Class", 1000, 2000, 100, 50)]);
    assert.match(svg, /<rect x="20" y="46" width="100" height="50"/);
  });

  it("grows the canvas to include bend points outside every box", () => {
    const objects = [obj("el_A", "A", "Class", 0, 0, 100, 50), obj("el_B", "B", "Class", 0, 200, 100, 50)];
    const straight = svgOf(objects, [link("con_1", "el_A", "el_B")]);
    const detour = svgOf(objects, [link("con_1", "el_A", "el_B", { path: "900:-25;900:-225;" })]);
    assert.ok(detour.width >= 900 + 20, `width ${detour.width} should include the bend at x=900`);
    assert.ok(detour.width > straight.width);
    // Bends (900, 25) and (900, 225) shifted by the margin (20, 46).
    assert.match(detour.svg, /M120,71 L920,71 L920,271 L120,271/);
  });

  it("paints a frame before what it contains, and a lone container type as a box", () => {
    const boundary = obj("el_S", "System", "Boundary", 0, 0, 400, 300);
    const useCase = obj("el_U", "Submit", "UseCase", 50, 50, 120, 60);
    const loneComponent = obj("el_C", "Registry", "Component", 500, 0, 120, 60);
    const { svg } = svgOf([useCase, loneComponent, boundary]);
    assert.ok(svg.indexOf(">System<") < svg.indexOf(">Submit<"), "frame label must be painted before its content");
    assert.match(svg, /<text [^>]*text-anchor="middle"[^>]*>Registry<\/text>/, "a lone Component is a box with a centred name");
    assert.doesNotMatch(svg, /<text [^>]*text-anchor="middle"[^>]*>System<\/text>/, "a frame's name sits top-left");
  });

  it("names ArchiMate elements as the specification does, wrapped to the box", () => {
    const { svg } = svgOf([obj("el_A", "Chat", "Activity", 0, 0, 100, 60, { elementStereotype: "ArchiMate3::ArchiMate_ApplicationFunction" })]);
    assert.ok(svg.includes(">«Application<") && svg.includes(">Function»<"));
    assert.ok(!svg.includes("ArchiMate_"));
  });

  it("puts a pool's name above the lanes drawn over it", () => {
    const pool = obj("el_P", "Registry", "ActivityPartition", 0, 0, 500, 300, { elementStereotype: "Pool", sequence: 2 });
    const lane = obj("el_L", "Clerk", "ActivityPartition", 0, 20, 500, 280, { elementStereotype: "Lane", sequence: 1 });
    const { svg } = svgOf([lane, pool]);
    const laneRect = svg.indexOf('<rect x="20" y="66"');
    assert.ok(laneRect > 0 && svg.indexOf(">Registry<") > laneRect);
  });

  it("treats a container type as a frame once something lies inside it", () => {
    const node = obj("el_N", "Server", "Node", 0, 0, 300, 200);
    const inner = obj("el_X", "Runtime", "ExecutionEnvironment", 20, 40, 100, 60);
    const { svg } = svgOf([inner, node]);
    assert.match(svg, /<text [^>]*font-weight="bold"[^>]*>Server<\/text>/);
  });

  it("escapes names and keeps long words whole", () => {
    const { svg } = svgOf([obj("el_A", 'A<b> & "c" Supercalifragilisticexpialidocious', "Class", 0, 0, 60, 40)]);
    assert.ok(svg.includes("A&lt;b&gt;"));
    assert.ok(svg.includes("&amp;"));
    assert.ok(svg.includes("&quot;c&quot;"));
    assert.ok(svg.includes(">Supercalifragilisticexpialidocious<"));
    assert.ok(!svg.includes("A<b>"));
  });

  it("skips connectors to elements not on the diagram, and objects without area", () => {
    const r = svgOf(
      [obj("el_A", "A", "Class", 0, 0, 100, 50), obj("el_Z", "Zero", "Class", 0, 0, 0, 0)],
      [link("con_1", "el_A", "el_missing")]
    );
    assert.deepEqual(r.drawn, { objects: 1, links: 0 });
    assert.deepEqual(r.skipped, { objects: 1, links: 1 });
  });

  it("says so when a diagram has no objects", () => {
    const r = svgOf([]);
    assert.deepEqual(r.drawn, { objects: 0, links: 0 });
    assert.match(r.svg, /No objects on this diagram\./);
  });

  it("orders sequence messages by SeqNo, numbering only unnumbered ones", () => {
    const objects = [
      obj("el_A", "UI", "Sequence", 0, 0, 80, 300),
      obj("el_B", "Service", "Sequence", 200, 0, 80, 300),
    ];
    const { svg } = svgOf(objects, [
      link("con_2", "el_B", "el_A", { type: "Sequence", name: "reply", seqNo: 2 }),
      link("con_1", "el_A", "el_B", { type: "Sequence", name: "1: request", seqNo: 1 }),
    ], "Sequence");
    assert.ok(svg.indexOf(">1: request<") < svg.indexOf(">2: reply<"));
    assert.ok(!svg.includes("1: 1: request"));
  });

  it("draws a non-message connector on a sequence diagram as a line, not a message", () => {
    const objects = [
      obj("el_A", "UI", "Sequence", 0, 0, 80, 300),
      obj("el_N", "Remark", "Note", 200, 20, 100, 40),
    ];
    const { svg } = svgOf(objects, [link("con_1", "el_N", "el_A", { type: "NoteLink", name: "" })], "Sequence");
    assert.match(svg, /<path d="M[^"]+" fill="none" stroke="#333333" stroke-dasharray="6 4"\/>/);
    assert.doesNotMatch(svg, />1: </);
  });

  it("produces well-formed markup", () => {
    const { svg } = svgOf(
      [obj("el_A", "A", "Actor", 0, 0, 45, 90), obj("el_U", "Use", "UseCase", 200, 0, 120, 60)],
      [link("con_1", "el_A", "el_U", { name: "uses" })]
    );
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg, /<\/svg>$/);
    const opened = (svg.match(/<(?!\/)[a-z]+[^>]*[^/]>/g) ?? []).length;
    const closed = (svg.match(/<\/[a-z]+>/g) ?? []).length;
    assert.equal(opened, closed);
  });
});

describe("escapeXml", () => {
  it("drops control characters XML forbids and flattens line breaks", () => {
    assert.equal(escapeXml("a\u0001b\r\nc"), "ab c");
  });
});

describe("renderDiagramPreview", () => {
  const info: DiagramInfo = { diagramId: 1, diagramGuid: DG, name: "Overview", diagramType: "Logical" };

  function fakeReader(diagram: DiagramInfo | null): { reader: DiagramReader; calls: string[]; connectorQuery: string[][] } {
    const calls: string[] = [];
    const connectorQuery: string[][] = [];
    const reader: DiagramReader = {
      getDiagramInfo: async () => { calls.push("getDiagramInfo"); return diagram; },
      getDiagramObjects: async () => {
        calls.push("getDiagramObjects");
        return [obj("el_A", "A", "Class", 0, 0, 100, 50), obj("el_B", "B", "Class", 200, 0, 100, 50), obj("el_A", "A", "Class", 0, 100, 100, 50)];
      },
      getDiagramLinks: async () => { calls.push("getDiagramLinks"); return [row("con_1", "el_A", "el_B")]; },
      getModelConnectorsAmong: async guids => { calls.push("getModelConnectorsAmong"); connectorQuery.push(guids); return []; },
    };
    return { reader, calls, connectorQuery };
  }

  it("refuses an unknown diagram before reading anything else", async () => {
    const { reader, calls } = fakeReader(null);
    await assert.rejects(renderDiagramPreview(reader, DG, { format: "svg", zoom: 1.5, maxEdge: 1600 }), DiagramNotFoundError);
    assert.deepEqual(calls, ["getDiagramInfo"]);
  });

  it("returns the drawing as SVG without rasterising", async () => {
    const { reader, connectorQuery } = fakeReader(info);
    const preview = await renderDiagramPreview(reader, DG, { format: "svg", zoom: 1.5, maxEdge: 1600 });
    assert.equal(preview.png, undefined);
    assert.equal(preview.diagram.name, "Overview");
    assert.deepEqual(connectorQuery, [["el_A", "el_B"]], "each element is asked about once");
    assert.equal(preview.drawn.links, 1);
  });

  it("rasterises to a PNG that respects maxEdge", async () => {
    const { reader } = fakeReader(info);
    const preview = await renderDiagramPreview(reader, DG, { format: "png", zoom: 1.5, maxEdge: 400 });
    const png = preview.png!;
    assert.deepEqual([...png.png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
    const view = new DataView(png.png.buffer, png.png.byteOffset);
    assert.equal(view.getUint32(16), png.width, "IHDR width");
    assert.equal(view.getUint32(20), png.height, "IHDR height");
    assert.ok(Math.max(png.width, png.height) <= 400);
  });
});

describe("fitZoom", () => {
  it("keeps the preferred zoom when the drawing fits", () => {
    assert.equal(fitZoom(400, 300, { zoom: 1.5, maxEdge: 1600 }), 1.5);
  });

  it("scales down so the longer side fits maxEdge", () => {
    assert.equal(fitZoom(3200, 1000, { zoom: 1.5, maxEdge: 1600 }), 0.5);
  });
});

describe("an actor at the edge of the diagram", () => {
  it("keeps the whole of its name on the canvas", () => {
    const name = "Recepcia (Reception)";
    // As in the run: a figure 60 wide, the name on one line, twice as wide as the figure.
    const actor = obj("{A}", name, "Actor", 0, 0, 60, 90, { elementStereotype: "person" });
    const system = obj("{S}", "System", "Component", 300, 200, 160, 80);
    const { svg } = svgOf([actor, system]);
    const [, x, drawn] = /<text x="([\d.]+)"[^>]*>(Recepcia[^<]*)</.exec(svg) ?? [];
    assert.equal(drawn, name);
    const halfWidth = (drawn!.length * 11 * 0.6) / 2;     // the preview's own glyph estimate
    assert.ok(Number(x) - halfWidth >= 0, `name starts at ${Number(x) - halfWidth}`);
    const width = Number(/<svg[^>]* width="([\d.]+)"/.exec(svg)?.[1]);
    assert.ok(width >= 300 + 160, "the canvas still holds the rest");
  });
});

describe("a connector's end offsets", () => {
  it("are drawn as EA draws them: from the centre plus SX, to the centre plus EX", () => {
    // A person straight above the box's centre; the line's end moved 40 to the right (EX=40),
    // the case checked in the EA client. Aimed at the centre it would end at x = centre.
    const web = obj("{W}", "Web UI", "Component", 400, 300, 136, 62);
    const person = obj("{P}", "P", "Actor", 438, 40, 60, 90);
    const svgFor = (geometry: string) => svgOf([web, person], [link("c1", "{P}", "{W}", { type: "Dependency", geometry })]).svg;
    const endX = (svg: string) => Number(/<path d="M[^"]* L([\d.]+),([\d.]+)"/.exec(svg)?.[1]);
    const centred = endX(svgFor("SX=0;SY=0;EX=0;EY=0;EDGE=3;"));
    const moved = endX(svgFor("SX=0;SY=0;EX=40;EY=0;EDGE=3;"));
    assert.ok(moved - centred > 10, `end ${centred} -> ${moved}`);
    assert.ok(moved - centred < 40, "cut at the top edge, short of the offset point inside the box");
  });
});

describe("the preview's text measure", () => {
  it("is the knowledge base's: the font drawn as wide as the layout measured, lines as tall", () => {
    const box = obj("{B}", "A name long enough to wrap onto lines", "Component", 0, 0, 120, 80);
    const own = renderDiagramSvg({ name: "D", diagramType: "Logical", objects: [box], links: [] }).svg;
    const kb = renderDiagramSvg({ name: "D", diagramType: "Logical", objects: [box], links: [], text: { charWidth: 6.2, lineHeight: 14 } }).svg;
    assert.match(own, /font-size="11"/);
    assert.match(kb, /font-size="10\.3"/);
    assert.doesNotMatch(kb, /font-size="11"/, "no text keeps the default size");
    // and the next drawing without it is back to the defaults
    assert.match(renderDiagramSvg({ name: "D", diagramType: "Logical", objects: [box], links: [] }).svg, /font-size="11"/);
  });
});
