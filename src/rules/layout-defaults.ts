/**
 * Fallback layout numbers, used only where the rules store has nothing to say.
 *
 * These are NOT the source of truth — the store is. They exist so that layout stays
 * deterministic and the server still draws a sane diagram with no rules configured
 * at all (a fresh STDIO install, or Mongo unreachable on a cold start).
 *
 * Provenance of every value below:
 *   - `archimate`  — internal methodology KB, rule MCP-DIAGRAM-FLOW-010 (row-per-layer,
 *                    200x70 boxes, gap 15, margin 20).
 *   - all others   — measured from a hand-drawn reference model: a use-case overview,
 *                    a functional-requirements diagram and a BPMN process diagram.
 *
 * EA z-order: a HIGHER Sequence is drawn FURTHER BACK, so containers carry the larger
 * numbers. Measured on the use-case overview (system frame 37 → groups 32-35 → actors 25-31 →
 * use cases 1-24) and the process diagram (Pool 26 → org 25 → lanes 22-24 → flow nodes).
 */

import { LayoutRuleData } from "./types.js";

const Z_BANDS = { outerContainer: 1000, container: 900, leaf: 5 };

export const LAYOUT_DEFAULTS: Record<string, LayoutRuleData> = {
  use_case: {
    profile: "use_case",
    // Actor 45x90 / 50x100 and UseCase ~136x91 measured across the reference use-case overview.
    sizes: {
      Actor:       { width: 45,  height: 90 },
      UseCase:     { width: 136, height: 91 },
      Requirement: { width: 175, height: 75 },
      Note:        { width: 190, height: 99 },
      default:     { width: 120, height: 60 },
    },
    // Reference model: side 32-33, top 36-51 (title bar), bottom 28.
    padding: { top: 40, left: 32, bottom: 28, right: 32 },
    gap: 40,
    margin: 34,
    zOrder: Z_BANDS,
  },

  requirement: {
    profile: "requirement",
    // Requirement boxes on the reference requirements diagram range 104-236 x 39-163 — hand-tuned per label length,
    // which is exactly why existing sizes are preserved when present.
    sizes: {
      Requirement: { width: 175, height: 75 },
      Note:        { width: 190, height: 99 },
      Text:        { width: 186, height: 190 },
      default:     { width: 120, height: 60 },
    },
    // Reference model: side 14-23, top 33-41, bottom 18-21.
    padding: { top: 38, left: 20, bottom: 20, right: 20 },
    gap: 36,
    margin: 24,
    zOrder: Z_BANDS,
  },

  business_process: {
    profile: "business_process",
    // Event and Decision are fixed-size glyphs in the reference model; activities vary 135-183 x 90-118.
    sizes: {
      Event:    { width: 30,  height: 30 },
      Decision: { width: 42,  height: 42 },
      Activity: { width: 150, height: 98 },
      // UML activity diagrams land on this profile too: initial/final nodes are small
      // circles and fork/join are thin bars — as 120x60 boxes they read as actions.
      Action:          { width: 150, height: 70 },
      StateNode:       { width: 30,  height: 30 },
      Synchronization: { width: 120, height: 10 },
      MergeNode:       { width: 42,  height: 42 },
      Note:     { width: 190, height: 99 },
      default:  { width: 120, height: 60 },
    },
    // Pool padding on the reference process diagram: side 36, top 44; lanes start 26 below their parent.
    padding: { top: 44, left: 36, bottom: 26, right: 36 },
    gap: 40,
    margin: 40,
    zOrder: Z_BANDS,
  },

  actor_catalog: {
    profile: "actor_catalog",
    sizes: {
      Actor:   { width: 45, height: 90 },
      default: { width: 120, height: 60 },
    },
    padding: { top: 40, left: 32, bottom: 28, right: 32 },
    gap: 40,
    margin: 34,
    zOrder: Z_BANDS,
  },

  archimate: {
    profile: "archimate",
    // Straight from the methodology KB — element_width 200, element_height 70.
    sizes: { default: { width: 200, height: 70 } },
    padding: { top: 40, left: 20, bottom: 20, right: 20 },
    gap: 15,
    margin: 20,
    zOrder: Z_BANDS,
    // Which engine and which catalogue — the layers themselves are NOT here. Without a
    // knowledge base the catalogue is absent and the view lays out in one row, reported.
    engine: "rows",
    fixedSize: true,
    rows: { layerSource: "ARCHIMATE-CAT-001", rowGap: 60, unknownLayer: "Other", maxPerRow: 5 },
  },

  // An interaction, not a structure. Lifeline heads are sized to their labels (see
  // sequence-layout.ts); the numbers here set the page rhythm — how far apart messages
  // sit and how much room the heads get before the first one.
  sequence: {
    profile: "sequence",
    // Measured on hand-drawn sequence diagrams in a reference model:
    // a lifeline is one tall narrow object, 50–90 wide, spanning the interaction. The
    // heights here are a floor — the engine computes the real one from the message count.
    sizes: {
      Actor:     { width: 90, height: 569 },
      Sequence:  { width: 50, height: 569 },
      Component: { width: 90, height: 569 },
      Class:     { width: 90, height: 569 },
      default:   { width: 90, height: 569 },
    },
    padding: { top: 20, left: 20, bottom: 20, right: 20 },
    gap: 40,
    margin: 30,
    zOrder: Z_BANDS,
    sequence: {
      messagePitch: 55,
      headClearance: 60,
      minLifelineGap: 140,
      maxHeadWidth: 120,
      headHeight: 70,
    },
    textSizing: {
      charWidth: 6.2, lineHeight: 14, paddingX: 16, paddingY: 14,
      minWidth: 110, maxWidth: 220, minHeight: 60, aspect: 2.5,
      fixedTypes: ["Actor", "Event", "Decision", "StateNode"],
    },
  },

  generic: {
    profile: "generic",
    // UML control nodes keep their glyph size on any diagram that falls back to generic
    // (interaction overview, state machine): as 120x60 boxes they read as actions.
    sizes: {
      StateNode:       { width: 30,  height: 30 },
      Event:           { width: 30,  height: 30 },
      Decision:        { width: 42,  height: 42 },
      MergeNode:       { width: 42,  height: 42 },
      Synchronization: { width: 120, height: 10 },
      default:         { width: 120, height: 60 },
    },
    padding: { top: 40, left: 20, bottom: 20, right: 20 },
    gap: 40,
    margin: 30,
    zOrder: Z_BANDS,
  },
};
