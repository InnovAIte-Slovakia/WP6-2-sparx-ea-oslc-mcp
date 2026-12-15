import { XMLParser, XMLValidator } from "fast-xml-parser";

import { ServerConfig } from "./config.js";
import { EaResponse } from "./ea-client.js";

export interface EaItemSummary {
  guid: string | null;
  title: string | null;
  description: string | null;
  /** The EA type from dcterms:type — "Requirement", "Actor", "Logical", "Component". */
  type: string | null;
  /** Stereotype when the resource carries one. Present only where OSLC returned it. */
  stereotype?: string | null;
  resourceUrl: string | null;
  webEaUrl: string | null;
  /**
   * The remaining scalar ss:* properties of a FEATURE row (tagged value, allocation, test,
   * maintenance/PM item, discussion, attribute, …) — a tagged value's `value`, an
   * allocation's `role`/`startdate`/`resourcename`. Absent on packages, elements, diagrams.
   */
  fields?: Record<string, string>;
}

export interface ServiceProviderQueryCapabilitySummary {
  id: string;
  kind: "queryCapability";
  title: string;
  description: string;
  queryBase: string | null;
  path: string | null;
  resourceShape: string | null;
}

export interface ServiceProviderCreationFactorySummary {
  id: string;
  kind: "creationFactory";
  title: string;
  description: string;
  creation: string | null;
  path: string | null;
  resourceShape: string | null;
}

export interface ServiceProviderSummary {
  queryCapabilities: ServiceProviderQueryCapabilitySummary[];
  creationFactories: ServiceProviderCreationFactorySummary[];
}

/**
 * fast-xml-parser counts every entity it replaces, &lt; and &gt; included, against a limit of
 * 1,000 per document and throws past it — and EA notes kept as HTML carry thousands. The limit is
 * there against DTD entity expansion, which cannot happen here: a document with a DOCTYPE is
 * refused before parsing (parseResponseDocument), so only XML's predefined entities are left and
 * they only ever shorten the text.
 */
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  trimValues: true,
  parseTagValue: false,
  processEntities: { enabled: true, maxTotalExpansions: Number.MAX_SAFE_INTEGER }
});

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function asText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (value && typeof value === "object" && "#text" in value) {
    return asText((value as Record<string, unknown>)["#text"]);
  }

  return null;
}

function getNestedText(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (value === undefined) {
      continue;
    }

    const arrayValue = asArray(value);
    for (const entry of arrayValue) {
      const text = asText(entry);
      if (text) {
        return text;
      }

      if (entry && typeof entry === "object") {
        const resource = asText((entry as Record<string, unknown>)["rdf:resource"]);
        if (resource) {
          return resource;
        }
      }
    }
  }

  return null;
}

function extractGuid(value: string | null): string | null {
  if (!value) {
    return null;
  }

  const curlyMatch = /\{[0-9A-Fa-f-]{36}\}/.exec(value);
  if (curlyMatch) {
    return curlyMatch[0];
  }

  const plainMatch = /\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b/.exec(
    value
  );
  if (plainMatch) {
    return `{${plainMatch[0].toUpperCase()}}`;
  }

  return null;
}

export function buildWebEaUrl(
  config: ServerConfig,
  item: { guid: string | null; resourceUrl: string | null; title: string | null }
): string | null {
  const guid = item.guid ?? extractGuid(item.resourceUrl);
  const title = item.title ?? "";
  const resourceUrl = item.resourceUrl ?? "";

  if (config.webEaItemUrlTemplate) {
    return config.webEaItemUrlTemplate
      .replaceAll("{guid}", encodeURIComponent(guid ?? ""))
      .replaceAll("{resourceUrl}", encodeURIComponent(resourceUrl))
      .replaceAll("{title}", encodeURIComponent(title));
  }

  if (config.webEaBaseUrl && guid) {
    return `${config.webEaBaseUrl}?guid=${encodeURIComponent(guid)}`;
  }

  return null;
}

/** A prefixed identifier that is not a package, element, diagram or model root. */
function isFeatureId(guid: string | null): boolean {
  const prefix = /^([a-z]{2})_\{/i.exec(guid ?? "")?.[1]?.toLowerCase();
  return !!prefix && !["pk", "el", "dg", "mr"].includes(prefix);
}

/** Scalar ss:* children (a foaf:Person reduced to its name), keyed without the prefix. */
function featureFields(record: Record<string, unknown>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!key.startsWith("ss:") || key === "ss:stereotype") continue;
    let text = asText(value);
    if (!text && value && typeof value === "object" && !Array.isArray(value)) {
      const person = (value as Record<string, unknown>)["foaf:Person"];
      if (person && typeof person === "object") text = asText((person as Record<string, unknown>)["foaf:name"]);
    }
    if (text) out[key.slice(3)] = text;
  }
  return Object.keys(out).length ? out : null;
}

function collectItemNodes(node: unknown, bucket: EaItemSummary[], config: ServerConfig): void {
  if (!node || typeof node !== "object") {
    return;
  }

  if (Array.isArray(node)) {
    for (const entry of node) {
      collectItemNodes(entry, bucket, config);
    }
    return;
  }

  const record = node as Record<string, unknown>;
  const resourceUrl = getNestedText(record, ["rdf:about", "rdf:resource"]);
  const guid =
    getNestedText(record, ["ss:guid", "guid", "ea:guid", "dcterms:identifier"]) ?? extractGuid(resourceUrl);
  const title = getNestedText(record, ["dcterms:title", "dc:title", "title", "rdfs:label", "oslc:label"]);
  const description = getNestedText(record, [
    "dcterms:description",
    "dc:description",
    "description",
    "rdfs:comment"
  ]);
  // dcterms:type FIRST. It carries the real EA type — "Requirement", "Actor", "Logical" —
  // and leaving it out of this list is why every item came back with type null, why profile
  // detection saw nothing but "Element", and why the layout path has to read Object_Type
  // out of SQL instead. ss:resourcetype is the coarse Package/Element/Diagram bucket and is
  // only a fallback.
  const type = getNestedText(record, [
    "dcterms:type", "dc:type",
    "rdf:type", "oslc:instanceShape", "oslc:resourceType",
    "ss:resourcetype"
  ]);
  // EA wraps a stereotype two levels deep:
  //   <ss:stereotype><ss:stereotypename><ss:name>service</ss:name></ss:stereotypename></ss:stereotype>
  // getNestedText only reads text or an rdf:resource off the node it is given, so asking it
  // for "ss:stereotype" returns nothing at all — measured: the value was written correctly
  // and still came back absent. Descend explicitly.
  const stereotype = readStereotype(record["ss:stereotype"]);

  // A collection node (ss:discussions, ss:taggedvalues, …) holds its results under
  // rdfs:member and names the PARENT in its URL, so it came back as the first "item" with
  // the parent's GUID and every field null. Its members are still collected below.
  const isBareCollection = "rdfs:member" in record && !title && !description;

  if ((guid || title || resourceUrl) && !isBareCollection) {
    const fields = isFeatureId(guid) ? featureFields(record) : null;
    bucket.push({
      guid,
      title,
      description,
      type,
      ...(stereotype ? { stereotype } : {}),
      ...(fields ? { fields } : {}),
      resourceUrl,
      webEaUrl: buildWebEaUrl(config, { guid, resourceUrl, title })
    });
  }

  for (const value of Object.values(record)) {
    collectItemNodes(value, bucket, config);
  }
}

/**
 * A composite identifier — "ra_{G}_Role_Name", "ts_{G}_Unit_Name", "ch_{G}_Change_Name" —
 * names a feature OF element G. Its bare GUID is the element's, so it must keep the whole
 * string as its identity or it merges into the element (or the collection) and vanishes.
 */
const COMPOSITE_ID = /^[a-z]{2}_\{[0-9A-Fa-f-]{36}\}_.+/i;

function compositeIdOf(item: { guid: string | null; resourceUrl: string | null }): string | null {
  if (item.guid && COMPOSITE_ID.test(item.guid)) return item.guid;
  const tail = item.resourceUrl?.replace(/\/+$/, "").split("/").pop() ?? "";
  let decoded = tail;
  try { decoded = decodeURIComponent(tail); } catch { /* keep as sent */ }
  return COMPOSITE_ID.test(decoded) ? decoded : null;
}

/** Bare GUID out of any of the forms EA hands back: "pk_{G}", "{G}", a resource URL. */
function identityOf(item: EaItemSummary): string | null {
  const composite = compositeIdOf(item);
  if (composite) return composite.toUpperCase();
  const raw = item.guid ?? extractGuid(item.resourceUrl) ?? null;
  if (!raw) return null;
  const braced = /\{[^}]+\}/.exec(raw)?.[0] ?? raw;
  return braced.replace(/^[a-z]{2}_/i, "").toUpperCase();
}

/**
 * One row per resource, keeping the richest.
 *
 * A single OSLC resource comes back several times in one document: once as itself, then
 * again for every sub-resource it references — `features/`, `nestedresources/`,
 * `linkedresources/`. Those extra nodes carry nothing but an rdf:resource URL, yet the old
 * key (resourceUrl ?? guid ?? title) treated each distinct URL as a distinct item. Measured
 * on this model: 411 diagrams came back as 823 rows and 4 packages as 10, so roughly half of
 * a 247 kB response was the same things repeated with every field null.
 *
 * Keying on the GUID collapses them, and preferring the entry that actually has a title
 * means the surviving row is the real one rather than whichever reference came first.
 */
/**
 * Pull the name out of EA's nested stereotype node, whatever depth it arrives at.
 *
 * Seen as a bare string, as {ss:stereotypename: {ss:name}}, and as an array of either when
 * an element carries several. Only the first is returned — the summary line has room for
 * one, and a caller needing them all should read the resource itself.
 */
function readStereotype(value: unknown): string | null {
  for (const entry of asArray(value)) {
    const direct = asText(entry);
    if (direct) return direct;
    if (!entry || typeof entry !== "object") continue;
    const named = (entry as Record<string, unknown>)["ss:stereotypename"];
    for (const inner of asArray(named)) {
      const text = asText(inner);
      if (text) return text;
      if (inner && typeof inner === "object") {
        const name = asText((inner as Record<string, unknown>)["ss:name"]);
        if (name) return name;
      }
    }
  }
  return null;
}

function dedupeItems(items: EaItemSummary[]): EaItemSummary[] {
  const byIdentity = new Map<string, EaItemSummary>();
  const anonymous: EaItemSummary[] = [];

  const richness = (item: EaItemSummary): number =>
    (item.title ? 4 : 0) + (item.type ? 2 : 0) + (item.description ? 1 : 0);

  for (const item of items) {
    const id = identityOf(item);
    if (!id) {
      // No GUID at all — the query-capability echo row and similar. Keep it only if it says
      // something; a row of nothing but an endpoint URL is not a result.
      if (item.title || item.description) anonymous.push(item);
      continue;
    }
    const existing = byIdentity.get(id);
    if (!existing) {
      byIdentity.set(id, item);
      continue;
    }
    // Same resource seen twice: keep the fuller row, but do not lose a field the other had.
    const winner = richness(item) > richness(existing) ? item : existing;
    const loser = winner === item ? existing : item;
    byIdentity.set(id, {
      ...winner,
      title: winner.title ?? loser.title,
      type: winner.type ?? loser.type,
      description: winner.description ?? loser.description,
      stereotype: winner.stereotype ?? loser.stereotype ?? null,
      guid: winner.guid ?? loser.guid,
      resourceUrl: winner.resourceUrl ?? loser.resourceUrl,
      webEaUrl: winner.webEaUrl ?? loser.webEaUrl,
      ...((winner.fields ?? loser.fields) ? { fields: winner.fields ?? loser.fields } : {})
    });
  }

  return [...byIdentity.values(), ...anonymous];
}

/**
 * A PCS response body as a parsed document; a body that is not markup comes back as it is.
 * Markup that cannot be read is an error, never an empty result: the raw string used to come
 * back instead, every reader then found no items in it, and a large model read as empty.
 */
export function parseResponseDocument(data: unknown): unknown {
  if (typeof data !== "string") {
    return data;
  }

  const trimmed = data.trim();
  if (!trimmed.startsWith("<")) {
    return data;
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(trimmed)) {
    throw new Error("the response has a DOCTYPE or ENTITY declaration, which an OSLC response never has");
  }
  // The parser itself is lenient: a cut-off or broken document parses into a partial tree.
  const valid = XMLValidator.validate(trimmed);
  if (valid !== true) {
    throw new Error(`the response is not readable XML: ${valid.err.msg} (line ${valid.err.line})`);
  }
  try {
    return xmlParser.parse(trimmed);
  } catch (error) {
    throw new Error(`the response is not readable XML: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** parseResponseDocument for a response, its HTTP status in the message when it fails. */
function parseResponse(response: EaResponse): unknown {
  try {
    return parseResponseDocument(response.data);
  } catch (error) {
    throw new Error(`PCS response (HTTP ${response.status}) could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function summarizeItemsFromResponse(response: EaResponse, config: ServerConfig): EaItemSummary[] {
  const parsed = parseResponse(response);
  const items: EaItemSummary[] = [];
  collectItemNodes(parsed, items, config);
  return dedupeItems(items);
}

function toPath(urlValue: string | null, baseUrl: string): string | null {
  if (!urlValue) {
    return null;
  }

  try {
    return new URL(urlValue, baseUrl).pathname;
  } catch {
    return null;
  }
}

function fallbackCapabilityTitle(kind: "queryCapability" | "creationFactory", path: string | null): string {
  if (!path) {
    return kind === "queryCapability" ? "Query Capability" : "Creation Factory";
  }

  const normalized = path.toLowerCase();
  if (normalized.endsWith("/oslc/am/qc/") || normalized.endsWith("/oslc/am/qc")) {
    return "EA Query Capability";
  }
  if (normalized.endsWith("/oslc/am/cf/resource/") || normalized.endsWith("/oslc/am/cf/resource")) {
    return "EA Creation Factory (Resource)";
  }
  if (
    normalized.endsWith("/oslc/am/cf/resourcelink/") ||
    normalized.endsWith("/oslc/am/cf/resourcelink")
  ) {
    return "EA Creation Factory (Connector)";
  }

  const segments = path.split("/").filter(Boolean);
  const tail = segments.slice(-2).join("/") || path;
  return `${kind === "queryCapability" ? "Query" : "Creation"}: ${tail}`;
}

function normalizeTitle(
  explicitTitle: string | null,
  kind: "queryCapability" | "creationFactory",
  path: string | null
): string {
  const trimmed = explicitTitle?.trim();
  if (trimmed) {
    return trimmed;
  }
  return fallbackCapabilityTitle(kind, path);
}

export function summarizeServiceProvider(response: EaResponse): ServiceProviderSummary {
  const parsed = parseResponse(response);
  const queryCapabilities: ServiceProviderSummary["queryCapabilities"] = [];
  const creationFactories: ServiceProviderSummary["creationFactories"] = [];

  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") {
      return;
    }

    if (Array.isArray(node)) {
      for (const entry of node) {
        visit(entry);
      }
      return;
    }

    const record = node as Record<string, unknown>;

    if ("oslc:queryBase" in record) {
      const queryBase = getNestedText(record, ["oslc:queryBase"]);
      const path = toPath(queryBase, response.url);
      queryCapabilities.push({
        id: `query:${queryCapabilities.length + 1}`,
        kind: "queryCapability",
        title: normalizeTitle(
          getNestedText(record, ["dcterms:title", "dc:title", "title", "oslc:label"]),
          "queryCapability",
          path
        ),
        description: "OSLC query capability",
        queryBase,
        path,
        resourceShape: getNestedText(record, ["oslc:resourceShape"])
      });
    }

    if ("oslc:creation" in record) {
      const creation = getNestedText(record, ["oslc:creation"]);
      const path = toPath(creation, response.url);
      creationFactories.push({
        id: `creation:${creationFactories.length + 1}`,
        kind: "creationFactory",
        title: normalizeTitle(
          getNestedText(record, ["dcterms:title", "dc:title", "title", "oslc:label"]),
          "creationFactory",
          path
        ),
        description: "OSLC creation factory",
        creation,
        path,
        resourceShape: getNestedText(record, ["oslc:resourceShape"])
      });
    }

    for (const value of Object.values(record)) {
      visit(value);
    }
  };

  visit(parsed);

  return {
    queryCapabilities,
    creationFactories
  };
}

export function xmlEscape(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}



