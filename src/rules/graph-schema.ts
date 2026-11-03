/**
 * The methodology knowledge graph — shape, and why it is shaped that way.
 *
 * A flat rule list has one failure mode that matters here: to find the three rules that
 * govern the step it is on, an agent has to read all of them. That does not scale past a
 * couple of dozen rules, and it puts the whole methodology into the context window on
 * every call — most of it irrelevant to the step in hand.
 *
 * So the methodology is a graph with ONE root and a branching structure, navigated a step
 * at a time:
 *
 *   (:Methodology {key})                                     ← single entry point
 *     ├─[:HAS_WORKFLOW]→   (:Workflow {key})                 a named sequence of steps
 *     │                      ├─[:FIRST_STEP]→ (:Step)
 *     │                      └─[:HAS_STEP]→   (:Step {key, order, goal})
 *     │                                         ├─[:NEXT]→          (:Step)
 *     │                                         ├─[:GOVERNED_BY]→   (:Rule)
 *     │                                         ├─[:USES_ELEMENT]→  (:ElementType)
 *     │                                         ├─[:USES_CONNECTOR]→(:ConnectorType)
 *     │                                         └─[:PRODUCES]→      (:DiagramType)
 *     ├─[:HAS_ELEMENT_TYPE]→   (:ElementType)   ┐ catalogues — reachable because they
 *     ├─[:HAS_CONNECTOR_TYPE]→ (:ConnectorType) │ ARE catalogued, not because some
 *     ├─[:HAS_DIAGRAM_TYPE]→   (:DiagramType)   ┘ step happens to reference them
 *     ├─[:HAS_LAYER]→      (:Layer {name})      ← ArchiMate layer
 *     ├─[:HAS_LAYOUT_PROFILE]→ (:LayoutProfile {key})
 *     ├─[:DEFINES]→        (:Rule)              ← OWNERSHIP: every rule in the seed
 *     └─[:HAS_PRINCIPLE]→  (:Rule)              ← methodology only: binds every step
 *
 *   A methodology DEFINES every rule it ships and HAS_PRINCIPLE only for the ones that bind
 *   every step. The two used to be one relationship, so a rule referenced only by a step
 *   was owned by nobody: removing the methodology left it behind, and a published instance
 *   stripped of its internal methodology still carried that methodology's step rules.
 *   Platform and layout pack have no such split — everything they define is a fact about
 *   the server or the engine, and scoping for them happens elsewhere (TUNES for layout).
 *
 *   (:Step)-[:LAYOUT_PROFILE]→(:LayoutProfile)   geometry this step's diagram gets
 *   (:Rule)-[:TUNES]→(:LayoutProfile)            the numeric rule for that geometry
 *   (:ElementType)-[:IN_LAYER]→(:Layer)
 *   (:Step)-[:IN_LAYER]→(:Layer)                 what a step covers; shared across methodologies
 *   (:Step)-[:PAIRS_WITH {rank}]→(:Step)          another methodology's step it is applied with
 *   (:Rule)-[:REQUIRES]→(:Rule)                 a rule you cannot apply without another
 *   (:ConnectorType)-[:FALLS_BACK_TO]→(:ConnectorType)
 *        the ArchiMate relation this PCS cannot create, and what to use instead
 *
 * The platform branch also carries the OSLC API snapshot (scripts/sync-oslc-api.mjs) — what
 * the PCS declares about itself, replaced wholesale on every seed because nothing curated
 * hangs off it:
 *
 *   (:Platform)-[:HAS_OSLC_API]→(:OslcApi {version, model})
 *     ├─[:HAS_CAPABILITY]→ (:OslcCapability {kind, path})-[:USES_SHAPE]→(:OslcShape)
 *     └─[:HAS_SHAPE]→      (:OslcShape {name})-[:HAS_PROPERTY]→(:OslcProperty)
 *   (:OslcProperty)-[:VALUE_SHAPE]→(:OslcShape)   a nested value (stereotype → stereotypename)
 *
 * The retrieval contract that follows from it:
 *   - asking with no step  → the root, the workflows, and the step NAMES only
 *   - asking for one step  → that step's goal, rules, element types, connector types,
 *                            diagram type, and the KEY of the next step — nothing deeper
 * Neither call returns the whole graph. Walking is the point.
 */

/** Node labels. Kept as constants so Cypher and seed data cannot drift apart. */
export const NODE = {
  methodology: "Methodology",
  workflow: "Workflow",
  step: "Step",
  rule: "Rule",
  elementType: "ElementType",
  connectorType: "ConnectorType",
  diagramType: "DiagramType",
  layer: "Layer",
  layoutProfile: "LayoutProfile",
  platform: "Platform",
  layoutPack: "LayoutPack",
  assistantPack: "AssistantPack",
  oslcApi: "OslcApi",
  oslcCapability: "OslcCapability",
  oslcShape: "OslcShape",
  oslcProperty: "OslcProperty",
} as const;

/** Relationship types. */
export const REL = {
  hasWorkflow: "HAS_WORKFLOW",
  hasLayer: "HAS_LAYER",
  defines: "DEFINES",
  hasPrinciple: "HAS_PRINCIPLE",
  firstStep: "FIRST_STEP",
  hasStep: "HAS_STEP",
  next: "NEXT",
  governedBy: "GOVERNED_BY",
  usesElement: "USES_ELEMENT",
  usesConnector: "USES_CONNECTOR",
  produces: "PRODUCES",
  inLayer: "IN_LAYER",
  requires: "REQUIRES",
  fallsBackTo: "FALLS_BACK_TO",
  hasElementType: "HAS_ELEMENT_TYPE",
  hasConnectorType: "HAS_CONNECTOR_TYPE",
  hasDiagramType: "HAS_DIAGRAM_TYPE",
  hasLayoutProfile: "HAS_LAYOUT_PROFILE",
  hasMethodology: "HAS_METHODOLOGY",
  hasPlatform: "HAS_PLATFORM",
  hasLayout: "HAS_LAYOUT",
  hasAssistant: "HAS_ASSISTANT",
  layoutProfileOf: "LAYOUT_PROFILE",
  tunes: "TUNES",
  hasOslcApi: "HAS_OSLC_API",
  hasCapability: "HAS_CAPABILITY",
  usesShape: "USES_SHAPE",
  hasShape: "HAS_SHAPE",
  hasProperty: "HAS_PROPERTY",
  valueShape: "VALUE_SHAPE",
} as const;

// ── Seed-data shapes ─────────────────────────────────────────────────────────
// What a methodology author writes. Deliberately flat and declarative: edges are
// expressed as key references, and the loader resolves them, so a JSON file can be
// hand-edited without writing Cypher.

export interface ElementTypeSeed {
  key: string;
  /** ArchiMate / methodology name, e.g. "Application Component". */
  name: string;
  /** The EA element type to pass to ea_create_element — NOT always the ArchiMate name. */
  eaType: string;
  /** EA stereotype to stamp, when the profile requires one. */
  stereotype?: string;
  /** ArchiMate layer this element belongs to. */
  layer?: string;
  notes?: string;
}

export interface ConnectorTypeSeed {
  key: string;
  /** Name as the methodology/ArchiMate calls it. */
  name: string;
  /** The exact string ea_create_connector accepts, when this one is creatable. */
  eaType?: string;
  /**
   * "Profile::Name" when this is a profile's relationship (ArchiMate3::ArchiMate_Serving): pass
   * it as ea_create_connector's stereotype and the server creates the profile type.
   */
  stereotype?: string;
  /**
   * False when this PCS rejects it (HTTP 400). Verified against PCS 6.1 — see the
   * connector table in README. A false here with `fallsBackTo` set is the difference
   * between an agent that models correctly and one that collects 400s.
   */
  creatable: boolean;
  /** Key of the connector to use instead when this one is not creatable. */
  fallsBackTo?: string;
  meaning?: string;
}

export interface DiagramTypeSeed {
  key: string;
  name: string;
  /** Diagram type string for ea_create_diagram. */
  eaType: string;
  /** "Profile::Name" when this is a profile's diagram (ArchiMate3::Application): ea_create_diagram's stereotype. */
  stereotype?: string;
  /** Methodology viewpoint this diagram realises, e.g. "EA.04.05 Application integration". */
  viewpoint?: string;
  notes?: string;
}

export interface StepSeed {
  key: string;
  name: string;
  order: number;
  /**
   * Alternative phrasings that should resolve to this step — including the source
   * language. Step keys are English; the analysts prompting the agent write Slovak, so
   * "datovy model" has to reach `data_model` without the agent translating first.
   */
  aliases?: string[];
  /** What this step is for, in one or two sentences. Shown to the agent first. */
  goal: string;
  /** rule_codes governing this step. */
  rules?: string[];
  /** ElementType keys usable in this step. */
  elements?: string[];
  /** ConnectorType keys usable in this step. */
  connectors?: string[];
  /** DiagramType key this step produces. */
  produces?: string;
  /**
   * Layout profile the diagram this step produces will be laid out under. Links the step
   * to the numeric geometry rules, so an agent can see what spacing its diagram will get
   * without having to know that getLayoutRules() exists.
   */
  layoutProfile?: string;
  /** Key of the step that follows. Omit on the last step. */
  next?: string;
  /**
   * Layers this step works on, by name (the methodology declares them). A layer node is shared
   * by every methodology that names it, which is how a step of one methodology finds the steps
   * of another that cover the same ground (TOGAF phase C and ArchiMate's application views).
   */
  layers?: string[];
  /**
   * Steps of other methodologies this one is applied with, by key, best first — for when the
   * layer alone does not tell them apart: TOGAF's data and application phases share the
   * application layer, but one pairs with ArchiMate's information structure view and the other
   * with its application views. A key whose methodology is not seeded is skipped.
   */
  pairsWith?: string[];
}

export interface WorkflowSeed {
  key: string;
  name: string;
  description?: string;
  steps: StepSeed[];
}

export interface MethodologySeed {
  key: string;
  name: string;
  /**
   * Handling label, e.g. "INTERNAL/binding" or "public". Carried so an operator can see at
   * a glance which methodologies must not ship with a published instance.
   */
  classification?: string;
  version?: string;
  source?: string;
  standards?: string[];
  description?: string;
  /** ArchiMate layers this methodology uses. */
  layers?: Array<{ name: string; question?: string }>;
  /**
   * Methodologies this one is applied together with by default (keys), e.g. an architecture
   * method that draws its notation from ArchiMate. Guidance for a step then carries their steps
   * on the same layers; the caller may name others instead.
   */
  alongside?: string[];
  /** Rules that bind everywhere, not only inside one step. */
  principles?: string[];
  /**
   * Layout profiles the diagrams fall under. The numeric layout rules attach to these by
   * their own rule_data.profile, which is what stops them floating unreachable in the
   * graph — a rule nobody can navigate to is a rule nobody will maintain.
   */
  layoutProfiles?: LayoutProfileSeed[];
  workflows?: WorkflowSeed[];
}

export interface LayoutProfileSeed {
  /** Matches LayoutRuleData.profile and the detector in artifact-profile.ts. */
  key: string;
  name: string;
  /** Which engine runs for this profile: the ELK container engine, or a flat one. */
  engine?: string;
  notes?: string;
}

/**
 * What the target Sparx PCS accepts — element, connector and diagram types, plus the rules
 * describing its quirks. PRODUCT knowledge, not methodology: it is true of the server
 * regardless of who models on it, so it ships with ea-mcp and is safe to publish.
 *
 * Generated from the OSLC resource shapes the server itself publishes — see
 * scripts/sync-catalog.mjs — so it cannot drift from what the server actually accepts.
 */
export interface PlatformSeed {
  key: string;
  name: string;
  /** e.g. "Sparx Enterprise Architect Pro Cloud Server". */
  product?: string;
  /** PCS version the catalogue was read from. */
  version?: string;
  description?: string;
  elementTypes?: ElementTypeSeed[];
  connectorTypes?: ConnectorTypeSeed[];
  diagramTypes?: DiagramTypeSeed[];
}

/**
 * How diagrams get laid out: the profiles and the numbers behind them. Also product
 * knowledge — it describes this server's layout engine, not anybody's methodology.
 */
export interface LayoutPackSeed {
  key: string;
  name: string;
  description?: string;
  layoutProfiles?: LayoutProfileSeed[];
}

/**
 * How an AI assistant works with a model through ea-mcp — its system prompt and the task
 * prompts a user starts from (rules of category "assistant_prompt", served as MCP prompts by
 * rules/prompts.ts). Product knowledge like the layout pack: publishable, and separate from any
 * methodology, which keeps deciding WHAT to model.
 */
export interface AssistantPackSeed {
  key: string;
  name: string;
  description?: string;
}

/** What a seeding run wrote, per branch. */
export interface SeedCounts {
  platform: string | null;
  layout: string | null;
  assistant: string | null;
  methodologies: string[];
  elementTypes: number;
  connectorTypes: number;
  diagramTypes: number;
  layoutProfiles: number;
  layers: number;
  rules: number;
  workflows: number;
  steps: number;
  /** OSLC API snapshot (rules-seed/platform/oslc-api.json), when one was seeded. */
  oslcShapes: number;
  oslcProperties: number;
}

// ── Retrieval shapes ─────────────────────────────────────────────────────────

/** The shallow answer: where to start, without any rule bodies. */
export interface MethodologyOverview {
  /** Every methodology on this instance. Empty on one published without any. */
  methodologies: Array<{
    key: string; name: string; version?: string; source?: string;
    standards?: string[]; classification?: string;
  }>;
  /** The first of them, for callers that expect exactly one. Null when there are none. */
  methodology: { key: string; name: string; version?: string; source?: string; standards?: string[] } | null;
  workflows: Array<{
    key: string;
    name: string;
    description?: string;
    firstStep?: string;
    steps: Array<{ key: string; name: string; order: number; goal: string }>;
  }>;
  /** Principles bind across every step, so they are named up front — codes only. */
  principles: Array<{ rule_code: string; rule_name: string }>;
  note?: string;
}

/** Everything one step needs, and nothing from the steps around it. */
/** A step of another methodology that covers the same layers as the step asked for. */
export interface AlongsideStep {
  methodology: string;
  step: string;
  name: string;
  sharedLayers: string[];
}

export interface StepGuidance {
  found: boolean;
  step?: {
    key: string;
    name: string;
    order: number;
    goal: string;
    workflow?: string;
    methodology?: string;
  };
  rules: Array<{
    rule_code: string;
    rule_name: string;
    rule_category: string;
    rule_description?: string;
    rule_data?: unknown;
    priority?: string;
    /** "step" = governs this step · "requires" = prerequisite of one that does · "principle" = binds everywhere */
    via: "step" | "requires" | "principle";
  }>;
  elements: ElementTypeSeed[];
  connectors: Array<ConnectorTypeSeed & { useInstead?: ConnectorTypeSeed }>;
  diagram?: DiagramTypeSeed;
  /** Geometry this step's diagram gets, and the rule_code that tunes it. */
  layoutProfile?: LayoutProfileSeed & { tunedBy?: string };
  /** Where to go next — a key to pass back to this same tool, not the step itself. */
  nextStep?: { key: string; name: string; goal: string };
  /** Candidate step keys when the phrase matched nothing. */
  didYouMean?: string[];
  note?: string;
}
