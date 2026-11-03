/**
 * What this PCS can create, read from what it declares about itself — the OSLC snapshot in the
 * knowledge base (rules-seed/platform/oslc-api.json, kept current by scripts/sync-oslc-api.mjs).
 *
 * Nothing here is written by hand: the plain element, diagram and connector types are the shapes'
 * allowed values, and the profile types — "ArchiMate3::ArchiMate_Goal(UML::Class)", the form PCS
 * expects as dcterms:type — come from cfprofileresource and cfprofilelinktype. A PCS upgrade or a
 * new MDG is a re-sync of the snapshot, not a code change.
 *
 * Profile types matter because they are the only way to create a real profile element over OSLC.
 * Sent as a plain type plus the stereotype name, PCS creates a local stereotype that merely reads
 * "ArchiMate3::ArchiMate_Goal" (t_xref: Name=…;GUID=…); sent as the profile type, it creates the
 * MDG's own (Name=ArchiMate_Goal;FQName=ArchiMate3::ArchiMate_Goal) — verified on PCS 6.1.
 */

import type { OslcApiSnapshot } from "./oslc-api.js";

export type ProfileKind = "element" | "diagram" | "connector";

export interface ProfileType {
  kind: ProfileKind;
  /** "ArchiMate3" */
  profile: string;
  /** "ArchiMate_Goal" */
  name: string;
  /** The EA type it is created on: "Class", "Logical", "Association". */
  base: string;
  /** What PCS takes as dcterms:type: "ArchiMate3::ArchiMate_Goal(UML::Class)". */
  pcsType: string;
}

export interface PlatformCatalog {
  /** Where it was read from, for ea_status and the logs. */
  source: string;
  elementTypes: readonly string[];
  diagramTypes: readonly string[];
  connectorTypes: readonly string[];
  /** The ss:direction values a connector takes ("Source -> Destination", …). */
  connectorDirections: readonly string[];
  /** By "Profile::Name" and kind. */
  profileTypes: ReadonlyMap<string, readonly ProfileType[]>;
}

/** "ArchiMate3::ArchiMate_Goal(UML::Class)" → its parts; null for anything else. */
export function parseProfileType(value: string, kind: ProfileKind): ProfileType | null {
  const match = /^(?<profile>[^:()]+)::(?<name>[^()]+)\(UML::(?<base>[^()]+)\)$/.exec(value.trim());
  if (!match?.groups) return null;
  const { profile, name, base } = match.groups as { profile: string; name: string; base: string };
  return { kind, profile, name, base, pcsType: value.trim() };
}

function typeProperty(snapshot: OslcApiSnapshot, shape: string) {
  return snapshot.shapes[shape]?.properties.find(p => p.name === "type");
}

/**
 * The catalogue from a snapshot. `uncreatable` are plain connector types the snapshot lists but
 * PCS answers with 400 — a verified platform fact kept in the knowledge base (platform.json).
 */
export function catalogFromOslcApi(
  snapshot: OslcApiSnapshot, source: string, uncreatable: ReadonlySet<string> = new Set()
): PlatformCatalog {
  const resourceSets = typeProperty(snapshot, "cfresource")?.allowedValueSets ?? [];
  const setOf = (word: string) => resourceSets.find(s => (s.label ?? "").includes(word))?.values ?? [];

  const profileTypes = new Map<string, ProfileType[]>();
  const add = (type: ProfileType | null) => {
    if (!type) return;
    const key = `${type.profile}::${type.name}`;
    profileTypes.set(key, [...(profileTypes.get(key) ?? []), type]);
  };
  for (const set of typeProperty(snapshot, "cfprofileresource")?.allowedValueSets ?? []) {
    const kind: ProfileKind = (set.label ?? "").includes("Diagram") ? "diagram" : "element";
    set.values.forEach(value => add(parseProfileType(value, kind)));
  }
  (typeProperty(snapshot, "cfprofilelinktype")?.allowedValues ?? [])
    .forEach(value => add(parseProfileType(value, "connector")));

  return {
    source,
    elementTypes: setOf("Element"),
    diagramTypes: setOf("Diagram"),
    connectorTypes: (typeProperty(snapshot, "cflinktype")?.allowedValues ?? []).filter(t => !uncreatable.has(t)),
    connectorDirections: snapshot.shapes.cflinktype?.properties.find(p => p.name === "direction")?.allowedValues ?? [],
    profileTypes,
  };
}

/** A "Profile::Name" stereotype of a profile this PCS declares, of the given kind. */
export type ProfileLookup =
  | { found: ProfileType[] }
  | { unknownName: string; profile: string; closest: string[] }
  | { notAProfile: true };

/**
 * What a stereotype means here. Only "Profile::Name" of a declared profile is a profile type;
 * an unqualified name, or one of a profile PCS does not declare (EAREQ::, an organisation's own),
 * is a plain stereotype and stays the caller's business.
 */
export function lookupProfileType(catalog: PlatformCatalog, stereotype: string, kind: ProfileKind): ProfileLookup {
  const given = stereotype.trim();
  const separator = given.indexOf("::");
  if (separator <= 0) return { notAProfile: true };
  const profile = given.slice(0, separator);
  const ofProfile = [...catalog.profileTypes.values()].flat().filter(t => t.profile === profile && t.kind === kind);
  if (ofProfile.length === 0) return { notAProfile: true };
  const found = (catalog.profileTypes.get(given) ?? []).filter(t => t.kind === kind);
  if (found.length) return { found };
  return { unknownName: given, profile, closest: closestNames(given.slice(separator + 2), ofProfile) };
}

/**
 * The names of a profile sharing the most words with `name` ("ArchiMate_Component" →
 * …ApplicationComponent). Words every name of the profile has ("Archi", "Mate") say nothing.
 */
function closestNames(name: string, candidates: readonly ProfileType[]): string[] {
  const words = (s: string) => new Set(s.split(/(?=[A-Z])|[_\s]+/).map(w => w.toLowerCase()).filter(Boolean));
  const common = candidates.map(c => words(c.name)).reduce((a, b) => new Set([...a].filter(w => b.has(w))));
  const wanted = new Set([...words(name)].filter(w => !common.has(w)));
  return candidates
    .map(c => ({ c, shared: [...words(c.name)].filter(w => wanted.has(w)).length }))
    .filter(x => x.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.c.name.length - b.c.name.length)
    .slice(0, 4)
    .map(x => `${x.c.profile}::${x.c.name} (${x.c.base})`);
}

/** What a create sends: the dcterms:type, and a stereotype only when it is not a profile's own. */
export interface CreateType {
  dctermsType: string;
  /** A plain stereotype, sent as ss:stereotype; undefined when the profile type carries it. */
  stereotype: string | undefined;
  /** Set when a profile type is created; its base may differ from the plain type asked for. */
  profileType?: ProfileType;
}

/**
 * The type a create sends for `plainType` and `stereotype`. A stereotype naming a profile type
 * ("ArchiMate3::ArchiMate_Goal") becomes that type, on the base PCS declares for it — so a caller
 * cannot get the base wrong, and gets the MDG's element rather than a look-alike. A plain
 * stereotype rides along as before; a profile name the profile does not have is a problem.
 */
export function resolveCreateType(
  catalog: PlatformCatalog, kind: ProfileKind, plainType: string, stereotype: string | undefined
): CreateType | { problem: string } {
  // A profile type given as the type ("ArchiMate3::Application" as diagramType) means what it
  // means as the stereotype; refused, the same request failed in a live run and was misread later.
  if (!("notAProfile" in lookupProfileType(catalog, plainType, kind))) {
    if (!stereotype?.trim()) return resolveCreateType(catalog, kind, plainType, plainType);
    // With a second stereotype besides, it went to PCS as it was and came back 400 ("is not a
    // valid Enterprise Architect Resource type") — an approved card that failed in a live run.
    if (stereotype.trim() !== plainType.trim()) {
      return {
        problem: `"${plainType}" is a profile type and carries its own stereotype, so "${stereotype}" cannot be ` +
          `added to it. Send "${plainType}" alone; say "${stereotype}" in the name or description instead.`,
      };
    }
  }
  if (!stereotype?.trim()) return { dctermsType: plainType, stereotype: undefined };
  const lookup = lookupProfileType(catalog, stereotype, kind);
  if ("notAProfile" in lookup) return { dctermsType: plainType, stereotype };
  if ("unknownName" in lookup) {
    return {
      problem: `"${lookup.unknownName}" is not ${kind === "element" ? "an" : "a"} ${kind} of the ${lookup.profile} profile.` +
        (lookup.closest.length ? ` Closest: ${lookup.closest.join(", ")}.` : "") +
        ` ea_get_resource_shape('${kind === "connector" ? "cfprofilelinktype" : "cfprofileresource"}') lists them all.`,
    };
  }
  const chosen = lookup.found.find(t => t.base === plainType) ?? lookup.found[0]!;
  return { dctermsType: chosen.pcsType, stereotype: undefined, profileType: chosen };
}
