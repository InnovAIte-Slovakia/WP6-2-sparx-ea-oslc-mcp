import { DiagramEdge, DiagramElement } from "../types/diagram.js";
import { LayoutOptions } from "./dagre-layout.js";
import { LayoutRuleData, SequenceRules, TextSizingRules } from "../rules/types.js";
import { LAYOUT_DEFAULTS } from "../rules/layout-defaults.js";
import { DEFAULT_TEXT_SIZING, isFixedGlyph, sizeForLabel } from "./text-sizing.js";

/**
 * UML Sequence Diagram layout.
 *
 * Lifelines stand ACROSS the top, messages run DOWN the page. The shape of both was
 * measured from hand-drawn diagrams in a reference model rather than assumed:
 *
 *   - a lifeline is ONE TALL OBJECT spanning the whole interaction, not a head box with a
 *     separate line. On one reference diagram both participants are 569 units tall; on
 *     another the single one is 296. All share the same top and the same height.
 *   - width stays narrow (50–90 measured) and does NOT follow the label — EA renders the
 *     participant name in its own header, so the stem does not have to hold it.
 *
 * So HEIGHT is the dimension derived from the diagram's extent: the more messages, the
 * longer every lifeline. Nothing here is a literal — the numbers live in the `sequence`
 * layout rule and can be retuned without a redeploy. The version before this hardcoded
 * nodeSpacing 160 / nodeWidth 120 / nodeHeight 60 for every interaction, which made a
 * 4-message scenario the same size as a 30-message one.
 *
 *   ┌──────┐   ┌──────┐   ┌──────┐
 *   │Actor │   │Comp A│   │Comp B│   ← same top, same height, narrow stems
 *   │  1. ─┼──►│      │   │      │   ← messagePitch apart, in scenario order
 *   │      │◄──┼─ 2.  │   │      │
 *   │  3. ─┼───┼──────┼──►│      │
 *   └──────┘   └──────┘   └──────┘
 */

/** What the engine needs beyond the generic flat-layout options. */
export interface SequenceLayoutOptions extends LayoutOptions {
  /** Layout rule for the `sequence` profile. Supplies pitch, clearance and head metrics. */
  rules?: LayoutRuleData;
  /** Honour sizes elements already carry in EA instead of measuring their labels. */
  preserveElementSizes?: boolean;
}

/**
 * Fallback used when no `sequence` rule is stored.
 *
 * Derived from LAYOUT_DEFAULTS rather than restated: a second copy of these numbers is a
 * second truth, and the two had already drifted apart (minLifelineGap 40 here against 140
 * in the rule) before this was collapsed.
 */
export const DEFAULT_SEQUENCE_RULES: SequenceRules =
  LAYOUT_DEFAULTS.sequence?.sequence ?? {
    messagePitch: 55, headClearance: 60, minLifelineGap: 140, maxHeadWidth: 120, headHeight: 70,
  };

export interface SequenceLayoutResult {
  positions: Map<string, { x: number; y: number; width: number; height: number }>;
  /**
   * Y for each message, in scenario order — the vertical slot EA should draw it at.
   * Keyed `from->to#index` because the same pair can exchange several messages and each
   * needs its own row.
   */
  messageY: Map<string, number>;
  /** Overall canvas the interaction needs, so a caller can size or check the page. */
  extent: { width: number; height: number };
}

export class SequenceLayoutEngine {
  /**
   * Flat-engine entry point, kept to the shared `apply` contract so the engine table in
   * tools.ts can call every engine the same way. Use `layout()` when the message rows or
   * the extent are needed as well.
   */
  apply(
    elements: DiagramElement[],
    edges: DiagramEdge[],
    options: SequenceLayoutOptions = {}
  ): Map<string, { x: number; y: number; width: number; height: number }> {
    return this.layout(elements, edges, options).positions;
  }

  layout(
    elements: DiagramElement[],
    edges: DiagramEdge[],
    options: SequenceLayoutOptions = {}
  ): SequenceLayoutResult {
    const seq: SequenceRules = { ...DEFAULT_SEQUENCE_RULES, ...(options.rules?.sequence ?? {}) };
    const text: TextSizingRules = options.rules?.textSizing ?? DEFAULT_TEXT_SIZING;
    const sizes = options.rules?.sizes ?? {};
    const margin = options.rules?.margin ?? 30;
    // nodeSpacing is the caller's lever (the overlap guard widens it on a retry), so it
    // raises the floor rather than replacing the rule.
    const gap = Math.max(seq.minLifelineGap, options.nodeSpacing ?? seq.minLifelineGap);

    const positions = new Map<string, { x: number; y: number; width: number; height: number }>();
    const messageY = new Map<string, number>();
    if (elements.length === 0) return { positions, messageY, extent: { width: 0, height: 0 } };

    // ── Order lifelines by first appearance as a message SOURCE ──────────────
    // The participant who speaks first belongs leftmost; one that only ever receives is
    // appended in its original order. This keeps the common case — an actor starting the
    // interaction — on the left where a reader begins.
    const firstSourceIdx = new Map<string, number>();
    edges.forEach((e, i) => {
      if (!firstSourceIdx.has(e.from)) firstSourceIdx.set(e.from, i);
    });
    const ordered = [...elements].sort((a, b) => {
      const ia = firstSourceIdx.get(a.id) ?? Number.POSITIVE_INFINITY;
      const ib = firstSourceIdx.get(b.id) ?? Number.POSITIVE_INFINITY;
      if (ia !== ib) return ia - ib;
      return elements.indexOf(a) - elements.indexOf(b);
    });

    // ── Lifeline geometry, measured from hand-drawn diagrams in a reference model ────────
    //
    // A lifeline is ONE TALL OBJECT, not a head box with a line under it: on
    // one reference diagram both participants are 569 units tall and on another the single
    // one is 296 — the shape spans the whole interaction. Every lifeline on a diagram
    // shares the same top (50 in both) and the SAME height.
    //
    // Width is narrow and does NOT follow the label: "spravaNahradnychKariet" sits in a
    // 50-wide shape. EA draws the participant name in its own header, which is why the
    // stem stays slim. So width comes from the type rule and HEIGHT is the dimension
    // derived from the diagram's extent — the taller the interaction, the longer the line.
    const lifelineHeight = Math.round(
      seq.headClearance + Math.max(1, edges.length) * seq.messagePitch
    );

    const lifelineWidth = (el: DiagramElement): number => {
      if (options.preserveElementSizes !== false && el.width) return el.width;
      const byType = sizes[el.type ?? ""] ?? sizes.default;
      if (byType) return byType.width;
      // No rule for this type: fall back to the label, still capped narrow.
      return Math.min(seq.maxHeadWidth, sizeForLabel(el.label ?? el.id, text).width);
    };

    let x = margin;
    for (const el of ordered) {
      const width = lifelineWidth(el);
      positions.set(el.id, { x, y: margin, width, height: lifelineHeight });
      x += width + gap;
    }
    const contentWidth = x - gap - margin;

    // ── Message rows: one pitch each, in the order the scenario states them ──
    // Self-messages take the same slot as any other; skipping them would renumber every
    // message after a step the actor performs alone.
    const firstRow = margin + seq.headClearance;
    edges.forEach((e, i) => {
      messageY.set(`${e.from}->${e.to}#${i}`, firstRow + i * seq.messagePitch);
    });

    const contentHeight = lifelineHeight;

    return {
      positions,
      messageY,
      extent: { width: Math.round(contentWidth), height: Math.round(contentHeight) },
    };
  }
}
