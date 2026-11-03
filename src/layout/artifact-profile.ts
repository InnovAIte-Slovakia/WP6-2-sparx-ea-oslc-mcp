/**
 * Which kind of artifact is this diagram, and therefore how should it be laid out.
 *
 * The EA diagram type alone is not enough, and that is a measured fact rather than a
 * precaution: in the whole reference model NOT ONE diagram has a Stereotype set,
 * requirement diagrams are typed `Custom`, and BPMN process diagrams are typed `Analysis`.
 * Trusting Diagram_Type would classify both as "unknown" and fall through to a square grid,
 * which is exactly the reported complaint.
 *
 * So detection reads the ELEMENT COMPOSITION, with the diagram type as one signal among
 * others. WHICH composition means which profile is policy, not code: the ordered
 * `profileDetection` rules of the engine policy (knowledge base, LAYOUT_ENGINE_POLICY). This
 * module only evaluates them. Composition measured on the reference model:
 *   Custom      → Requirement 79, Boundary 22, Text 8, Note 6
 *   Use Case    → Requirement 103, UseCase 96, Actor 61, Boundary 31
 *   Analysis    → ActivityPartition 92, Activity 90, Event 83, Decision 16
 *   Logical     → Class 259, Package 94, Boundary 44
 */

import { enginePolicy, isBpmnStereotype, type ProfileDetectionRule, type ProfileHints } from "./engine-policy.js";
import { DiagramElement } from "../types/diagram.js";

/** A profile the policy names ("archimate", "use_case", …); "generic" when none matches. */
export type ArtifactProfile = string;

export const GENERIC_PROFILE = "generic";

/** The profiles the policy can recognise, and "generic". */
export function artifactProfiles(): string[] {
  return [...new Set([...enginePolicy().profileDetection.map(r => r.profile), GENERIC_PROFILE])];
}

export interface ProfileDetection {
  profile: ArtifactProfile;
  /** 0..1 — how much to trust it. Composition evidence scores higher than a type hint. */
  confidence: number;
  /** Human-readable justification, surfaced in the tool output so the choice is auditable. */
  reason: string;
}

interface Composition {
  diagramType: string;
  total: number;
  count: (type: string) => number;
  stereotypes: string[];
}

/** The stereotypes a rule's stereotype conditions matched, or null when one of its conditions fails. */
function evaluate(rule: ProfileDetectionRule, c: Composition): string[] | null {
  const matched: string[] = [];
  if (rule.diagramTypeStartsWith && !rule.diagramTypeStartsWith.some(p => c.diagramType.startsWith(p.toLowerCase()))) return null;
  if (rule.diagramTypeIs && !rule.diagramTypeIs.some(t => c.diagramType === t.toLowerCase())) return null;
  if (rule.stereotypeStartsWith) {
    const hits = c.stereotypes.filter(s => rule.stereotypeStartsWith!.some(p => s.startsWith(p)));
    if (!hits.length) return null;
    matched.push(...hits);
  }
  if (rule.bpmnStereotypesAtLeast !== undefined) {
    const hits = c.stereotypes.filter(isBpmnStereotype);
    if (hits.length < rule.bpmnStereotypesAtLeast) return null;
    matched.push(...hits);
  }
  if (rule.hasAllTypes && !rule.hasAllTypes.every(t => c.count(t) > 0)) return null;
  if (rule.hasAnyType && !rule.hasAnyType.some(t => c.count(t) > 0)) return null;
  if (rule.hasNoType && rule.hasNoType.some(t => c.count(t) > 0)) return null;
  if (rule.shareAbove && !(c.count(rule.shareAbove.type) / c.total > rule.shareAbove.share)) return null;
  return matched;
}

function explain(reason: string, c: Composition, stereotypes: string[]): string {
  return reason
    .replace(/\{n:([^}]+)\}/g, (_, type: string) => String(c.count(type)))
    .replace(/\{total\}/g, String(c.total))
    .replace(/\{stereotypes\}/g, stereotypes.slice(0, 3).join(", "));
}

export function resolveArtifactProfile(input: {
  diagramType?: string;
  elements: DiagramElement[];
}, rules: ProfileDetectionRule[] = enginePolicy().profileDetection): ProfileDetection {
  const { elements } = input;
  if (elements.length === 0) {
    return { profile: GENERIC_PROFILE, confidence: 0.3, reason: "diagram has no elements" };
  }

  const counts = new Map<string, number>();
  for (const el of elements) counts.set(el.type, (counts.get(el.type) ?? 0) + 1);
  const composition: Composition = {
    diagramType: (input.diagramType ?? "").trim().toLowerCase(),
    total: elements.length,
    count: type => counts.get(type) ?? 0,
    stereotypes: [...new Set(elements.flatMap(el => (el.stereotype ? [el.stereotype] : [])))],
  };

  for (const rule of rules) {
    const stereotypes = evaluate(rule, composition);
    if (stereotypes) {
      return { profile: rule.profile, confidence: rule.confidence, reason: explain(rule.reason, composition, stereotypes) };
    }
  }

  // Nothing recognised — keep the plain graph engines rather than guess.
  const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    profile: GENERIC_PROFILE,
    confidence: 0.4,
    reason: `no artifact pattern matched (dominant type: ${dominant?.[0] ?? "unknown"} ×${dominant?.[1] ?? 0})`,
  };
}

/** How the container engine lays this profile out: its own hints, else the generic ones. */
export function profileLayoutHints(profile: ArtifactProfile): ProfileHints {
  const hints = enginePolicy().profileHints;
  return hints[profile] ?? hints[GENERIC_PROFILE] ?? { direction: "DOWN", equalise: "none", useContainerEngine: false };
}
