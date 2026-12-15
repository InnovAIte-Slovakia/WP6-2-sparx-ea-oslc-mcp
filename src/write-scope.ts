/**
 * Write scope: which packages a request may change.
 *
 * A client working on a customer's existing model writes its own part (TO-BE) next to the part
 * that is already there (AS-IS), and until now the only guard was EA_READ_ONLY_MODE for the
 * whole server. A scope names root packages; a write passes when the package of what it writes
 * lies in the subtree of one of them.
 *
 *   X-EA-Write-Scope: pk_{…},pk_{…}     per request (makes the request isolated, like X-EA-Model)
 *   EA_WRITE_SCOPE=pk_{…},pk_{…}        the server's default, for requests without the header
 *
 * Fail closed: with a scope set, a write whose target cannot be told — an unknown tool, raw RDF,
 * an identifier the repository does not know, no db toolset to look it up — is refused.
 *
 * What a write writes is decided per tool (WRITE_TARGETS), never by collecting every identifier
 * in the arguments: placing an AS-IS element on a TO-BE diagram writes only the diagram, and a
 * TO-BE element may name an AS-IS classifier.
 */

/** Parsed scope: the roots as `{GUID}`, or why the value could not be read. */
export type WriteScope = { roots: string[]; error?: undefined } | { roots?: undefined; error: string };

const SCOPE_ROOT = /^(pk|mr)_\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/i;

/** undefined when nothing is set; otherwise the roots, or an error every write will report. */
export function parseWriteScope(raw: string | undefined | null, source: string): WriteScope | undefined {
  if (raw === undefined || raw === null || !raw.trim()) return undefined;
  const items = raw.split(",").map(s => s.trim()).filter(Boolean);
  const bad = items.filter(i => !SCOPE_ROOT.test(i));
  if (bad.length) return { error: `${source}: ${bad.join(", ")} is not a pk_{GUID} or mr_{GUID}.` };
  return { roots: [...new Set(items.map(i => `{${SCOPE_ROOT.exec(i)![2]!.toUpperCase()}}`))] };
}

/** Something whose package decides: an identifier (el_, pk_, mr_, dg_, con_, at_, op_) or a numeric diagram id. */
export type WriteTarget = { identifier: string } | { diagramId: number };

export type WriteTargets =
  | { targets: WriteTarget[] }
  /** Not a change to the EA model, so no scope applies. */
  | { exempt: string }
  /** Cannot be checked against a scope; refused while one is set. */
  | { refuse: string };

const one = (v: unknown): WriteTarget[] => (typeof v === "string" && v.trim() ? [{ identifier: v.trim() }] : []);
const each = (vs: unknown): WriteTarget[] => (Array.isArray(vs) ? vs.flatMap(one) : []);
const field = (items: unknown, name: string): unknown[] =>
  Array.isArray(items) ? items.map(i => (i && typeof i === "object" ? (i as Record<string, unknown>)[name] : undefined)) : [];

/** A numeric Diagram_ID, from a number or "123"; from do_{Diagram_ID}_{Object_ID}, its diagram. */
function diagramIdOf(v: unknown): WriteTarget[] {
  if (typeof v === "number" && Number.isInteger(v)) return [{ diagramId: v }];
  if (typeof v !== "string") return [];
  const m = /^(?:do_)?(\d+)(?:_\d+)?$/.exec(v.trim());
  return m ? [{ diagramId: Number(m[1]) }] : one(v);
}

/**
 * What ea_update_resource changes. Its documented form posts to /{model}/oslc/am/pu/resource/
 * with no id in the path and names the resource in the body (dcterms:identifier); a body that
 * moves it (ss:parentresourceidentifier) also writes into the package it moves to. An id in the
 * path is kept as well, for the older per-resource form.
 */
function updateTargets(a: any): WriteTarget[] {
  const fromPath = IDENTIFIER.test(decodeURIComponent(String(a.updatePath ?? ""))) ? one(a.updatePath) : [];
  const body = typeof a.body === "string" ? a.body : "";
  const fromBody = [...body.matchAll(/<(?:dcterms:identifier|ss:parentresourceidentifier)>\s*([^<]+?)\s*</gi)]
    .flatMap(m => one(m[1]));
  const targets = [...fromPath, ...fromBody];
  // Nothing named anywhere: judge the path, whose refusal says it is not an EA identifier.
  return targets.length ? targets : one(a.updatePath);
}

const parent = (a: any): WriteTargets => ({ targets: one(a.parentResourceIdentifier) });
const onResource = (a: any): WriteTargets => ({ targets: one(a.resourceIdentifier) });
const onDiagram = (a: any): WriteTargets => ({ targets: one(a.diagramGuid) });

/**
 * For each write tool, what it writes. A relationship belongs to its source element, so a TO-BE
 * element may point at an AS-IS one. tool-annotations.test.ts holds every write tool to an entry.
 */
export const WRITE_TARGETS: Record<string, (args: any) => WriteTargets> = {
  ea_create_package: parent,
  ea_create_element: parent,
  ea_create_diagram: parent,
  ea_create_basic_resource: parent,
  ea_create_connector: a => ({ targets: one(a.sourceResourceIdentifier) }),
  ea_place_on_diagram_raw: a => ({ targets: one(a.diagramResourceIdentifier) }),
  ea_add_element_to_diagram: onDiagram,
  ea_add_elements_to_diagram: onDiagram,
  ea_create_resource: () => ({
    refuse: "ea_create_resource posts raw RDF, so what it creates cannot be checked against the write scope. Use ea_create_element, ea_create_package or another specific tool.",
  }),
  ea_update_resource: a => ({ targets: updateTargets(a) }),
  ea_delete_resource: a => ({ targets: one(a.path) }),
  ea_create_tagged_value: onResource,
  ea_create_attribute: a => ({ targets: one(a.elementResourceIdentifier) }),
  ea_create_operation: a => ({ targets: one(a.elementResourceIdentifier) }),
  ea_create_operation_parameter: a => ({ targets: one(a.operationResourceIdentifier) }),
  ea_create_discussion: onResource,
  ea_create_discussion_reply: onResource,
  ea_create_test: onResource,
  ea_create_resource_allocation: onResource,
  ea_create_maintenance_item: onResource,
  ea_create_project_management_item: onResource,
  auto_layout_diagram: a => ({
    targets: a.diagramIdentifier ? one(a.diagramIdentifier)
      : a.diagramResourcePath ? one(a.diagramResourcePath)
      : diagramIdOf(a.diagramId),
  }),
  invalidate_cache: () => ({ exempt: "clears this server's layout cache; nothing in EA changes" }),
  ea_db_move_diagram_object: a => ({ targets: a.diagramGuid ? one(a.diagramGuid) : diagramIdOf(a.diagramObjectId) }),
  ea_db_move_diagram_objects: onDiagram,
  ea_db_style_diagram_objects: onDiagram,
  ea_db_set_diagram_geometry: onDiagram,
  ea_db_draw_diagram_links: onDiagram,
  ea_db_set_diagram_properties: onDiagram,
  ea_db_create_model_root: () => ({ refuse: "a new model root lies outside every write scope." }),
  ea_db_set_element_properties: a => ({ targets: each(field(a.items, "elementGuid")) }),
  ea_db_set_use_case_scenarios: a => ({ targets: each(field(a.items, "elementGuid")) }),
  ea_db_set_connector_properties: a => ({
    targets: [...each(a.connectorGuids), ...each(field(a.between, "sourceGuid")), ...each(a.amongElements)],
  }),
  ea_rules_upsert: () => ({ exempt: "writes the knowledge base, not the EA model" }),
  ea_rules_delete: () => ({ exempt: "writes the knowledge base, not the EA model" }),
  ea_raw_request: a => String(a.method ?? "").toUpperCase() === "GET"
    ? { exempt: "a GET changes nothing" }
    : { refuse: "ea_raw_request with a method other than GET cannot be checked against the write scope." },
};

/** An identifier's kind and GUID, found anywhere in a string (a bare identifier, a path, a URL). */
export type ScopeRef = { kind: "pk" | "mr" | "el" | "dg" | "con" | "at" | "op"; guid: string } | { kind: "diagramId"; id: number };

const IDENTIFIER = /\b(pk|mr|el|dg|con|at|op)_\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?/i;

export function scopeRef(target: WriteTarget): ScopeRef | null {
  if ("diagramId" in target) return { kind: "diagramId", id: target.diagramId };
  const m = IDENTIFIER.exec(decodeURIComponent(target.identifier));
  return m ? { kind: m[1]!.toLowerCase() as Exclude<ScopeRef["kind"], "diagramId">, guid: `{${m[2]!.toUpperCase()}}` } : null;
}

/** The repository look-ups a check needs; EaDbClient implements them. */
export interface ScopeResolver {
  /** The package each reference lies in, in the same order; null when the repository does not know it. */
  packagesOf(refs: ScopeRef[]): Promise<Array<{ packageId: number; packageName: string } | null>>;
  /** Of the given packages, those in the subtree of one of the roots. */
  packagesWithin(packageIds: number[], roots: string[]): Promise<Set<number>>;
}

/**
 * Why this write may not run under the scope, or null when it may. `resolver` is null when the
 * server has no db toolset, which is the only way to tell which package something lies in.
 */
export async function writeScopeDenial(
  tool: string, args: unknown, scope: WriteScope | undefined, resolver: ScopeResolver | null,
): Promise<string | null> {
  if (!scope) return null;
  const roots = scope.roots;
  if (roots === undefined) return `${scope.error} Every write is refused until the write scope is a list of pk_{GUID}.`;
  const rule = WRITE_TARGETS[tool];
  if (!rule) return `${tool} has no write-scope rule, so it is refused while a write scope is set.`;
  const decision = rule((args ?? {}) as Record<string, unknown>);
  if ("exempt" in decision) return null;
  if ("refuse" in decision) return decision.refuse;
  if (decision.targets.length === 0) return `${tool}: could not tell what this call writes, so it is refused under the write scope.`;
  const refs = decision.targets.map(scopeRef);
  const unreadable = decision.targets.filter((_, i) => refs[i] === null);
  if (unreadable.length) {
    return `${tool}: ${unreadable.map(t => ("identifier" in t ? t.identifier : t.diagramId)).join(", ")} is not an EA identifier, so its package cannot be checked against the write scope.`;
  }
  if (!resolver) return `A write scope is set, but without the db toolset (EA_DB_*) the package of a write cannot be looked up, so ${tool} is refused.`;
  const packages = await resolver.packagesOf(refs as ScopeRef[]);
  const unknown = decision.targets.filter((_, i) => packages[i] === null);
  if (unknown.length) {
    return `${tool}: ${unknown.map(t => ("identifier" in t ? t.identifier : `diagram ${t.diagramId}`)).join(", ")} is not in this repository, so its package cannot be checked against the write scope.`;
  }
  const found = packages as Array<{ packageId: number; packageName: string }>;
  const inside = await resolver.packagesWithin([...new Set(found.map(p => p.packageId))], roots);
  const outside = found.filter(p => !inside.has(p.packageId));
  if (!outside.length) return null;
  const names = [...new Set(outside.map(p => `"${p.packageName}"`))].join(", ");
  return `${tool} would change ${names}, outside the write scope (roots ${roots.join(", ")}). Nothing was written.`;
}
