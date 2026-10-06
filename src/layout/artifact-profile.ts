/**
 * Which kind of artifact is this diagram, and therefore how should it be laid out.
 *
 * The EA diagram type alone is not enough, and that is a measured fact rather than a
 * precaution: in the whole reference model NOT ONE diagram has a Stereotype set,
 * requirement diagrams are typed `Custom`, and BPMN process diagrams are typed `Analysis`.
 * Trusting Diagram_Type would classify both as "unknown" and fall through to a square grid,
 * which is exactly the reported complaint.
 *
 * So detection reads the ELEMENT COMPOSITION, with the diagram type only as a tiebreaker.
 * Composition measured on the reference model:
 *   Custom      → Requirement 79, Boundary 22, Text 8, Note 6
 *   Use Case    → Requirement 103, UseCase 96, Actor 61, Boundary 31
 *   Analysis    → ActivityPartition 92, Activity 90, Event 83, Decision 16
 *   Logical     → Class 259, Package 94, Boundary 44
 */

import { isBpmnStereotype } from "./engine-policy.js";
import { DiagramElement } from "../types/diagram.js";

export type ArtifactProfile =
  | "requirement"
  | "use_case"
  | "actor_catalog"
  | "business_process"
  | "archimate"
  | "generic";

export const ARTIFACT_PROFILES: ArtifactProfile[] = [
  "requirement", "use_case", "actor_catalog", "business_process", "archimate", "generic"
];

export interface ProfileDetection {
  profile: ArtifactProfile;
  /** 0..1 — how much to trust it. Composition evidence scores higher than a type hint. */
  confidence: number;
  /** Human-readable justification, surfaced in the tool output so the choice is auditable. */
  reason: string;
}

function countTypes(elements: DiagramElement[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const el of elements) counts.set(el.type, (counts.get(el.type) ?? 0) + 1);
  return counts;
}

function countStereotypes(elements: DiagramElement[]): Set<string> {
  const set = new Set<string>();
  for (const el of elements) if (el.stereotype) set.add(el.stereotype);
  return set;
}

// BPMN stereotypes moved to engine-policy.ts (isBpmnStereotype) — policy, not a fact.

export function resolveArtifactProfile(input: {
  diagramType?: string;
  elements: DiagramElement[];
}): ProfileDetection {
  const { elements } = input;
  const diagramType = (input.diagramType ?? "").trim().toLowerCase();

  if (elements.length === 0) {
    return { profile: "generic", confidence: 0.3, reason: "diagram has no elements" };
  }

  const t = countTypes(elements);
  const n = elements.length;
  const at = (type: string) => t.get(type) ?? 0;
  const stereotypes = countStereotypes(elements);

  // 1. ArchiMate — the methodology KB prescribes a row-per-layer grid for these, so they
  //    must NOT be routed to the container engine.
  if (diagramType.startsWith("archimate") || [...stereotypes].some(s => s.startsWith("ArchiMate"))) {
    return { profile: "archimate", confidence: 0.95, reason: `ArchiMate diagram — layout follows the methodology row rules` };
  }

  // 2. Business process. Stereotypes are the strong signal (25/26 elements carry one on the
  //    reference BPMN diagram); the type fallback covers profile-less activity diagrams.
  const bpmnStereo = [...stereotypes].filter(isBpmnStereotype);
  if (at("ActivityPartition") > 0 || bpmnStereo.length >= 2) {
    return {
      profile: "business_process",
      confidence: 0.95,
      reason: at("ActivityPartition") > 0
        ? `${at("ActivityPartition")} ActivityPartition lane(s) present`
        : `BPMN stereotypes present (${bpmnStereo.slice(0, 3).join(", ")})`,
    };
  }
  if (at("Activity") > 0 && at("Event") > 0) {
    return { profile: "business_process", confidence: 0.8, reason: `${at("Activity")} Activity + ${at("Event")} Event elements` };
  }

  // 3. Use case vs a bare actor catalogue.
  if (at("Actor") > 0 && at("UseCase") > 0) {
    return { profile: "use_case", confidence: 0.95, reason: `${at("Actor")} Actor + ${at("UseCase")} UseCase elements` };
  }
  if (at("Actor") > 0 && at("UseCase") === 0 && at("Actor") / n > 0.5) {
    return { profile: "actor_catalog", confidence: 0.85, reason: `${at("Actor")} Actor elements and no use cases` };
  }
  if (at("UseCase") > 0 && diagramType === "use case") {
    return { profile: "use_case", confidence: 0.7, reason: `Use Case diagram with ${at("UseCase")} use case(s), no actors placed` };
  }

  // 4. Requirements. Majority test rather than "any", so a single requirement traced onto a
  //    class diagram does not hijack the layout.
  if (at("Requirement") / n > 0.5) {
    return {
      profile: "requirement",
      confidence: 0.9,
      reason: `${at("Requirement")}/${n} elements are Requirements`,
    };
  }

  // 5. Nothing recognised — keep today's behaviour rather than guess.
  const dominant = [...t.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    profile: "generic",
    confidence: 0.4,
    reason: `no artifact pattern matched (dominant type: ${dominant?.[0] ?? "unknown"} ×${dominant?.[1] ?? 0})`,
  };
}

/** Which container engine setting each profile wants. */
export function profileLayoutHints(profile: ArtifactProfile): {
  direction: "DOWN" | "RIGHT";
  equalise: "none" | "height" | "width";
  useContainerEngine: boolean;
} {
  switch (profile) {
    case "business_process":
      // Measured on the reference model: lanes are VERTICAL and the flow runs top-down,
      // with every lane sharing the pool's height.
      return { direction: "DOWN", equalise: "height", useContainerEngine: true };
    case "use_case":
    case "requirement":
    case "actor_catalog":
      return { direction: "DOWN", equalise: "none", useContainerEngine: true };
    case "archimate":
    case "generic":
    default:
      return { direction: "DOWN", equalise: "none", useContainerEngine: false };
  }
}
