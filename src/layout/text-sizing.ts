/**
 * Box size derived from the label it has to show.
 *
 * Until now a box got either the size it already had in EA or a per-type constant. That
 * works on a hand-tuned diagram — in the reference model a Requirement ranges from 104 to
 * 236 px wide, sized by hand to its text — but on a generated diagram it produces boxes
 * whose caption does not fit. A 150-character requirement in a 175x75 box is unreadable no
 * matter how cleanly it is placed, so readability starts here rather than with positioning.
 *
 * Text is measured, not rendered: EA does the rendering and we never see its font metrics.
 * The estimate only has to be close enough that the text fits with a little room to spare,
 * so it errs on the generous side — a slightly roomy box reads fine, a tight one clips.
 */

import { TextSizingRules } from "../rules/types.js";

export const DEFAULT_TEXT_SIZING: TextSizingRules = {
  // ~6.2 px average advance matches EA's default 8pt sans at 100% zoom closely enough
  // that wrapping estimates land within a line.
  charWidth: 6.2,
  lineHeight: 14,
  paddingX: 16,
  paddingY: 14,
  minWidth: 90,
  maxWidth: 260,
  minHeight: 40,
  // Landscape bias: how many times wider than tall the text block should aim to be.
  // Diagrams are read on screens and printed on landscape pages.
  aspect: 3,
  // Shapes EA draws as glyphs — the caption is rendered OUTSIDE the shape, so growing the
  // box for the text would just leave a hole in the diagram.
  // Global floor. A profile rule may narrow or widen it; keep the union here so a
  // deployment with no rules still never stretches a glyph to fit its caption.
  fixedTypes: ["Event", "Decision", "StateNode", "Synchronization", "Actor"],
};

/** Number of lines `text` needs when wrapped to `width` px of usable space. */
export function countWrappedLines(text: string, width: number, charWidth: number): number {
  const perLine = Math.max(1, Math.floor(width / charWidth));
  if (text.length === 0) return 1;

  let lines = 1;
  let used = 0;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    // A word longer than the line breaks mid-word, as EA does.
    const wordLines = Math.ceil(word.length / perLine);
    if (wordLines > 1) {
      if (used > 0) lines += 1;
      lines += wordLines - 1;
      used = word.length % perLine || perLine;
      continue;
    }
    const needed = used === 0 ? word.length : used + 1 + word.length;
    if (needed <= perLine) {
      used = needed;
    } else {
      lines += 1;
      used = word.length;
    }
  }
  return lines;
}

/**
 * Size a box so its label fits.
 *
 * Width is chosen before height: pick the width that makes the text block roughly
 * `aspect` times wider than tall, then clamp it and let the wrap decide the height. Solving
 * width first is what keeps captions on few lines instead of producing tall narrow columns
 * of one word each.
 */
export function sizeForLabel(
  label: string,
  rules: TextSizingRules = DEFAULT_TEXT_SIZING
): { width: number; height: number } {
  const text = (label ?? "").trim();
  const { charWidth, lineHeight, paddingX, paddingY, minWidth, maxWidth, minHeight, aspect } = rules;

  if (text.length === 0) {
    return { width: minWidth, height: minHeight };
  }

  // Total advance of the text laid out on one line.
  const totalWidth = text.length * charWidth;
  // For a block w wide, height ≈ (totalWidth / w) * lineHeight. Setting w = aspect * height
  // and solving gives w = sqrt(aspect * totalWidth * lineHeight).
  const ideal = Math.sqrt(aspect * totalWidth * lineHeight);
  const textWidth = Math.min(maxWidth - paddingX, Math.max(minWidth - paddingX, ideal));

  const lines = countWrappedLines(text, textWidth, charWidth);
  const height = Math.max(minHeight, Math.round(lines * lineHeight + paddingY));

  return { width: Math.round(textWidth + paddingX), height };
}

/** True when EA renders this type's caption outside the shape, so the box must stay fixed. */
export function isFixedGlyph(type: string, rules: TextSizingRules = DEFAULT_TEXT_SIZING): boolean {
  return rules.fixedTypes.includes(type);
}
