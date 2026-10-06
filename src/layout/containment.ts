/**
 * Derive diagram nesting from geometry.
 *
 * EA has no ParentID on t_diagramobjects — visual containment on a diagram is expressed
 * purely by one rect lying inside another, with z-order (Sequence) deciding what is drawn
 * behind what. So the nesting an author created by hand can only be recovered by measuring
 * it, which is what this does.
 *
 * Recovering it matters: it is what lets auto-layout re-flow the members of a Boundary
 * without tearing them out of it.
 */

import { DiagramEdge, DiagramElement } from "../types/diagram.js";

/**
 * Layout-only edges parent → child for MODEL ownership (t_object.ParentID) between two
 * elements of the same type that are both on the diagram — a requirement refined into
 * sub-requirements, a use case owning its sub-cases.
 *
 * Without them the engines had no idea the pair belonged together: a requirement tree
 * came out as a flat grid with each child wherever it fell. As an edge the child lands
 * below (or beside) its parent. Container ownership is left to containment, and a pair
 * already joined by a real connector gains nothing. The edges are never drawn.
 */
export function ownershipEdges(
  elements: DiagramElement[],
  parentOf: (id: string) => string | undefined,
  existing: DiagramEdge[]
): DiagramEdge[] {
  const byId = new Map(elements.map(el => [el.id, el]));
  const linked = new Set(existing.flatMap(e => [`${e.from}->${e.to}`, `${e.to}->${e.from}`]));
  const out: DiagramEdge[] = [];
  for (const child of elements) {
    const parentId = parentOf(child.id);
    const parent = parentId !== undefined ? byId.get(parentId) : undefined;
    if (!parent || parent.id === child.id) continue;
    if (parent.type !== child.type || isContainerType(parent.type)) continue;
    if (linked.has(`${parent.id}->${child.id}`)) continue;
    out.push({ from: parent.id, to: child.id, layoutOnly: true });
  }
  return out;
}

/**
 * Element types that can visually enclose others in EA.
 *
 * Component and Node earn their place: a component diagram nests sub-components inside the
 * service that owns them, and a deployment diagram puts artifacts inside the node they run
 * on. Leaving them out left those diagrams with their frames drawn but empty.
 *
 * The risk of a false positive — two components that merely overlap being read as nested —
 * is contained by the rules in deriveContainment: a container must be strictly larger than
 * what it adopts, and a modelled relationship always overrides geometry.
 */
// Container and frame types are POLICY, not facts about EA — they live in the knowledge
// base so a new diagram type needs a rule, not a code change. See engine-policy.ts.
export { isContainerType, isFrameType } from "./engine-policy.js";
import { isContainerType, isFrameType, isMembershipConnector, profileMembers } from "./engine-policy.js";


interface Rect { left: number; top: number; width: number; height: number }

function area(r: Rect): number {
  return Math.max(1, r.width) * Math.max(1, r.height);
}

/**
 * True when `inner` lies within `outer`, allowing a small tolerance.
 *
 * Tolerance exists because hand-drawn diagrams are a few pixels sloppy — a child nudged
 * 2px past its Boundary edge is still obviously inside it to a reader, and treating it as
 * outside would break the group.
 */
function encloses(outer: Rect, inner: Rect, tolerance: number): boolean {
  return (
    inner.left                >= outer.left - tolerance &&
    inner.top                 >= outer.top - tolerance &&
    inner.left + inner.width  <= outer.left + outer.width + tolerance &&
    inner.top + inner.height  <= outer.top + outer.height + tolerance
  );
}

/**
 * Assign each element its innermost enclosing container, returning a NEW array with
 * `parentId` and `isContainer` filled in. Elements without existing geometry are left at
 * the top level — there is nothing to measure.
 *
 * "Innermost" is the point: the reference model nests Boundary inside Boundary two and three levels
 * deep, so the smallest enclosing container is the real parent, not the outermost frame.
 */
export function deriveContainment(
  elements: DiagramElement[],
  tolerance = 4
): DiagramElement[] {
  const containers = elements.filter(
    el => isFrameType(el.type) && el.existing && el.existing.width > 0
  );

  return elements.map(el => {
    const isContainer = isContainerType(el.type);
    const base: DiagramElement = { ...el, ...(isContainer ? { isContainer: true } : {}) };
    if (!el.existing) return base;

    const self = el.existing;
    let best: { id: string; size: number } | undefined;

    for (const candidate of containers) {
      if (candidate.id === el.id) continue;
      const outer = candidate.existing!;
      if (!encloses(outer, self, tolerance)) continue;
      // A container enclosing another container of equal-or-greater area cannot be its
      // parent; without this an identical pair of rects would each adopt the other.
      if (area(outer) <= area(self)) continue;
      if (!best || area(outer) < best.size) best = { id: candidate.id, size: area(outer) };
    }

    return best ? { ...base, parentId: best.id } : base;
  });
}

/**
 * Element types that belong inside a container, per artifact profile.
 *
 * Used only when a diagram carries no nesting to recover — a diagram assembled over OSLC
 * has none, because nesting is geometry and nothing has been positioned yet.
 */
// Per-profile member types moved to engine-policy.ts (profileMembers).

/**
 * Connector types that state ownership, and therefore membership of a container.
 *
 * EA models grouping with an Aggregation or Composition from the whole to the part. Every
 * other kind — Dependency, Association, ControlFlow — describes behaviour between two
 * things that remain separate.
 */
// Membership connectors moved to engine-policy.ts (isMembershipConnector).

/** Stereotypes that turn a membership-typed connector into a plain dependency. */
const NOT_MEMBERSHIP_STEREOTYPES = new Set(["import", "merge", "access", "use"]);

/**
 * Invent the nesting an author would have drawn, for a diagram that has none.
 *
 * Two signals, strongest first:
 *
 *   1. A relationship FROM a container TO an element means membership. This is how EA
 *      models express grouping (an Aggregation from the grouping element), and it is
 *      unambiguous even with many containers.
 *   2. Failing that, if the diagram has exactly ONE container, every element of the
 *      profile's content type goes inside it. With one candidate there is nothing to guess.
 *
 * Anything still unresolved is left at the top level on purpose. Splitting elements across
 * several containers without a signal would be invention, not layout.
 */
export function synthesiseContainment(
  elements: DiagramElement[],
  edges: Array<{ from: string; to: string; connectorType?: string; connectorStereotype?: string }>,
  profile: string
): { elements: DiagramElement[]; consumedEdges: Set<string> } {
  const containers = elements.filter(el => isContainerType(el.type));
  const consumedEdges = new Set<string>();
  if (containers.length === 0) return { elements, consumedEdges };

  const containerIds = new Set(containers.map(c => c.id));
  const contentTypes = profileMembers(profile);

  // Signal 1 — membership relationships. Containers may be adopted too: a BPMN Pool owns
  // its Lanes, and the reference model nests containers three levels deep.
  const parentByMember = new Map<string, string>();
  const wouldCycle = (child: string, parent: string): boolean => {
    let cursor: string | undefined = parent;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      if (cursor === child) return true;
      seen.add(cursor);
      cursor = parentByMember.get(cursor);
    }
    return false;
  };

  for (const e of edges) {
    if (!containerIds.has(e.from) || e.from === e.to) continue;
    // Only ownership relationships mean membership. Once Component and Node count as
    // containers, a plain Dependency from a service to the database it calls would
    // otherwise be read as "the database lives inside the service" — one run nested five
    // levels deep on exactly that mistake. A call is not a containment.
    if (e.connectorType && !isMembershipConnector(e.connectorType)) continue;
    // EA stores package import/merge as a Package connector with a stereotype. That is a
    // dependency between two packages, not one package inside the other — measured live:
    // an «import» from Front-end to Common drew Common INSIDE Front-end.
    if (NOT_MEMBERSHIP_STEREOTYPES.has((e.connectorStereotype ?? "").toLowerCase())) continue;
    if (parentByMember.has(e.to) || wouldCycle(e.to, e.from)) continue;
    parentByMember.set(e.to, e.from);
    // Structural, not behavioural: once an edge has been read as "belongs to", feeding it
    // to the layout engine as a normal edge distorts the drawing — the pool and its lanes
    // get laid out as a chain and end up overlapping instead of sitting side by side.
    consumedEdges.add(`${e.from}->${e.to}`);
  }

  // Signal 2 — a single container adopts everything of the content type.
  const soleContainer = containers.length === 1 ? containers[0]!.id : undefined;

  // Precedence: an explicit relationship beats overlapping rectangles. Geometry is only
  // trustworthy on a hand-drawn diagram; on one this tool has already laid out, the rects
  // are its OWN previous output, so deferring to them feeds a bad run back into the next
  // one and cements it. A modelled "belongs to" cannot drift that way.
  // A pair joined by a relationship that is explicitly NOT membership (a Dependency, an
  // «import», a flow) is two separate things — geometry that drew one inside the other is
  // stale. Measured live: after a bad run drew Common inside Front-end, the «import»
  // between them was no longer read as nesting but the old rectangles still were.
  const notMemberPairs = new Set<string>();
  for (const e of edges) {
    const membership = e.connectorType
      ? isMembershipConnector(e.connectorType) && !NOT_MEMBERSHIP_STEREOTYPES.has((e.connectorStereotype ?? "").toLowerCase())
      : true;   // untyped edges prove nothing either way
    if (!membership) { notMemberPairs.add(`${e.from}|${e.to}`); notMemberPairs.add(`${e.to}|${e.from}`); }
  }

  const resolved = elements.map(el => {
    const viaEdge = parentByMember.get(el.id);
    if (viaEdge) return { ...el, parentId: viaEdge };
    if (el.parentId && notMemberPairs.has(`${el.id}|${el.parentId}`)) {
      const { parentId: _stale, ...rest } = el;                   // geometry contradicted by the model
      return rest as DiagramElement;
    }
    if (el.parentId) return el;                                   // geometry, kept as fallback
    if (!isContainerType(el.type) && soleContainer && contentTypes?.has(el.type)) {
      return { ...el, parentId: soleContainer };
    }
    return el;
  });

  return { elements: breakParentCycles(resolved, new Set(parentByMember.keys())), consumedEdges };
}

/**
 * Drop parent links that close a loop, sacrificing the GEOMETRIC ones.
 *
 * The two sources can contradict each other: leftover geometry from an earlier layout may
 * say a lane contains the pool while the model says the pool owns the lane. Removing every
 * link in the cycle would discard the modelled truth along with the stale guess — measured
 * as a run that produced no nesting at all — so only links that geometry supplied are
 * eligible to be cut.
 */
function breakParentCycles(elements: DiagramElement[], fromRelationship: Set<string>): DiagramElement[] {
  const parentOf = new Map(elements.map(el => [el.id, el.parentId]));

  const closesCycle = (id: string): boolean => {
    const seen = new Set<string>([id]);
    let cursor = parentOf.get(id);
    while (cursor) {
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = parentOf.get(cursor);
    }
    return false;
  };

  // Cut geometric links first, then re-check: one cut usually frees the whole chain.
  for (const el of elements) {
    if (!el.parentId || fromRelationship.has(el.id)) continue;
    if (closesCycle(el.id)) parentOf.set(el.id, undefined);
  }
  // Anything still looping is relationship-only and genuinely contradictory; break it too
  // rather than hand a cyclic tree to the layout engine.
  for (const el of elements) {
    if (parentOf.get(el.id) && closesCycle(el.id)) parentOf.set(el.id, undefined);
  }

  return elements.map(el => {
    const parent = parentOf.get(el.id);
    if (parent === el.parentId) return el;
    if (!parent) {
      const { parentId: _dropped, ...rest } = el;
      return rest as DiagramElement;
    }
    return { ...el, parentId: parent };
  });
}

/** Children keyed by parent id; top-level elements sit under the empty-string key. */
export function groupByParent(elements: DiagramElement[]): Map<string, DiagramElement[]> {
  const byParent = new Map<string, DiagramElement[]>();
  for (const el of elements) {
    const key = el.parentId ?? "";
    const bucket = byParent.get(key);
    if (bucket) bucket.push(el);
    else byParent.set(key, [el]);
  }
  return byParent;
}

/**
 * Depth of each element in the containment tree (top level = 0).
 *
 * Cycle-guarded: a malformed parent chain must not hang the layout, so a node whose
 * ancestry revisits itself is treated as top level.
 */
export function containmentDepth(elements: DiagramElement[]): Map<string, number> {
  const byId = new Map(elements.map(el => [el.id, el]));
  const depth = new Map<string, number>();

  for (const el of elements) {
    let d = 0;
    const seen = new Set<string>([el.id]);
    let cursor = el.parentId;
    while (cursor && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      d += 1;
      cursor = byId.get(cursor)!.parentId;
    }
    depth.set(el.id, d);
  }
  return depth;
}

/**
 * Apply caller-given membership on top of whatever was derived. An explicit
 * `container → [members]` map is the strongest signal there is — stronger than modelled
 * relationships and geometry — because the caller KNOWS which lane a step belongs to even
 * when nothing in the model says so (a BPMN step's lane is visual, not a relationship).
 *
 * A key becomes a container for this layout even when its type is not a container type —
 * the caller said it holds something (a Class and its Parts on a composite-structure
 * diagram). Ignored (and reported): ids not on the diagram and a mapping that would close a
 * cycle. A member listed under two containers keeps the first.
 */
export function applyExplicitMembership(
  elements: DiagramElement[],
  membership: Record<string, string[]>
): { elements: DiagramElement[]; applied: number; ignored: string[] } {
  const byId = new Map(elements.map(el => [el.id, el]));
  const parentOf = new Map<string, string | undefined>(elements.map(el => [el.id, el.parentId]));
  const ignored: string[] = [];
  const assigned = new Set<string>();

  const closesCycle = (child: string, parent: string): boolean => {
    let cursor: string | undefined = parent;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      if (cursor === child) return true;
      seen.add(cursor);
      cursor = parentOf.get(cursor);
    }
    return false;
  };

  for (const [container, members] of Object.entries(membership)) {
    if (!byId.has(container)) { ignored.push(container); continue; }
    for (const member of members) {
      if (!byId.has(member) || member === container) { ignored.push(member); continue; }
      if (assigned.has(member)) continue;
      if (closesCycle(member, container)) { ignored.push(member); continue; }
      parentOf.set(member, container);
      assigned.add(member);
    }
  }

  const madeContainers = new Set([...assigned].map(m => parentOf.get(m)!));
  return {
    elements: elements.map(el => {
      const parent = parentOf.get(el.id);
      const moved = parent === el.parentId || !parent ? el : { ...el, parentId: parent };
      return madeContainers.has(el.id) && !moved.isContainer ? { ...moved, isContainer: true } : moved;
    }),
    applied: assigned.size,
    ignored,
  };
}
