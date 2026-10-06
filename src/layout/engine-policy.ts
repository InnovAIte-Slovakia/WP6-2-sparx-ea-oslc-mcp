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
 * Nothing here is required: with no rules store the built-in defaults apply and layout
 * works exactly as it did before, which is what keeps a bare STDIO install running.
 */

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
}

/**
 * Built-in defaults, used when no rule is stored.
 *
 * Provenance: measured on the reference model, except `containerTypes`, which
 * also covers Component/Node/ExecutionEnvironment/Device because deployment and component
 * diagrams nest through them.
 */
export const ENGINE_POLICY_DEFAULTS: EnginePolicy = {
  containerTypes: [
    "Boundary", "Package", "ActivityPartition",
    "Component", "Node", "ExecutionEnvironment", "Device",
  ],
  frameTypes: ["Boundary", "Package", "ActivityPartition"],
  membershipConnectors: ["Aggregation", "Composition", "Nesting", "Package"],
  profileMemberTypes: {
    // The reference model puts use cases inside the system frame and leaves actors outside it, in the
    // gutters between groups — so actors are deliberately absent here.
    use_case: ["UseCase"],
    requirement: ["Requirement"],
    actor_catalog: ["Actor"],
    business_process: ["Activity", "Event", "Decision", "StateNode"],
  },
  bpmnStereotypes: [
    "Lane", "Pool", "StartEvent", "EndEvent", "IntermediateEvent",
    "Gateway", "BusinessProcess", "Activity",
  ],
  overlapRetrySpacing: [1, 1.5, 2, 2.5],
  unconnectedBlockMinElements: 4,
};

let active: EnginePolicy = ENGINE_POLICY_DEFAULTS;

/** Sets that are rebuilt whenever the policy changes, so lookups stay O(1). */
let containerSet = new Set(active.containerTypes);
let frameSet = new Set(active.frameTypes);
let membershipSet = new Set(active.membershipConnectors);
let bpmnSet = new Set(active.bpmnStereotypes);

function reindex(): void {
  containerSet = new Set(active.containerTypes);
  frameSet = new Set(active.frameTypes);
  membershipSet = new Set(active.membershipConnectors);
  bpmnSet = new Set(active.bpmnStereotypes);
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

/** Element types that belong inside a container for this profile, or null when unknown. */
export function profileMembers(profile: string): Set<string> | null {
  const types = active.profileMemberTypes[profile];
  return types ? new Set(types) : null;
}
