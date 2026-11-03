/**
 * SVG → PNG, for clients that take an image rather than markup — which is every MCP client
 * that shows a picture to the model.
 *
 * resvg in its WebAssembly build: no native binary, so it runs unchanged under Bun in the
 * Debian image and under Node on a workstation (a native addon is what killed the Bun
 * server at startup before, see Dockerfile). WebAssembly has no access to system fonts,
 * so the font travels with the package: DejaVu Sans, which covers Slovak and the rest of
 * Latin Extended, and is the family diagram-svg.ts measures labels for.
 *
 * Loaded on first use, not at import: the module costs ~3 MB of memory, and a server
 * without the db toolset never renders anything.
 */

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { PREVIEW_FONT_FAMILY } from "./diagram-svg.js";

export interface PngOptions {
  /** Preferred zoom from SVG units to pixels. */
  zoom: number;
  /** Upper bound for the longer side in pixels; the zoom shrinks to respect it. */
  maxEdge: number;
}

export interface PngImage {
  png: Uint8Array;
  width: number;
  height: number;
  /** The zoom actually applied — below 1 means the diagram was too large for maxEdge. */
  scale: number;
}

const resolvePackageFile = createRequire(import.meta.url).resolve;
const FONT_FILES = ["dejavu-fonts-ttf/ttf/DejaVuSans.ttf", "dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf"];

let ready: Promise<Uint8Array[]> | null = null;

/** WebAssembly instance and font buffers, once per process. A failed load is retried next time. */
function loadRenderer(): Promise<Uint8Array[]> {
  ready ??= (async () => {
    const [wasm, ...fonts] = await Promise.all([
      readFile(resolvePackageFile("@resvg/resvg-wasm/index_bg.wasm")),
      ...FONT_FILES.map(file => readFile(resolvePackageFile(file))),
    ]);
    await initWasm(wasm!);
    return fonts.map(font => new Uint8Array(font));
  })().catch(error => {
    ready = null;
    throw error;
  });
  return ready;
}

/** The zoom that honours both the preferred zoom and the size cap. */
export function fitZoom(width: number, height: number, options: PngOptions): number {
  const longest = Math.max(width, height, 1);
  return Math.min(options.zoom, options.maxEdge / longest);
}

export async function svgToPng(svg: string, width: number, height: number, options: PngOptions): Promise<PngImage> {
  const fontBuffers = await loadRenderer();
  const scale = fitZoom(width, height, options);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "zoom", value: scale },
    font: { fontBuffers, defaultFontFamily: PREVIEW_FONT_FAMILY },
  });
  try {
    const image = resvg.render();
    try {
      return { png: image.asPng(), width: image.width, height: image.height, scale };
    } finally {
      image.free();
    }
  } finally {
    resvg.free();
  }
}
