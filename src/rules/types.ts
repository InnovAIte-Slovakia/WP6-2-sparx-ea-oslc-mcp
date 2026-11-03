/**
 * Modelling-rule documents — the knowledge base ea-mcp works from.
 *
 * The shape mirrors the existing `ea-rules/*.json` exports so those files can be
 * imported without reshaping: `rule_code` is the stable key, `rule_data` carries the
 * payload, and `rule_category` groups rules for retrieval.
 *
 * Two very different consumers read these:
 *   - the AGENT, via MCP resources — reads prose rules (naming, stereotypes, …)
 *   - the LAYOUT CODE, via getLayoutRules() — reads numbers (sizes, padding, z-order)
 * The layout path must be deterministic, so it never depends on the agent having read
 * anything.
 */

import type { OslcApiSnapshot } from "../oslc-api.js";

export interface RuleDoc {
  /** Stable identifier, e.g. "MCP-DIAG-006" or "LAYOUT_USE_CASE". Unique per store. */
  rule_code: string;
  rule_name: string;
  /** Grouping key, e.g. "layout", "naming_conventions", "stereotypes", "entity_types". */
  rule_category: string;
  rule_description?: string;
  /** The rule payload. Free-form per category — layout rules use LayoutRuleData. */
  rule_data?: unknown;
  version?: string;
  priority?: string;
  /** Inactive rules stay in the store but are excluded from reads. Defaults to true. */
  is_active?: boolean;
  updated_at?: string;
}

/** Where rules are read from. Selected by EA_RULES_BACKEND. */
export type RulesBackend = "mongo" | "file" | "neo4j";

/** What the knowledge base holds about the platform itself: the PCS's own declaration and the verified exceptions to it. */
export interface PlatformFacts {
  oslcApi: OslcApiSnapshot;
  /** Plain connector types the declaration lists but PCS answers with 400 (platform.json, creatable:false). */
  uncreatableConnectorTypes: string[];
}

export interface RulesProvider {
  readonly backend: RulesBackend;
  /** Active rules, optionally narrowed to one category. */
  list(category?: string): Promise<RuleDoc[]>;
  get(ruleCode: string): Promise<RuleDoc | null>;
  /** Distinct category names present in the store. */
  categories(): Promise<string[]>;
  /** Insert or replace by rule_code. Returns the stored document. */
  upsert(rule: RuleDoc): Promise<RuleDoc>;
  /** Returns false when no rule with that code existed. */
  remove(ruleCode: string): Promise<boolean>;
  /** The platform branch, for a backend that holds it; absent or null means "read the seed files". */
  platformFacts?(): Promise<PlatformFacts | null>;
  close(): Promise<void>;
}

/**
 * Layout rule payload (`rule_category: "layout"`, one document per artifact profile).
 *
 * Values are EA diagram units. The defaults shipped with the server were measured from
 * the reference model; a deployment overrides them by editing the rule.
 */
/**
 * How a box is sized from the text it must display.
 *
 * Readability is mostly this: a caption that does not fit cannot be read, however tidily
 * the box is positioned. Every value is a rule so a deployment can retune it — different
 * fonts and zoom levels change the metrics.
 */
export interface TextSizingRules {
  /** Average glyph advance in diagram units. */
  charWidth: number;
  lineHeight: number;
  paddingX: number;
  paddingY: number;
  minWidth: number;
  maxWidth: number;
  minHeight: number;
  /** Target width:height ratio of the text block. >1 favours landscape boxes. */
  aspect: number;
  /** Types EA draws as glyphs with the caption outside — never resized to their text. */
  fixedTypes: string[];
}

/**
 * Sequence-diagram geometry.
 *
 * An interaction is laid out along two axes that have nothing to do with each other:
 * lifelines spread ACROSS the top (driven by how wide each participant's label needs to
 * be), messages run DOWN the page (driven by how many there are). Neither is a fixed
 * number — a 3-participant, 4-message interaction and a 9-participant, 30-message one
 * need very different canvases, which is why these are rules rather than constants.
 */
export interface SequenceRules {
  /** Vertical distance between consecutive messages. Scales the page to the message count. */
  messagePitch: number;
  /** Gap left below the lifeline heads before the first message. */
  headClearance: number;
  /** Minimum horizontal gap between two lifeline heads, whatever their labels measure. */
  minLifelineGap: number;
  /** Cap on a lifeline head's width, so one long participant name cannot stretch the page. */
  maxHeadWidth: number;
  /** Height of a lifeline head box. */
  headHeight: number;
}

export interface LayoutRuleData {
  /** Artifact profile this applies to: use_case | requirement | business_process | … */
  profile: string;
  /** Per EA Object_Type box size. Falls back to `default` when a type is absent. */
  sizes: Record<string, { width: number; height: number }>;
  /** Inner padding of a container (Boundary / ActivityPartition). Top leaves room for the title. */
  padding: { top: number; left: number; bottom: number; right: number };
  /** Gap between sibling elements. */
  gap: number;
  /** Margin between the outermost content and the diagram origin. */
  margin: number;
  /**
   * Sequence (z-order) bands. EA draws HIGHER Sequence further BACK, so containers must
   * sit above leaves numerically. Measured on the reference model: pool 1000, lane/boundary 900, leaf 1–5.
   */
  zOrder: { outerContainer: number; container: number; leaf: number };
  /** Omitted to use DEFAULT_TEXT_SIZING. */
  textSizing?: TextSizingRules;
  /**
   * A frame (Boundary, Package) widened for its name: up to maxLineWidth the name stays on one
   * line, beyond it wraps and the top padding grows. Omitted: the frame is sized to its contents.
   */
  frameTitle?: { maxLineWidth: number };
  /** Only meaningful on the `sequence` profile. */
  sequence?: SequenceRules;
  /**
   * Target width:height ratio for a BLOCK of otherwise-unordered siblings (a group of
   * Requirements with no edges between them, say) — distinct from textSizing.aspect, which
   * shapes one label's box. Conflating the two meant the block ratio inherited 3 (right for
   * a single caption, far too permissive for a whole cluster), so three sibling boxes in a
   * row — already a 4:1 ratio — never looked bad enough to wrap. Defaults to 1.6 (a
   * landscape target closer to what a page can actually show at once) when omitted.
   */
  blockAspectRatio?: number;
  /**
   * Which engine lays this profile out. When set it WINS over both the density-based
   * algorithm selector and the presence of container types — without it a profile could
   * only ever switch the container engine ON, never keep it off, so an ArchiMate view with
   * one Grouping frame was handed to ELK and then to d3-force however the rule read.
   *
   *   rows      — one row per layer (see `rows`), deterministic
   *   container — the ELK compound-graph engine
   *   flat      — whatever the algorithm selector picks, containers ignored
   *   sequence  — the interaction engine
   *
   * Omitted: the selector and the container types decide, as before.
   */
  engine?: "rows" | "container" | "flat" | "sequence";
  /**
   * Use `sizes` exactly as given and never size a box to its label. An explicit switch,
   * because leaving `textSizing` out cannot say it: omission reads as "use the defaults",
   * so a profile that meant "fixed 200×70" got text-sized boxes of four different sizes.
   */
  fixedSize?: boolean;
  /** Only meaningful with engine "rows". */
  rows?: RowsRules;
}

/**
 * A layered view: every element sits in the row of the layer it belongs to, rows stacked
 * in a declared order. Which layers exist and which element belongs to which is NOT
 * stated here — it is read from the catalogue rule `layerSource` names, so a notation is
 * described once and the layout follows it. A deployment with its own notation points
 * this at its own catalogue.
 */
export interface RowsRules {
  /** rule_code of the catalogue that assigns elements to layers (see LayerCatalogue). */
  layerSource?: string;
  /** Row order top to bottom. Overrides the catalogue's own order when given. */
  order?: string[];
  /** Vertical gap between two rows, before any frame padding is added. */
  rowGap?: number;
  /** Row for an element the catalogue does not place. Placed after every declared row. */
  unknownLayer?: string;
  /** Elements per line inside one layer's row before it wraps. Omitted or 0: never wraps. */
  maxPerRow?: number;
  /**
   * Splits each layer into one row per aspect the catalogue gives its elements, in this
   * order top to bottom (aspects not listed follow, then elements without one). Omitted or
   * empty: one row per layer. A mixed layer wrapped by maxPerRow draws its relationships
   * straight through the boxes between them; split, each aspect has a row of its own.
   */
  aspectOrder?: string[];
  /** Vertical gap between two aspect rows of one layer. Defaults to rowGap. */
  aspectGap?: number;
  /** Vertical gap between the wrapped lines of one row. Defaults to the profile's gap. */
  lineGap?: number;
}

/**
 * What a layer catalogue rule must carry for the rows engine to use it. Anything else in
 * the rule (aspects, relationship rules, prose) is for the agent and ignored here.
 */
export interface LayerCatalogue {
  layers: Array<{ name: string }>;
  /**
   * Prefixes a stereotype may carry in front of the element name, e.g.
   * "ArchiMate3::ArchiMate_" for EA's ArchiMate MDG. Stripped before matching, so the
   * catalogue lists each element once by name instead of once per naming convention.
   */
  stereotypePrefixes?: string[];
  /**
   * `stereotype` and every entry of `stereotypes` are matched with and without their profile
   * prefix, case-insensitively — so one entry recognises the same element whether it was
   * created as "ArchiMate3::ArchiMate_ApplicationComponent" in EA or with a shorter form.
   */
  elements: Array<{ name: string; layer: string; aspect?: string; stereotype?: string; stereotypes?: string[] }>;
}
