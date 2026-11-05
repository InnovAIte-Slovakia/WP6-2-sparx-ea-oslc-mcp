/**
 * Read a diagram from the repository and draw it — the one place that joins the queries
 * (db-client.ts), the drawing (diagram-svg.ts) and the rasteriser (png.ts).
 *
 * Read-only by construction: the repository is reached through DiagramReader, which picks
 * four SELECT methods off EaDbClient. Nothing that writes is in scope here, so a change
 * that tried to would not compile.
 */

import type { DiagramInfo, EaDbClient } from "../db-client.js";
import { getLayoutRules } from "../rules/index.js";
import { linksFromDiagram, renderDiagramSvg } from "./diagram-svg.js";
import { PngImage, svgToPng } from "./png.js";

export type DiagramReader = Pick<
  EaDbClient,
  "getDiagramInfo" | "getDiagramObjects" | "getDiagramLinks" | "getModelConnectorsAmong"
>;

export interface DiagramPreviewOptions {
  format: "png" | "svg";
  /** Preferred zoom from diagram units to pixels (PNG only). */
  zoom: number;
  /** Longest side of the PNG in pixels; large diagrams are scaled down to fit. */
  maxEdge: number;
}

export interface DiagramPreview {
  diagram: DiagramInfo;
  svg: string;
  /** Present when format is "png". */
  png?: PngImage;
  /** The drawing in diagram units, before any zoom. */
  canvas: { width: number; height: number };
  drawn: { objects: number; links: number };
  skipped: { objects: number; links: number };
}

export class DiagramNotFoundError extends Error {
  constructor(diagramGuid: string) {
    super(`No diagram ${diagramGuid} in this repository.`);
    this.name = "DiagramNotFoundError";
  }
}

export async function renderDiagramPreview(
  reader: DiagramReader,
  diagramGuid: string,
  options: DiagramPreviewOptions
): Promise<DiagramPreview> {
  // Checked first: an unknown GUID and an empty diagram both have no objects, and only one
  // of them is a mistake.
  const diagram = await reader.getDiagramInfo(diagramGuid);
  if (!diagram) throw new DiagramNotFoundError(diagramGuid);

  const objects = await reader.getDiagramObjects(diagramGuid);
  const elementGuids = [...new Set(objects.map(o => o.elementGuid))];
  const [rows, modelConnectors] = await Promise.all([
    reader.getDiagramLinks(diagramGuid),
    reader.getModelConnectorsAmong(elementGuids),
  ]);

  // The text measure the layout sized the boxes by (knowledge base), so the picture judges them by it.
  const textSizing = (await getLayoutRules("generic")).textSizing;
  const drawing = renderDiagramSvg({
    name: diagram.name,
    // A profile's view (ArchiMate3::Application) says more than its base type (Logical).
    diagramType: diagram.profileType ?? diagram.diagramType,
    objects,
    links: linksFromDiagram(rows, modelConnectors),
    ...(textSizing ? { text: { charWidth: textSizing.charWidth, lineHeight: textSizing.lineHeight } } : {}),
  });

  const png = options.format === "png"
    ? await svgToPng(drawing.svg, drawing.width, drawing.height, { zoom: options.zoom, maxEdge: options.maxEdge })
    : undefined;

  return {
    diagram,
    svg: drawing.svg,
    ...(png ? { png } : {}),
    canvas: { width: drawing.width, height: drawing.height },
    drawn: drawing.drawn,
    skipped: drawing.skipped,
  };
}
