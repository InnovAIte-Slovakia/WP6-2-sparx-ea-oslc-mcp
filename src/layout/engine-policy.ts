/**
 * Layout-engine POLICY — the decisions the engine makes, lifted out of the code.
 *
 * Three kinds of constant were tangled together in the layout modules and only one of them
 * belonged there:
 *
 *   - POLICY    which EA types count as containers, which connectors mean ownership, how
 *               far to widen spacing when a layout overlaps. These are methodology
 *               decisions: they change per deployment and per model, and every new diagram
 *               type used to need a code edit. They live HERE, sourced from the knowledge
 *               base.
 *   - PROTOCOL  how EA stores what it stores — EDGE=1..4, negative RectTop, the DUID blob.
 *               Not choices. They stay in the code, because a wrong value in a rule would
 *               silently corrupt a write.
 *   - ALGORITHM the sqrt that sizes a box to its label, the ELK invocation, lifeline
 *               ordering. Computations, not configuration. They stay in the code too.
 *
 * The policy is a process-wide value rather than a parameter threaded through every call,
 * because it is constant for a deployment: one knowledge base, one set of rules, refreshed
 * on the same TTL as everything else. `setEnginePolicy` is called once at the start of a
 * layout run. If policy ever had to differ per REQUEST this would need to become an
 * argument again — the singleton is the thing that would break.
 *
 * Nothing here is required: with no rules store the policy in the seed file applies
 * (rules-seed/layout/rules.json, LAYOUT_ENGINE_POLICY, shipped in the image), which is what
 * keeps a bare STDIO install running. The code holds no second copy of it.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * One way to recognise an artifact profile from what a diagram holds. Every condition given
 * must hold; the first rule of the policy's list that matches decides.
 */
export interface ProfileDetectionRule {
  profile: string;
  /** 0..1 — how much to trust it. Composition evidence scores higher than a type hint. */
  confidence: number;
  /**
   * Why, for the tool output. "{n:Type}" is the number of elements of that type, "{total}" of
   * all elements, "{stereotypes}" the stereotypes that matched a stereotype condition.
   */
  reason: string;
  /** The diagram type, in lower case, starts with one of these. */
  diagramTypeStartsWith?: string[];
  /** The diagram type, in lower case, is one of these. */
  diagramTypeIs?: string[];
  /** Some element's stereotype starts with one of these. */
  stereotypeStartsWith?: string[];
  /** At least this many distinct stereotypes on the diagram are BPMN ones (bpmnStereotypes). */
  bpmnStereotypesAtLeast?: number;
  /** Every one of these element types is present. */
  hasAllTypes?: string[];
  /** At least one of these element types is present. */
  hasAnyType?: string[];
  /** None of these element types is present. */
  hasNoType?: string[];
  /** More than `share` of the elements are of `type`. */
  shareAbove?: { type: string; share: number };
}

/** How the container engine lays out an artifact profile. */
export interface ProfileHints {
  direction: "DOWN" | "RIGHT";
  equalise: "none" | "height" | "width";
  useContainerEngine: boolean;
}

/** Engines the automatic selection chooses from. */
export type EngineAlgorithm = "dagre" | "d3-force" | "planar" | "sequence";

export type LayoutDirection = "TB" | "LR" | "BT" | "RL";

/** The engine and direction a diagram type starts from in automatic selection. */
export interface DiagramTypeLayout {
  engine: EngineAlgorithm;
  direction: LayoutDirection;
}

const ENGINES: readonly string[] = ["dagre", "d3-force", "planar", "sequence"];
const DIRECTIONS: readonly string[] = ["TB", "LR", "BT", "RL"];

/** Everything the layout engine decides that is a choice rather than a fact about EA. */
export interface EnginePolicy {
  /**
   * EA element types that may hold other elements. A diagram containing one of these,
   * plus a signal of what belongs inside, runs the container engine.
   */
  containerTypes: string[];
  /**
   * Containers whose GEOMETRY may be read as containment.
   *
   * A Boundary or Package exists in order to enclose things, so one rect inside another is
   * a statement of intent. A Component or Node is a thing in its own right — a large one
   * overlapping a small one says nothing, and reading it as ownership produced a diagram
   * where a service "contained" the database it merely calls. Those gain children only
   * through an explicit relationship.
   */
  frameTypes: string[];
  /** Connector types that state ownership, and therefore membership of a container. */
  membershipConnectors: string[];
  /** Per artifact profile, the element types that belong INSIDE its containers. */
  profileMemberTypes: Record<string, string[]>;
  /** Stereotypes that identify a BPMN diagram, as they appear in the reference model. */
  bpmnStereotypes: string[];
  /**
   * Spacing multipliers tried, in order, when a computed layout still overlaps.
   *
   * ELK does not overlap siblings it can separate; leftover overlap means the space it was
   * given was too tight. More room is therefore the fix. The ladder ends where it does
   * because beyond that the diagram is so sparse that the overlap was not a spacing
   * problem and a bigger number will not find it either.
   */
  overlapRetrySpacing: number[];
  /**
   * A diagram with at least this many elements and NO relationships among them — a screen
   * catalogue, a list of test scenarios — is laid out as a wrapped block by the container
   * engine instead of by dagre. With no edges dagre has one layer, and one layer is one
   * row: four unrelated boxes measured aspectRatio 15.5. 0 turns this off.
   */
  unconnectedBlockMinElements: number;
  /**
   * How a diagram's artifact profile is recognised, in order — the first rule that matches
   * decides. The EA diagram type alone does not carry the answer (requirement diagrams are
   * "Custom", BPMN processes "Analysis"), so most rules read the element composition.
   */
  profileDetection: ProfileDetectionRule[];
  /** Container-engine settings per profile; "generic" applies to a profile not listed. */
  profileHints: Record<string, ProfileHints>;
  /**
   * Per diagram type in lower case — EA's names and the words a caller uses for them — the
   * engine and direction automatic selection starts from. Diagram semantics win over graph
   * metrics, which only refine the choice.
   */
  diagramTypeLayouts: Record<string, DiagramTypeLayout>;
  /** Diagram types that read as a flow from a start: kept layered even when they loop back. */
  flowDiagramTypes: string[];
  /**
   * Lines meeting one side of a box end spread across this share of its width (connector-
   * routing.ts spreadEnds). Absent: every line ends at the box's centre, as EA draws it.
   */
  connectorEnds?: { sideShare: number };
}

export const ENGINE_POLICY_RULE = "LAYOUT_ENGINE_POLICY";

const SEED_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "rules-seed", "layout", "rules.json");

/** The policy in the layout seed file. */
export function policyFromSeed(file: string = SEED_FILE): EnginePolicy {
  const seed = JSON.parse(readFileSync(file, "utf8")) as { rules?: Array<{ rule_code: string; rule_data?: unknown }> };
  const data = seed.rules?.find(r => r.rule_code === ENGINE_POLICY_RULE)?.rule_data as EnginePolicy | undefined;
  if (!data) throw new Error(`${file} has no ${ENGINE_POLICY_RULE} rule`);
  return data;
}

const DETECTION_LISTS = ["diagramTypeStartsWith", "diagramTypeIs", "stereotypeStartsWith", "hasAllTypes", "hasAnyType", "hasNoType"] as const;

/** What is wrong with the detection rules and hints of a policy; empty when they can be used. */
export function policyProblems(policy: Partial<EnginePolicy>): string[] {
  const problems: string[] = [];
  const isList = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === "string" && x.length > 0);
  (policy.profileDetection ?? []).forEach((rule, i) => {
    const at = `profileDetection[${i}]`;
    if (typeof rule.profile !== "string" || !rule.profile) problems.push(`${at} has no profile`);
    if (typeof rule.confidence !== "number" || rule.confidence < 0 || rule.confidence > 1) problems.push(`${at} needs a confidence 0..1`);
    if (typeof rule.reason !== "string") problems.push(`${at} has no reason`);
    for (const list of DETECTION_LISTS) {
      if (rule[list] !== undefined && !isList(rule[list])) problems.push(`${at}.${list} must be a list of names`);
    }
    if (rule.shareAbove !== undefined && (typeof rule.shareAbove.type !== "string" || typeof rule.shareAbove.share !== "number")) {
      problems.push(`${at}.shareAbove needs a type and a share`);
    }
  });
  for (const [profile, hints] of Object.entries(policy.profileHints ?? {})) {
    if (!["DOWN", "RIGHT"].includes(hints.direction) || !["none", "height", "width"].includes(hints.equalise)
        || typeof hints.useContainerEngine !== "boolean") {
      problems.push(`profileHints.${profile} needs direction DOWN|RIGHT, equalise none|height|width and useContainerEngine`);
    }
  }
  for (const [type, layout] of Object.entries(policy.diagramTypeLayouts ?? {})) {
    if (type !== type.trim().toLowerCase()) problems.push(`diagramTypeLayouts."${type}" must be a lower-case diagram type`);
    if (!ENGINES.includes(layout?.engine) || !DIRECTIONS.includes(layout?.direction)) {
      problems.push(`diagramTypeLayouts."${type}" needs engine ${ENGINES.join("|")} and direction ${DIRECTIONS.join("|")}`);
    }
  }
  if (policy.flowDiagramTypes !== undefined && !isList(policy.flowDiagramTypes)) {
    problems.push("flowDiagramTypes must be a list of diagram types");
  }
  const share = policy.connectorEnds?.sideShare;
  if (policy.connectorEnds !== undefined && !(typeof share === "number" && share >= 0 && share <= 1)) {
    problems.push("connectorEnds.sideShare must be a number from 0 to 1");
  }
  return problems;
}

/** Used when no rule is stored: the seed file's policy. */
export const ENGINE_POLICY_DEFAULTS: EnginePolicy = policyFromSeed();

let active: EnginePolicy = ENGINE_POLICY_DEFAULTS;

/** Sets that are rebuilt whenever the policy changes, so lookups stay O(1). */
let containerSet = new Set(active.containerTypes);
let frameSet = new Set(active.frameTypes);
let membershipSet = new Set(active.membershipConnectors);
let bpmnSet = new Set(active.bpmnStereotypes);
let flowSet = new Set(active.flowDiagramTypes);

function reindex(): void {
  containerSet = new Set(active.containerTypes);
  frameSet = new Set(active.frameTypes);
  membershipSet = new Set(active.membershipConnectors);
  bpmnSet = new Set(active.bpmnStereotypes);
  flowSet = new Set(active.flowDiagramTypes);
}

/**
 * Install a policy for subsequent layout work. Fields absent from `policy` keep their
 * default, so a rule that only wants one more container type states only that.
 */
export function setEnginePolicy(policy: Partial<EnginePolicy> | null | undefined): void {
  active = {
    ...ENGINE_POLICY_DEFAULTS,
    ...(policy ?? {}),
    profileMemberTypes: {
      ...ENGINE_POLICY_DEFAULTS.profileMemberTypes,
      ...(policy?.profileMemberTypes ?? {}),
    },
    profileHints: {
      ...ENGINE_POLICY_DEFAULTS.profileHints,
      ...(policy?.profileHints ?? {}),
    },
    diagramTypeLayouts: {
      ...ENGINE_POLICY_DEFAULTS.diagramTypeLayouts,
      ...(policy?.diagramTypeLayouts ?? {}),
    },
  };
  reindex();
}

/** Restore the built-in defaults. Test seam, and the reset after a failed rule load. */
export function resetEnginePolicy(): void {
  active = ENGINE_POLICY_DEFAULTS;
  reindex();
}

export function enginePolicy(): EnginePolicy {
  return active;
}

// ── Lookups the layout modules use ───────────────────────────────────────────

export function isContainerType(type: string | undefined): boolean {
  return !!type && containerSet.has(type);
}

export function isFrameType(type: string | undefined): boolean {
  return !!type && frameSet.has(type);
}

export function isMembershipConnector(type: string | undefined): boolean {
  return !!type && membershipSet.has(type);
}

export function isBpmnStereotype(stereotype: string | undefined): boolean {
  return !!stereotype && bpmnSet.has(stereotype);
}

/** The engine and direction the policy gives this diagram type (any case), if it names one. */
export function diagramTypeLayout(diagramType: string | undefined): DiagramTypeLayout | undefined {
  const key = diagramType?.trim().toLowerCase();
  return key ? active.diagramTypeLayouts[key] : undefined;
}

export function isFlowDiagramType(diagramType: string | undefined): boolean {
  const key = diagramType?.trim().toLowerCase();
  return !!key && flowSet.has(key);
}

/** Element types that belong inside a container for this profile, or null when unknown. */
export function profileMembers(profile: string): Set<string> | null {
  const types = active.profileMemberTypes[profile];
  return types ? new Set(types) : null;
}
