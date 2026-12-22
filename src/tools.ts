import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash } from "node:crypto";
import { z } from "zod";

import { ServerConfig, ToolsetId } from "./config.js";
import { EaPcsClient, type EaResponse } from "./ea-client.js";
// Capability matrix describes operations this MCP server exposes.
// OSLC is always available; DB branch is gated on EA_DB_SERVER.
interface CapabilityMatrix {
  oslc: {
    createElement: boolean;
    updateElement: boolean;
    createConnector: boolean;
    updateConnector: boolean;
    readDiagram: boolean;
    addElementToDiagram: boolean;
    moveDiagramObject: boolean;
  };
  db?: {
    enabled: boolean;
    notice: string;
    moveDiagramObject: boolean;
    createModelRoot: boolean;
    renderDiagram: boolean;
  };
}
import {
  buildWebEaUrl,
  parseResponseDocument,
  summarizeItemsFromResponse,
  summarizeServiceProvider,
  xmlEscape
} from "./ea-oslc.js";
import { getGraphStore, getLayoutRules, getMethodologyOverview, getRulesProvider, getStepGuidance, loadEnginePolicy, loadLayerCatalogue } from "./rules/index.js";
import type { StepGuidance } from "./rules/index.js";
import { ArtifactProfile, artifactProfiles, profileLayoutHints, resolveArtifactProfile } from "./layout/artifact-profile.js";
import { enginePolicy, setEnginePolicy } from "./layout/engine-policy.js";
import { applyExplicitMembership, deriveContainment, isContainerType, ownershipEdges, synthesiseContainment } from "./layout/containment.js";
import { elkDirectionOf, layoutHierarchical } from "./layout/elk-layout.js";
import { buildGeometry, buildPath, buildStyle, edgeTowards, spreadEnds } from "./layout/connector-routing.js";
import { scoreLayout } from "./layout/scorecard.js";
import { layoutRows } from "./layout/rows-layout.js";
import { AlgorithmSelector } from "./layout/algorithm-selector.js";
import { DagreLayoutEngine } from "./layout/dagre-layout.js";
import { D3ForceLayoutEngine } from "./layout/d3-force-layout.js";
import { PlanarLayoutEngine } from "./layout/planar-layout.js";
import { SequenceLayoutEngine } from "./layout/sequence-layout.js";
import LayoutCache from "./cache/layout-cache.js";
import { DiagramEdge, DiagramElement } from "./types/diagram.js";
import { createEaDbClient, DiagramObject, EaDbClient } from "./db-client.js";
import { parseShape } from "./oslc-api.js";
import { resolveCreateType, type CreateType } from "./platform-catalog.js";
import { DEFAULT_TEXT_SIZING, grownToLabel, isFixedGlyph } from "./layout/text-sizing.js";
import { platformCatalog } from "./platform-source.js";
import { hasWriteChecks, writeProblems } from "./write-checks.js";
import { beforeWriteNotice } from "./server-texts.js";
import { renderDiagramPreview } from "./render/diagram-preview.js";
import { GeometryInput, toColorRef, toEaGuid } from "./db-writes.js";
import { currentRequestContext, NO_SESSION_MESSAGE } from "./request-context.js";
import { attachSignedIn, sessionStore, signIn } from "./session-login.js";
import { writeScopeDenial } from "./write-scope.js";

interface ToolRuntimeState {
  preferredParentResourceIdentifier?: string;
}

interface ToolRegistrationContext {
  client: EaPcsClient;
  config: ServerConfig;
  runtimeState: ToolRuntimeState;
}

interface ToolDefinition {
  name: string;
  description: string;
  toolset: ToolsetId;
  isWrite: boolean;
  register: (server: McpServer, context: ToolRegistrationContext) => void;
}

/** The at_/op_/pr_/tv_ identifier a create response names, or null (PCS returns it only in RDF). */
function createdFeatureId(data: unknown, prefix: string): string | null {
  const m = new RegExp(`${prefix}_\\{[0-9A-Fa-f-]+\\}`).exec(String(data ?? ""));
  return m ? m[0] : null;
}

/** Replace the {{useridentifier}} placeholder in a raw RDF body with the current OSLC token. */
function withToken(body: string, token: string | undefined): string {
  return token ? body.split("{{useridentifier}}").join(token) : body;
}

function textResult(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2)
      }
    ]
  };
}

/**
 * What ea_rules_guidance answers for one step. A rule already in the answer (`given`) comes by
 * code only: the platform's and a methodology's principles govern every step, and repeated in
 * full under each step alongside they made one answer 70,000 characters.
 */
function stepAnswer(result: StepGuidance, includeData: boolean, given: Set<string>) {
  return {
    step: result.step,
    // via tells the agent WHY each rule is in the answer: "step" governs this step directly,
    // "requires" is a prerequisite pulled in behind one that does, "principle" binds across the
    // whole methodology.
    rules: result.rules.map(r => {
      const repeated = given.has(r.rule_code);
      given.add(r.rule_code);
      return repeated
        ? { rule_code: r.rule_code, rule_name: r.rule_name, via: r.via, given: "above" }
        : {
            rule_code: r.rule_code,
            rule_name: r.rule_name,
            rule_category: r.rule_category,
            via: r.via,
            ...(r.priority ? { priority: r.priority } : {}),
            ...(r.rule_description ? { rule_description: r.rule_description } : {}),
            ...(includeData ? { rule_data: r.rule_data } : {})
          };
    }),
    // What to pass to the create tools: the EA type, and for a profile's element, relationship
    // or view the stereotype that makes the server create the profile type.
    elements: result.elements,
    // creatable:false carries useInstead: the connector to create where PCS refuses this one.
    connectors: result.connectors,
    ...(result.diagram ? { diagram: result.diagram } : {}),
    // The geometry auto_layout_diagram will apply to this step's diagram, and the rule_code
    // carrying the numbers if they need tuning.
    ...(result.layoutProfile ? { layoutProfile: result.layoutProfile } : {}),
    ...(result.nextStep ? { nextStep: result.nextStep } : {}),
    ...(result.note ? { note: result.note } : {})
  };
}

/** As textResult, without indentation — for large answers a model reads rather than a person. */
function compactTextResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** A schema enum of the catalogue's values — or any string, if the catalogue is empty and PCS must decide. */
/** A plain type PCS declares, or a profile's "Profile::Name" — resolveCreateType tells them apart. */
function catalogEnum(values: readonly string[]) {
  return values.length
    ? z.union([z.enum(values as [string, ...string[]]), z.string().regex(/^[^:\s]+::\S+$/)])
    : z.string().min(1);
}

/** What a create reports about a profile type it used, so the caller sees the base PCS put it on. */
function createdAs(type: CreateType) {
  return type.profileType ? { createdAs: { profileType: type.profileType.pcsType, base: type.profileType.base } } : {};
}

/**
 * The database a db tool works on: the one the caller names, else EA_DB_DATABASE, else the active
 * PCS model — EA repositories and their PCS models carry the same name. One rule for every db
 * tool: the older ones used to stop at EA_DB_DATABASE and answered "Database not specified" on a
 * deployment that follows the model, while the newer ones worked.
 */
export function dbClientFor(
  config: ServerConfig, pcs: Pick<EaPcsClient, "getModelName">, database?: string, password?: string
): EaDbClient | null {
  if (!config.db) return null;
  return createEaDbClient(config.db, database || config.db.database || pcs.getModelName() || undefined, password);
}

/** A picture for the model, with the facts about it as text alongside. */
function imageResult(summary: unknown, png: Uint8Array) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(summary, null, 2) },
      { type: "image" as const, data: Buffer.from(png).toString("base64"), mimeType: "image/png" }
    ]
  };
}

/** A PCS login response with the token and session cookie taken out. */
export function withoutSessionSecrets(response: EaResponse): EaResponse {
  const headers = Object.fromEntries(Object.entries(response.headers)
    .map(([name, value]) => [name, /^set-cookie$|useridentifier/i.test(name) ? "***" : value]));
  const data = typeof response.data === "string"
    ? response.data.replace(/(<(?:\w+:)?useridentifier>)[^<]*(<\/(?:\w+:)?useridentifier>)/gi, "$1***$2")
    : response.data;
  return { ...response, headers, data };
}

/**
 * The ea_login result. The token stays in the server, except for a caller that signed in with its
 * OWN credentials inside an isolated HTTP request (X-EA-Isolated / X-EA-Model / X-EA-Token):
 * that request's token is discarded when the request ends, so the caller must hold
 * it and send it back as X-EA-Token, and it already holds the password, which is worth more than
 * the token. The service account's token (configured credentials) and every login over STDIO or a
 * shared session are never returned.
 */
export function loginResultFor(
  loginResult: { token: string | null; sessionCookie: string | null; strategy: string | null;
    attempts: unknown[]; response: EaResponse | null },
  ownCredentials: boolean,
  isolated: boolean
) {
  const returnsToken = ownCredentials && isolated && !!loginResult.token;
  return {
    tokenReceived: Boolean(loginResult.token),
    sessionCookieReceived: Boolean(loginResult.sessionCookie),
    strategy: loginResult.strategy,
    attempts: loginResult.attempts,
    ...(returnsToken ? { token: loginResult.token } : {}),
    // Otherwise whoever reads the result (the model, a chat log, the LLM gateway) could act as
    // that user. A caller given its own token gets the raw response too: a client reads the
    // token from it.
    response: loginResult.response && (returnsToken ? loginResult.response : withoutSessionSecrets(loginResult.response))
  };
}

/** SQL Server's words for a login or a permission it refused. */
const SQL_DENIED = /Login failed for user|permission was denied|The (SELECT|INSERT|UPDATE|DELETE|EXECUTE) permission/i;

function errorResult(toolName: string, error: unknown) {
  let message = error instanceof Error ? error.message : String(error);
  if (SQL_DENIED.test(message) && currentRequestContext()?.user) {
    message += " — your SQL Server login has no permission for this. Ask EA support to grant it.";
  }
  return {
    content: [{ type: "text" as const, text: `${toolName} failed: ${message}` }],
    isError: true
  };
}

/**
 * What Sparx Systems asks a third-party tool that writes the repository database to tell its user
 * (Server Legal Conditions, 3rd Party guidelines). Shown wherever the db toolset is announced: in
 * ea_get_capabilities, in ea_db_status and once at start-up when the toolset is on.
 */
export const SPARX_DB_NOTICE =
  "The db toolset reads and writes the Enterprise Architect repository database directly. Direct " +
  "database writes are not approved by Sparx Systems and may affect your Sparx support agreement; " +
  "the schema is not a published interface. The operator enables this toolset at their own risk.";

/** The start-up warning for a server whose db toolset is enabled, or null when it is not. */
export function dbToolsetNotice(toolsets: ReadonlySet<string>): string | null {
  return toolsets.has("db") ? SPARX_DB_NOTICE : null;
}

async function getCapabilityMatrix(config: ServerConfig): Promise<CapabilityMatrix> {
  const dbAvailable = !!(config.db?.server);

  return {
    oslc: {
      createElement: true,
      updateElement: true,
      createConnector: true,
      updateConnector: true,
      readDiagram: true,
      addElementToDiagram: true,
      moveDiagramObject: dbAvailable
    },
    db: {
      enabled: dbAvailable,
      notice: SPARX_DB_NOTICE,
      moveDiagramObject: dbAvailable,
      createModelRoot: dbAvailable,
      renderDiagram: dbAvailable
    }
  };
}

const SUPPORTED_QUERY_SELECT_FIELDS = new Set<string>([
  "dcterms:title",
  "dcterms:type",
  "dcterms:identifier",
  "dcterms:subject",
  "dcterms:creator",
  "dcterms:created",
  "dcterms:modified",
  "dcterms:description",
  "rdf:type",
  "ss:status",
  "ss:complexity",
  "ss:stereotype",
  "ss:phase",
  "ss:version",
  "ss:language",
  "ss:parentresourceidentifier",
  "ss:resourcetype",
  "ss:linkedresources"
]);

function sanitizeSelectClause(select: string | undefined): string | undefined {
  const trimmed = select?.trim();
  if (!trimmed) {
    return undefined;
  }

  const fields = trimmed
    .split(",")
    .map(value => value.trim())
    .filter(Boolean)
    .filter(value => SUPPORTED_QUERY_SELECT_FIELDS.has(value));

  if (fields.length === 0) {
    return undefined;
  }

  return fields.join(",");
}

/**
 * Default page size for the listing tools.
 *
 * PCS returns the whole collection whatever you ask, and this model answers a diagram
 * listing with 247 kB. An agent that spends its context window on one call has nothing left
 * to model with, so the page is applied on our side: the request still fetches everything,
 * but the caller is handed a slice plus the total and a cursor. Raising `limit` is always
 * possible; 0 means "no paging, give me all of it".
 */
const DEFAULT_LIST_LIMIT = 50;

async function runTypedSearch(params: {
  client: EaPcsClient;
  config: ServerConfig;
  defaultWhere: string;
  where: string | undefined;
  select: string | undefined;
  queryCapabilityPath: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}) {
  const query: Record<string, string> = {};
  const whereClauses = [params.defaultWhere];
  const customWhere = params.where?.trim();
  if (customWhere) {
    whereClauses.push(customWhere);
  }
  query["oslc.where"] = whereClauses.join(" and ");

  const select = sanitizeSelectClause(params.select);
  if (select) {
    query["oslc.select"] = select;
  }

  const response = await params.client.request({
    method: "GET",
    path: params.queryCapabilityPath ?? params.client.getDefaultQueryCapabilityPath(),
    query
  });

  const all = summarizeItemsFromResponse(response, params.config);
  const limit = params.limit ?? DEFAULT_LIST_LIMIT;
  const offset = Math.max(0, params.offset ?? 0);

  if (limit <= 0) {
    return { url: response.url, status: response.status, total: all.length, items: all };
  }

  const page = all.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    url: response.url,
    status: response.status,
    total: all.length,
    offset,
    returned: page.length,
    ...(nextOffset < all.length
      ? {
          nextOffset,
          note: `Showing ${offset + 1}-${nextOffset} of ${all.length}. Pass offset=${nextOffset} for the next page, or limit=0 for everything at once.`
        }
      : {}),
    items: page
  };
}

/**
 * Properties an EA resource accepts AT CREATE TIME.
 *
 * Taken from the OSLC resource shape the server itself publishes (rs/cfresource/), not from
 * guesswork. The create shape and the read/update shape differ in one way that matters:
 * `stereotype` is settable here and readOnly there — a stereotype missed at create can
 * never be added later through OSLC.
 */
export interface ResourceCreateProps {
  /** Free text shown in EA alongside the name. */
  alias?: string | undefined;
  /** Approved | Implemented | Mandatory | Proposed | Validated */
  status?: string | undefined;
  /** High | Medium | Low — meaningful on Requirement-type elements. */
  priority?: string | undefined;
  /** High | Medium | Low */
  difficulty?: string | undefined;
  /** Easy | Medium | Difficult */
  complexity?: string | undefined;
  phase?: string | undefined;
  version?: string | undefined;
  /** Programming language or database type. */
  language?: string | undefined;
  /** Keywords used to index the resource. */
  subject?: string | undefined;
  /**
   * Stereotype name, optionally profile-qualified ("EAREQ::FunctionalRequirement").
   * SET IT HERE OR NEVER — the update shape marks stereotype read-only.
   */
  stereotype?: string | undefined;
}

/** Emits the optional property elements, skipping anything not supplied. */
function resourcePropsXml(props: ResourceCreateProps | undefined): string {
  if (!props) return "";
  const simple: Array<[keyof ResourceCreateProps, string]> = [
    ["alias", "ss:alias"], ["status", "ss:status"], ["priority", "ss:priority"],
    ["difficulty", "ss:difficulty"], ["complexity", "ss:complexity"],
    ["phase", "ss:phase"], ["version", "ss:version"], ["language", "ss:language"],
    ["subject", "dcterms:subject"],
  ];
  let xml = "";
  for (const [key, tag] of simple) {
    const value = props[key];
    if (value) xml += "\n    <" + tag + ">" + xmlEscape(value) + "</" + tag + ">";
  }
  // The accepted nesting, verified live: a bare <ss:fqname> child is rejected with
  // "Invalid 'ss:stereotype' element structure". EA resolves a profile-qualified name to
  // its profile on load.
  if (props.stereotype) {
    xml += "\n    <ss:stereotype><ss:stereotypename><ss:name>" +
           xmlEscape(props.stereotype) + "</ss:name></ss:stereotypename></ss:stereotype>";
  }
  return xml;
}

function buildBasicResourceBody(params: {
  name: string;
  description: string | undefined;
  userIdentifier: string | undefined;
  parentResourceIdentifier: string;
  dctermsType: string;
  resourceType: "Package" | "Element" | "Diagram";
  resourceTypeUri: string | undefined;
  props?: ResourceCreateProps;
}) {
  if (!params.userIdentifier) {
    throw new Error(
      "Missing useridentifier token for creation request. Run ea_login first or pass userIdentifier explicitly."
    );
  }

  const rdfType = params.resourceTypeUri
    ? "\n    <rdf:type rdf:resource=\"" + xmlEscape(params.resourceTypeUri) + "\"/>"
    : "";
  const descriptionXml = params.description
    ? "\n    <dcterms:description>" + xmlEscape(params.description) + "</dcterms:description>"
    : "";

  // One backtick template: the XML declaration and the RDF header are long enough that
  // splitting them across concatenated string literals is how the escapes got mangled.
  return `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:oslc_am="http://open-services.net/ns/am#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <oslc_am:Resource>`
    + rdfType
    + "\n    <dcterms:title>" + xmlEscape(params.name) + "</dcterms:title>"
    + "\n    <dcterms:type>" + xmlEscape(params.dctermsType) + "</dcterms:type>"
    + "\n    <ss:resourcetype>" + xmlEscape(params.resourceType) + "</ss:resourcetype>"
    + "\n    <ss:parentresourceidentifier>" + xmlEscape(params.parentResourceIdentifier) + "</ss:parentresourceidentifier>"
    + "\n    <ss:useridentifier>" + xmlEscape(params.userIdentifier) + "</ss:useridentifier>"
    + descriptionXml
    + resourcePropsXml(params.props)
    + "\n  </oslc_am:Resource>\n</rdf:RDF>";
}

/**
 * A cf/resourcelink/ body. `linkType` is the UML connector type the link is written under
 * (ss:Association …); `dctermsType` is what PCS creates — the same plain type, or a profile type
 * such as "ArchiMate3::ArchiMate_Serving(UML::Association)". Which types PCS accepts is the
 * platform catalogue's to say, and the create tool's schema enforces it.
 */
function buildConnectorBody(params: {
  sourceResourceIdentifier: string;
  targetResourceUrl: string;
  linkType: string;
  dctermsType: string;
  stereotype: string | undefined;
  name: string | undefined;
  description: string | undefined;
  direction: string | undefined;
  userIdentifier: string | undefined;
}) {
  if (!params.userIdentifier) {
    throw new Error(
      "Missing useridentifier token for connector request. Run ea_login first or pass userIdentifier explicitly."
    );
  }

  const connectorTag = params.linkType.replace(/[^A-Za-z0-9_]/g, "");
  if (!connectorTag) {
    throw new Error("connectorType must contain at least one alphanumeric character.");
  }

  const titleXml = params.name
    ? `\n    <dcterms:title>${xmlEscape(params.name)}</dcterms:title>`
    : "";
  const typeXml = `\n    <dcterms:type>${xmlEscape(params.dctermsType)}</dcterms:type>`;
  // The same structure an element's stereotype needs; a bare <ss:stereotype> is refused.
  const stereotypeXml = params.stereotype
    ? `\n    <ss:stereotype><ss:stereotypename><ss:name>${xmlEscape(params.stereotype)}</ss:name></ss:stereotypename></ss:stereotype>`
    : "";
  const descriptionXml = params.description
    ? `\n    <dcterms:description>${xmlEscape(params.description)}</dcterms:description>`
    : "";
  const directionXml = params.direction
    ? `\n    <ss:direction>${xmlEscape(params.direction)}</ss:direction>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF xmlns:oslc_am="http://open-services.net/ns/am#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">\n  <oslc_am:Resource>\n    <dcterms:identifier>${xmlEscape(params.sourceResourceIdentifier)}</dcterms:identifier>\n    <ss:${connectorTag} rdf:ID="ID1" rdf:resource="${xmlEscape(params.targetResourceUrl)}"/>\n  </oslc_am:Resource>\n  <rdf:Description rdf:about="#ID1">\n    <ss:useridentifier>${xmlEscape(params.userIdentifier)}</ss:useridentifier>${titleXml}${typeXml}${stereotypeXml}${descriptionXml}${directionXml}\n  </rdf:Description>\n</rdf:RDF>`;
}

function toAbsoluteResourceUrlByIdentifier(client: EaPcsClient, config: ServerConfig, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("Resource identifier cannot be empty.");
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  return `${config.baseUrl}${client.getDefaultResourcePathByIdentifier(trimmed)}`;
}
function buildDiagramPlacementBody(params: {
  diagramResourceIdentifier: string;
  elementResourceIdentifiers: string[];
  userIdentifier: string | undefined;
  startLeft: number;
  startTop: number;
  boxWidth: number;
  boxHeight: number;
  gapX: number;
}) {
  if (!params.userIdentifier) {
    throw new Error(
      "Missing useridentifier token for diagram placement request. Run ea_login first or pass userIdentifier explicitly."
    );
  }

  const linkedResourcesXml = params.elementResourceIdentifiers
    .map((identifier, index) => {
      const left = params.startLeft + index * (params.boxWidth + params.gapX);
      const right = left + params.boxWidth;
      const top = params.startTop;
      const bottom = top + params.boxHeight;

      return `\n    <ss:linkedresources>\n      <rdf:Description>\n        <dcterms:identifier>${xmlEscape(identifier)}</dcterms:identifier>\n        <ss:left>${left}</ss:left>\n        <ss:right>${right}</ss:right>\n        <ss:top>${top}</ss:top>\n        <ss:bottom>${bottom}</ss:bottom>\n      </rdf:Description>\n    </ss:linkedresources>`;
    })
    .join("");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF xmlns:oslc_am="http://open-services.net/ns/am#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">\n  <oslc_am:Resource>\n    <dcterms:identifier>${xmlEscape(params.diagramResourceIdentifier)}</dcterms:identifier>\n    <ss:useridentifier>${xmlEscape(params.userIdentifier)}</ss:useridentifier>${linkedResourcesXml}\n  </oslc_am:Resource>\n</rdf:RDF>`;
}
function parseIdentifierFromResourceUrl(resourceUrl: string | null): string | null {
  if (!resourceUrl) {
    return null;
  }

  const decodedUrl = decodeURIComponent(resourceUrl);
  const match = /([a-z]{2}_(?:\{[0-9A-Fa-f-]{36}\}|[A-Za-z0-9_.-]+))/i.exec(decodedUrl);
  return match?.[1] ?? null;
}
function parseLastIdentifierFromResourceUrl(resourceUrl: string | null): string | null {
  if (!resourceUrl) {
    return null;
  }

  const decodedUrl = decodeURIComponent(resourceUrl);
  const matches = Array.from(decodedUrl.matchAll(/([a-z]{2}_(?:\{[0-9A-Fa-f-]{36}\}|[A-Za-z0-9_.-]+))/gi));
  if (matches.length === 0) {
    return null;
  }

  const last = matches[matches.length - 1];
  return last?.[1] ?? null;
}

function parseDiagramObjectIdentifierFromResourceUrl(resourceUrl: string | null): string | null {
  if (!resourceUrl) {
    return null;
  }

  const decodedUrl = decodeURIComponent(resourceUrl);
  const match = /\/oslc\/am\/do\/[^/]+\/([^/?#]+)\/?/i.exec(decodedUrl);
  if (match?.[1]) {
    return match[1];
  }

  return null;
}

// Reads an OSLC diagram as the object list the layout works on.
async function fetchDiagramObjectsFromPCS(
  client: EaPcsClient,
  config: ServerConfig,
  diagramResourcePath: string
): Promise<Array<{ ElementID: string; ElementName: string; ElementType: string }>> {
  // The diagram itself
  const response = await client.request({
    method: "GET",
    path: diagramResourcePath
  });

  if (response.status !== 200) {
    throw new Error(`Failed to fetch diagram: ${response.status}`);
  }

  // Its linked elements, from the OSLC RDF/XML
  const linkedElements = extractLinkedElementsFromDiagram(response.data);
  
  // Then each element
  const objects: Array<{ ElementID: string; ElementName: string; ElementType: string }> = [];
  
  for (const elementId of linkedElements) {
    const elementPath = client.getDefaultResourcePathByIdentifier(elementId);
    const elementResponse = await client.request({
      method: "GET",
      path: elementPath
    });
    
    if (elementResponse.status === 200) {
      const parsed = parseElementFromRDF(elementResponse.data);
      objects.push({
        ElementID: elementId,
        ElementName: parsed.title || elementId,
        ElementType: parsed.type || "Unknown"
      });
    }
  }

  return objects;
}

// The ss:linkedresources of a diagram, from its RDF/XML.
function extractLinkedElementsFromDiagram(data: unknown): string[] {
  if (typeof data !== "string") return [];
  
  // ss:linkedresources
  const regex = /ss:linkedresources>\s*([^<]+)\s*<\/ss:linkedresources/gi;
  const matches = Array.from(data.matchAll(regex));
  return matches.map(m => m[1] ? m[1].trim() : "").filter(Boolean);
}

// An element's title and type, from its RDF/XML.
function parseElementFromRDF(data: unknown): { title?: string; type?: string } {
  if (typeof data !== "string") return {};
  
  const titleMatch = /<dcterms:title>\s*([^<]+)\s*<\/dcterms:title/i.exec(data);
  const typeMatch = /<dcterms:type>\s*([^<]+)\s*<\/dcterms:type/i.exec(data);
  
  return {
    title: titleMatch?.[1]?.trim() || "",
    type: typeMatch?.[1]?.trim() || ""
  };
}

/**
 * The resource a create echoes back, or null. The write has already happened, so a body that
 * cannot be read must not turn it into a failure and invite a retry that writes twice; the raw
 * body is returned beside it anyway.
 */
function echoedItem(response: EaResponse, config: ServerConfig) {
  try {
    return summarizeItemsFromResponse(response, config)[0] ?? null;
  } catch {
    return null;
  }
}

function extractCreatedIdentifierFromResponse(
  response: { headers: Record<string, string>; data: unknown },
  config: ServerConfig,
  preferredPrefix?: string
): string | null {
  const responseLike = {
    url: "",
    status: 0,
    statusText: "",
    headers: response.headers,
    contentType: "",
    data: response.data
  };

  // The write has already happened: a body that cannot be read must not turn it into a failure
  // (and invite a retry that writes twice). The Location header below still names it.
  let echoed: ReturnType<typeof summarizeItemsFromResponse> = [];
  try { echoed = summarizeItemsFromResponse(responseLike, config); } catch { /* fall back to Location */ }
  const candidates: string[] = [];
  for (const item of echoed) {
    if (item.guid) {
      candidates.push(item.guid);
    }
    const fromUrl = parseIdentifierFromResourceUrl(item.resourceUrl);
    if (fromUrl) {
      candidates.push(fromUrl);
    }
  }

  const location = response.headers.location ?? response.headers.Location ?? null;
  const fromLocation = parseIdentifierFromResourceUrl(location);
  if (fromLocation) {
    candidates.push(fromLocation);
  }

  const normalizedPrefix = preferredPrefix?.toLowerCase();
  if (normalizedPrefix) {
    const preferred = candidates.find(value => value.toLowerCase().startsWith(normalizedPrefix));
    if (preferred) {
      return preferred;
    }
  }

  return candidates.find(Boolean) ?? null;
}

function requireExplicitParentResourceIdentifier(params: {
  explicitParentResourceIdentifier: string | undefined;
  toolName: string;
}): string {
  const explicit = params.explicitParentResourceIdentifier?.trim();
  if (explicit) {
    return explicit;
  }

  throw new Error(
    `${params.toolName} requires parentResourceIdentifier. If you do not know the target model/project parent yet, provide it first and run again.`
  );
}

function normalizeComparableText(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function isModelRootIdentifier(value: string | null): boolean {
  if (!value) {
    return false;
  }
  return value.toLowerCase().startsWith("mr_");
}

function inferIdentifierFromItem(item: { guid: string | null; resourceUrl: string | null }): string | null {
  if (item.guid && /^[a-z]{2}_/i.test(item.guid)) {
    return item.guid;
  }
  return parseIdentifierFromResourceUrl(item.resourceUrl);
}

function filterModelRootsByTitle(
  items: ReturnType<typeof summarizeItemsFromResponse>,
  title: string,
  matchMode: "exact" | "contains"
) {
  const expected = normalizeComparableText(title);
  const filtered = items.filter(item => {
    const identifier = inferIdentifierFromItem(item);
    if (!isModelRootIdentifier(identifier)) {
      return false;
    }

    const currentTitle = normalizeComparableText(item.title);
    if (!currentTitle) {
      return false;
    }

    return matchMode === "exact" ? currentTitle === expected : currentTitle.includes(expected);
  });

  return filtered.map(item => {
    const identifier = inferIdentifierFromItem(item);
    return {
      ...item,
      identifier,
      isModelRoot: isModelRootIdentifier(identifier)
    };
  });
}


const selector = new AlgorithmSelector();
const cache = new LayoutCache({
  cacheDir: process.env.CACHE_DIR || './.layout-cache',
  ttl: parseInt(process.env.CACHE_TTL || String(7 * 24 * 60 * 60 * 1000), 10),
});

const dagreEngine    = new DagreLayoutEngine();
const d3Engine       = new D3ForceLayoutEngine();
const planarEngine   = new PlanarLayoutEngine();
const sequenceEngine = new SequenceLayoutEngine();

const layoutEngines = {
  dagre:    dagreEngine,
  'd3-force': d3Engine,
  planar:   planarEngine,
  sequence: sequenceEngine,
};

// The overlap retry ladder is policy and lives in the knowledge base — see
// engine-policy.ts. Read per run via enginePolicy().overlapRetrySpacing.

/** Diagram preview: 1.5 px per diagram unit reads well; below 0.75 the labels get hard to read. */
const DIAGRAM_PREVIEW_ZOOM = 1.5;
const SMALL_TEXT_SCALE = 0.75;
const round2 = (value: number) => Math.round(value * 100) / 100;

type ToolResult = ReturnType<typeof textResult> | ReturnType<typeof imageResult> | ReturnType<typeof errorResult>;

function registerTool<TSchema extends Record<string, z.ZodTypeAny> | undefined>(
  server: McpServer,
  name: string,
  params: {
    description: string;
    inputSchema?: TSchema;
  },
  handler: TSchema extends Record<string, z.ZodTypeAny>
    ? (args: z.output<z.ZodObject<TSchema>>) => Promise<ToolResult>
    : () => Promise<ToolResult>
) {
  const payload: { description: string; inputSchema?: Record<string, z.ZodTypeAny> } = {
    description: params.description,
  };

  if (params.inputSchema) {
    payload.inputSchema = params.inputSchema;
  }

  server.registerTool(name, payload, handler as any);
}

function toLegacyDiagramObject(item: { guid: string | null; title: string | null; type: string | null; resourceUrl: string | null }) {
  const id =
    (item.guid && /^[a-z]{2}_/i.test(item.guid) ? item.guid : null) ??
    parseLastIdentifierFromResourceUrl(item.resourceUrl) ??
    parseIdentifierFromResourceUrl(item.resourceUrl) ??
    item.guid ??
    "";
  const parsedObjectGuid = parseDiagramObjectIdentifierFromResourceUrl(item.resourceUrl);
  const objectGuid = parsedObjectGuid && /^do_/i.test(parsedObjectGuid) ? parsedObjectGuid : undefined;
  return {
    ElementID: id,
    ElementName: item.title ?? id,
    ElementType: item.type ?? 'Element',
    ...(objectGuid ? { ObjectGUID: objectGuid } : {})
  };
}

function extractDiagramObjectsFromDoQuery(data: unknown): Array<{ ElementID: string; ElementName: string; ElementType: string; ObjectGUID?: string }> {
  const parsed = parseResponseDocument(data);
  const result: Array<{ ElementID: string; ElementName: string; ElementType: string; ObjectGUID?: string }> = [];

  const textOf = (value: unknown): string | null => {
    if (typeof value === "string") {
      const t = value.trim();
      return t.length > 0 ? t : null;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
    if (value && typeof value === "object" && "#text" in (value as Record<string, unknown>)) {
      return textOf((value as Record<string, unknown>)["#text"]);
    }
    return null;
  };

  const firstText = (value: unknown): string | null => {
    if (Array.isArray(value)) {
      for (const item of value) {
        const t = textOf(item);
        if (t) return t;
      }
      return null;
    }
    return textOf(value);
  };

  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") {
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    const guid = firstText(record["ss:guid"]);
    const elementId = firstText(record["ss:elementid"]);
    const title = firstText(record["dcterms:title"]) ?? elementId ?? guid ?? "";
    const type = firstText(record["dcterms:type"]) ?? "Element";

    if (elementId || guid) {
      const objectGuid = guid && /^do_/i.test(guid) ? guid : undefined;
      result.push({
        ElementID: elementId ?? "",
        ElementName: title,
        ElementType: type,
        ...(objectGuid ? { ObjectGUID: objectGuid } : {})
      });
    }

    for (const value of Object.values(record)) {
      visit(value);
    }
  };

  visit(parsed);

  const deduped = new Map<string, { ElementID: string; ElementName: string; ElementType: string; ObjectGUID?: string }>();
  for (const item of result) {
    if (!item.ElementID) {
      continue;
    }
    if (!deduped.has(item.ElementID)) {
      deduped.set(item.ElementID, item);
      continue;
    }

    const existing = deduped.get(item.ElementID);
    if (existing && !existing.ObjectGUID && item.ObjectGUID) {
      deduped.set(item.ElementID, item);
    }
  }

  return Array.from(deduped.values());
}

/** Package objects on a diagram (t_diagramobjects) that are not in ``known`` — OSLC omits them. */
async function packageObjectsFromDb(
  client: EaPcsClient, config: ServerConfig, diagramIdentifier: string,
  known: Array<{ ElementID: string }>
): Promise<Array<{ ElementID: string; ElementName: string; ElementType: string }>> {
  if (!config.db?.server) return [];
  const dbClient = createEaDbClient(config.db, config.db.database || client.getModelName() || undefined);
  if (!dbClient) return [];
  const seen = new Set(known.map(k => k.ElementID.toLowerCase()));
  try {
    const rows = await dbClient.getDiagramObjects(diagramIdentifier);
    return rows
      .filter(row => row.elementType === "Package" && !seen.has(String(row.elementGuid).toLowerCase()))
      .map(row => ({ ElementID: row.elementGuid, ElementName: row.elementName || row.elementGuid,
                     ElementType: "Package" }));
  } catch {
    return [];   // best effort — the layout still runs on what OSLC reported
  } finally {
    await dbClient.close();
  }
}

async function getDiagramObjectsForLayout(client: EaPcsClient, config: ServerConfig, diagramIdentifier: string) {
  // diagramobjects/{dg_GUID}/ is the endpoint verified to work: it returns rdfs:member with el_{GUID}.
  // /do/ does not work on PCS 6.1.165: it does not expose ss:elementid.
  const path = `/${client.getModelName()}/oslc/am/diagramobjects/${diagramIdentifier}/`;

  const response = await client.request({
    method: 'GET',
    path,
    headers: { Accept: 'application/rdf+xml' }
  });

  // diagramobjects/ returns rdfs:member > oslc_am:Resource with dcterms:identifier = el_{GUID},
  // which summarizeItemsFromResponse parses.
  const items = summarizeItemsFromResponse(response, config)
    .filter(item => item.guid && /^el_/i.test(item.guid));

  if (items.length > 0) {
    const fromOslc = items.map(item => ({
      ElementID: item.guid ?? "",
      ElementName: item.title ?? item.guid ?? "",
      ElementType: item.type ?? "Element"
    }));
    // OSLC never reports PACKAGE objects (see the last resort below). On a diagram that mixes
    // packages with other elements — e.g. the use-case "listbox" overview: packages framed by
    // boundaries — the list above is non-empty, so the packages would silently drop out of the
    // layout (and out of `membership`). Add them from t_diagramobjects when the db toolset is on.
    return [...fromOslc, ...(await packageObjectsFromDb(client, config, diagramIdentifier, fromOslc))];
  }

  // Fallback: the /do/ query, for other PCS versions
  const fallbackPath = `/${client.getModelName()}/oslc/am/do/` +
               `?oslc.where=ss:diagramid="${diagramIdentifier}"` +
               `&oslc.select=ss:guid,ss:elementid,ss:left,ss:top,ss:right,ss:bottom,dcterms:title,dcterms:type`;

  const fallbackResponse = await client.request({
    method: 'GET',
    path: fallbackPath,
    headers: { Accept: 'application/rdf+xml' }
  });

  // A PCS without /do/ answers it with an error page: that is "no answer here", go on to the
  // database, rather than an unreadable response that should fail the call.
  if (fallbackResponse.status < 400) {
    const fromDoQuery = extractDiagramObjectsFromDoQuery(fallbackResponse.data).filter(item => /^el_/i.test(item.ElementID));
    if (fromDoQuery.length > 0) {
      return fromDoQuery;
    }

    const fromOslc = summarizeItemsFromResponse(fallbackResponse, config)
      .map(toLegacyDiagramObject)
      .filter(item => /^el_/i.test(String(item.ElementID)));
    if (fromOslc.length > 0) {
      return fromOslc;
    }
  }

  // ── Last resort: read t_diagramobjects directly ──────────────────────────
  // Verified on PCS 6.1.168: diagramobjects/ returns an EMPTY member list for a diagram
  // whose objects are PACKAGES, even though t_diagramobjects holds the rows and
  // cf/diagramobject/ accepted every one of them with 201. OSLC simply does not report
  // package objects. Without this the layout engine sees nothing, reports "no elements
  // placed", and every package diagram stays piled up at the origin.
  if (config.db?.server) {
    const dbDatabase = config.db.database || client.getModelName() || undefined;
    const dbClient = createEaDbClient(config.db, dbDatabase);
    if (dbClient) {
      try {
        const rows = await dbClient.getDiagramObjects(diagramIdentifier);
        // getDiagramObjects normalises a package's ea_guid to el_{GUID} too, so the
        // el_ contract the callers filter on still holds.
        return rows
          .filter(row => /^el_/i.test(String(row.elementGuid)))
          .map(row => ({
            ElementID: row.elementGuid,
            ElementName: row.elementName || row.elementGuid,
            ElementType: row.elementType || "Element",
          }));
      } catch {
        // Fall through to the empty result — the caller reports the diagram as empty,
        // which is the same outcome as before and better than failing the whole layout.
      } finally {
        await dbClient.close();
      }
    }
  }

  return [];
}

function resolveDiagramIdentifierForLayoutInput(input: string | number): string {
  const normalizedInput = String(input ?? "").trim();
  if (!normalizedInput) {
    throw new Error("diagram identifier cannot be empty");
  }

  // Keep direct OSLC identifiers untouched (e.g. dg_{GUID}, el_{GUID}, pk_{GUID}).
  if (/^[a-z]{2}_(?:\{[0-9A-Fa-f-]{36}\}|[A-Za-z0-9_.-]+)$/i.test(normalizedInput)) {
    return normalizedInput;
  }

  return parseIdentifierFromResourceUrl(normalizedInput) ?? normalizedInput;
}

/**
 * A connector as layout consumes it. ConnectorType is only populated on the DB path —
 * the OSLC fallback has no access to it.
 */
type LayoutConnector = {
  SourceID: string;
  TargetID: string;
  ConnectorName?: string;
  ConnectorType?: string;
  /** t_connector.Stereotype — tells a Package «import» apart from Package containment. */
  ConnectorStereotype?: string;
  /** Integer Connector_ID; only the DB path knows it, and only it can draw the line. */
  ConnectorId?: number;
};

async function getDiagramConnectorsForLayout(
  client: EaPcsClient,
  config: ServerConfig,
  objects: Array<{ ElementID: string }>,
  diagramIdentifier?: string,
): Promise<LayoutConnector[]> {
  const existing = new Set(objects.map(o => o.ElementID));

  // ── Primary: query t_connector via DB for authoritative direction ─────────
  // PCS `linkedresources/{elementId}/` is symmetric (returns both ends of
  // every connector without direction info), so it cannot reliably tell us
  // "A → B" vs "B → A". EA's relational schema stores direction explicitly in
  // t_connector.Start_Object_ID / End_Object_ID, so we read from there when
  // DB access is configured.
  if (config.db?.server && diagramIdentifier) {
    const dbDatabase = config.db.database || client.getModelName() || undefined;
    const dbClient = createEaDbClient(config.db, dbDatabase);
    if (dbClient) {
      try {
        // Read the MODEL relationships, not just the ones drawn on the canvas.
        //
        // t_diagramlinks only holds connectors someone drew, and layout deliberately does
        // not draw membership relationships — containment already says it. Reading the
        // drawn set would therefore lose exactly those relationships on the next run, and
        // with them the reason the diagram was nested at all: one re-layout flattened a
        // correctly nested diagram back out because 11 of its 17 relationships were
        // invisible to it.
        let dbConnectors = await dbClient.getModelConnectorsAmong([...existing]);
        if (dbConnectors.length === 0) {
          dbConnectors = await dbClient.getDiagramConnectors(diagramIdentifier);
        }
        const typed = dbConnectors
          .filter(c => existing.has(c.sourceGuid) && existing.has(c.targetGuid))
          .map(c => ({
            SourceID: c.sourceGuid,
            TargetID: c.targetGuid,
            ...(c.connectorName ? { ConnectorName: c.connectorName } : {}),
            // Kept, not dropped: layout strategies discriminate on it (a «trace» from a
            // requirement is a grouping hint, a ControlFlow is a sequence edge).
            ...(c.connectorType ? { ConnectorType: c.connectorType } : {}),
            ...(c.stereotype ? { ConnectorStereotype: c.stereotype } : {}),
            ...(c.connectorId ? { ConnectorId: c.connectorId } : {}),
          }));
        if (typed.length > 0) {
          return typed;
        }
      } catch {
        // Fall through to OSLC linkedresources fallback below.
      } finally {
        await dbClient.close();
      }
    }
  }

  // ── Fallback: OSLC linkedresources (direction unreliable) ─────────────────
  // Used only when DB is not configured. Direction is guessed from processing
  // order and element index; tree/DAG graphs may render with flipped edges.
  const elementOrder = new Map<string, number>();
  objects.forEach((o, i) => elementOrder.set(o.ElementID, i));

  type RawEdge = { observerId: string; linkedId: string; title?: string };
  const rawEdges: RawEdge[] = [];

  await Promise.all(
    objects.map(async obj => {
      const path = `/${client.getModelName() ?? ''}/oslc/am/linkedresources/${obj.ElementID}/`;
      const response = await client.request({ method: 'GET', path });
      const linked = summarizeItemsFromResponse(response, config);
      for (const item of linked) {
        const linkedId = parseIdentifierFromResourceUrl(item.resourceUrl) ?? item.guid;
        if (!linkedId || !existing.has(linkedId) || linkedId === obj.ElementID) {
          continue;
        }
        rawEdges.push({
          observerId: obj.ElementID,
          linkedId,
          ...(item.title ? { title: item.title } : {}),
        });
      }
    })
  );

  const dedupe = new Set<string>();
  const connectors: Array<{ SourceID: string; TargetID: string; ConnectorName?: string }> = [];

  for (const e of rawEdges) {
    const key = [e.observerId, e.linkedId].sort().join('<->');
    if (dedupe.has(key)) continue;
    dedupe.add(key);

    const observerIdx = elementOrder.get(e.observerId) ?? Number.MAX_SAFE_INTEGER;
    const linkedIdx = elementOrder.get(e.linkedId) ?? Number.MAX_SAFE_INTEGER;
    const forward = observerIdx <= linkedIdx;

    connectors.push({
      SourceID: forward ? e.observerId : e.linkedId,
      TargetID: forward ? e.linkedId : e.observerId,
      ...(e.title ? { ConnectorName: e.title } : {}),
    });
  }

  return connectors;
}

/** One relationship end as ea_db_set_connector_properties writes it. */
const connectorEndSchema = z.object({
  multiplicity: z.string().max(50).nullable().optional().describe("e.g. '1', '0..1', '0..*', '*'; null or '' clears it."),
  role: z.string().max(255).nullable().optional().describe("Role name; null or '' clears it."),
  aggregation: z.enum(["none", "shared", "composite"]).optional(),
});

const toolDefinitions: ToolDefinition[] = [
  {
    name: "ea_status",
    description: "Returns current EA PCS connection status, active model, token presence and enabled toolsets. Call this first to verify the server is correctly configured before running any other tool.",
    toolset: "status",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_status",
        {
          description: "Returns current EA PCS connection status, active model, token presence and enabled toolsets. Call this first to verify the server is correctly configured before running any other tool."
        },
        async () =>
          textResult({
            baseUrl: config.baseUrl,
            modelName: client.getModelName() ?? null,
            webEaBaseUrl: config.webEaBaseUrl ?? null,
            webEaItemUrlTemplate: config.webEaItemUrlTemplate ?? null,
            transportMode: config.transportMode,
            readOnlyMode: config.readOnlyMode,
            toolsets: Array.from(config.toolsets),
            autoLogin: config.autoLogin,
            hasToken: Boolean(client.getToken()),
            hasSessionCookie: Boolean(client.getSessionCookie()),
            hasUsername: Boolean(config.username)
          })
      );
    }
  },
  {
    name: "ea_get_capabilities",
    description: "Returns what this MCP server can and cannot do — which OSLC operations are supported natively, and whether the DB toolset is enabled. Check before attempting diagram layout or element placement operations.",
    toolset: "status",
    isWrite: false,
    register(server, { config }) {
      server.registerTool(
        "ea_get_capabilities",
        {
          description: "Returns what this MCP server can and cannot do — which OSLC operations are supported natively, and whether the DB toolset is enabled. Check before attempting diagram layout or element placement operations."
        },
        async () => textResult(await getCapabilityMatrix(config))
      );
    }
  }, {
    name: "ea_set_model",
    description: "Switches the active EA model for this session. Call this when working with multiple EA models or when the model is not pre-configured via EA_PCS_MODEL env variable. The model name is the alias used in the PCS URL (e.g. DemoModel).",
    toolset: "status",
    isWrite: false,
    register(server, { client }) {
      server.registerTool(
        "ea_set_model",
        {
          description: "Switches the active EA model for this session. Call this when working with multiple EA models or when the model is not pre-configured via EA_PCS_MODEL env variable. The model name is the alias used in the PCS URL (e.g. DemoModel).",
          inputSchema: {
            modelName: z.string().min(1).describe("EA PCS model alias, for example EA_SMART_VA.")
          }
        },
        async ({ modelName }) => {
          const normalized = modelName.trim();
          client.setModelName(normalized);
          return textResult({
            modelName: client.getModelName(),
            defaultServiceProviderPath: client.getDefaultServiceProviderPath(),
            defaultQueryCapabilityPath: client.getDefaultQueryCapabilityPath()
          });
        }
      );
    }
  },
  {
    name: "ea_build_webea_link",
    description: "Builds a clickable WebEA browser link for any EA resource (package, element, diagram). Use this to give the user a direct URL to open the resource in WebEA after creating or finding it.",
    toolset: "status",
    isWrite: false,
    register(server, { config }) {
      server.registerTool(
        "ea_build_webea_link",
        {
          description: "Builds a clickable WebEA browser link for any EA resource (package, element, diagram). Use this to give the user a direct URL to open the resource in WebEA after creating or finding it.",
          inputSchema: {
            guid: z.string().optional().describe("EA GUID, ideally in {GUID} format."),
            resourceUrl: z.string().optional().describe("EA PCS OSLC resource URL."),
            title: z.string().optional().describe("Optional display title.")
          }
        },
        async ({ guid, resourceUrl, title }) => {
          const webEaUrl = buildWebEaUrl(config, {
            guid: guid ?? null,
            resourceUrl: resourceUrl ?? null,
            title: title ?? null
          });
          if (webEaUrl) return textResult({ webEaUrl });
          const configured = Boolean(config.webEaBaseUrl || config.webEaItemUrlTemplate);
          return textResult({
            webEaUrl: null,
            reason: configured
              ? "No GUID could be read from guid/resourceUrl."
              : "WebEA is not configured on this server: set EA_WEBEA_ITEM_URL_TEMPLATE (placeholders {guid}, {resourceUrl}, {title}) " +
                "or EA_WEBEA_BASE_URL. The model must also be published in WebEA, which a WebEA administrator sets up."
          });
        }
      );
    }
  },
  {
    name: "ea_login",
    description: "Authenticates against EA Pro Cloud Server and stores the session token for subsequent requests. Call this once at the start of a session if EA_AUTO_LOGIN is false or if a previous token has expired (HTTP 401 response). Returns whether a token was received and the user's permissions; the token itself stays in the server (an isolated HTTP request that signs in with its own username and password gets its own token back, to send as X-EA-Token).",
    toolset: "status",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool(
        "ea_login",
        {
          description: "Signs in to EA Pro Cloud Server. Over HTTP, with the user's own user name and password, it opens a session for that user and returns its sessionId: send it as X-EA-Session on every later call, and ea-mcp works in EA (and SQL Server) with that user's rights. The token itself never leaves the server. Without a user name and password it signs in the configured account (STDIO, or when sessions are not required).",
          inputSchema: {
            username: z.string().optional().describe("The user's EA user name. Defaults to EA_PCS_USERNAME where sessions are not required."),
            password: z.string().optional().describe("The user's EA password."),
            dbUsername: z.string().optional().describe("SQL Server login when it differs from DOMAIN\\username (db toolset only)."),
            dbPassword: z.string().optional().describe("SQL Server password when it differs from the EA password (db toolset only).")
          }
        },
        async ({ username, password, dbUsername, dbPassword }) => {
          try {
            const ctx = currentRequestContext();
            // An application signing a user in: a session for that user, the token kept here.
            if (ctx?.clientId && username && password) {
              const opened = await signIn({ client, config }, ctx, {
                user: username, password, sqlUser: dbUsername, sqlPassword: dbPassword,
              });
              attachSignedIn(ctx, opened.session, opened.sessionId);
              const session = {
                sessionId: opened.sessionId,
                expiresAt: new Date(opened.session.expiresAt).toISOString(),
                user: opened.session.eaUser,
                db: opened.db,
                sendAs: "X-EA-Session",
              };
              // In sql-gated mode opened.login is the SERVICE account's — never hand that out.
              if (config.requireSession || config.oslcAuth === "sql-gated") return textResult(session);
              // Until every client has moved to sessions it also gets its own token, as eed7a64
              // gave it: such a client still sends that token back as X-EA-Token.
              return textResult({ ...session, ...loginResultFor(opened.login, true, true) });
            }
            if (ctx?.requireSession) {
              throw new Error("Sign in with your own EA user name and password; the service account is not used here.");
            }
            const loginResult = await client.login(username, password);
            const ownCredentials = username !== undefined && password !== undefined;
            return textResult(loginResultFor(loginResult, ownCredentials, !!currentRequestContext()?.isolated));
          } catch (error) {
            return errorResult("ea_login", error);
          }
        }
      );
    }
  },
  {
    name: "ea_logout",
    description: "Ends the user's EA session (the X-EA-Session this request carries). Later calls with that session id are refused until the user signs in again with ea_login.",
    toolset: "status",
    isWrite: false,
    register(server, { config }) {
      server.registerTool(
        "ea_logout",
        { description: "End the user's EA session.", inputSchema: {} },
        async () => {
          const ctx = currentRequestContext();
          if (!ctx?.sessionId) return textResult({ ended: false, note: "This request carries no X-EA-Session." });
          const ended = sessionStore(config).delete(ctx.sessionId, ctx.clientId ?? "anonymous");
          ctx.token = undefined;
          ctx.user = undefined;
          ctx.dbUser = undefined;
          ctx.dbPassword = undefined;
          return textResult({ ended });
        }
      );
    }
  },
  {
    name: "ea_get_service_provider",
    description: "Fetches the raw OSLC Service Provider XML document. Use ea_get_service_provider_summary instead for a parsed human-readable version. This raw form is useful for debugging or discovering undocumented endpoints.",
    toolset: "discovery",
    isWrite: false,
    register(server, { client }) {
      server.registerTool(
        "ea_get_service_provider",
        {
          description: "Fetches the raw OSLC Service Provider XML document. Use ea_get_service_provider_summary instead for a parsed human-readable version. This raw form is useful for debugging or discovering undocumented endpoints.",
          inputSchema: {
            path: z
              .string()
              .optional()
              .describe("Optional override path or absolute URL. Defaults to /{model}/oslc/sp/.")
          }
        },
        async ({ path }) => {
          try {
            const response = await client.request({
              method: "GET",
              path: path ?? client.getDefaultServiceProviderPath()
            });
            return textResult(response);
          } catch (error) {
            return errorResult("ea_get_service_provider", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_service_provider_summary",
    description: "Returns all available OSLC query endpoints and creation factory paths for the active EA model. Use this to discover which creation factory path to pass to ea_create_* tools, or to confirm which endpoints are available on this PCS instance.",
    toolset: "discovery",
    isWrite: false,
    register(server, { client }) {
      server.registerTool(
        "ea_get_service_provider_summary",
        {
          description: "Returns all available OSLC query endpoints and creation factory paths for the active EA model. Use this to discover which creation factory path to pass to ea_create_* tools, or to confirm which endpoints are available on this PCS instance.",
          inputSchema: {
            path: z
              .string()
              .optional()
              .describe("Optional override path or absolute URL. Defaults to /{model}/oslc/sp/.")
          }
        },
        async ({ path }) => {
          try {
            const response = await client.request({
              method: "GET",
              path: path ?? client.getDefaultServiceProviderPath()
            });
            return textResult({
              url: response.url,
              status: response.status,
              summary: summarizeServiceProvider(response)
            });
          } catch (error) {
            return errorResult("ea_get_service_provider_summary", error);
          }
        }
      );
    }
  },
  {
    name: "ea_list_packages",
    description: "Lists all packages in the model with their identifiers and WebEA links. Use the 'where' filter to narrow by title (dcterms:title=\"MyPackage\") or parent (ss:parentresourceidentifier=\"mr_...\"). Returns pk_{GUID} identifiers needed for creating child resources.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_list_packages",
        {
          description: "Lists all packages in the model with their identifiers and WebEA links. Use the 'where' filter to narrow by title (dcterms:title=\"MyPackage\") or parent (ss:parentresourceidentifier=\"mr_...\"). Returns pk_{GUID} identifiers needed for creating child resources.",
          inputSchema: {
            where: z
              .string()
              .optional()
              .describe("Optional OSLC where expression for narrowing the package list."),
            select: z.string().optional().describe("Optional oslc.select clause."),
            queryCapabilityPath: z
              .string()
              .optional()
              .describe("Optional query capability path. Defaults to /{model}/oslc/am/qc/."),
            limit: z
              .number()
              .int()
              .optional()
              .describe("How many to return. Default 50. Use 0 for the whole collection — a large model can answer with hundreds of kilobytes."),
            offset: z
              .number()
              .int()
              .optional()
              .describe("Where to start. Pair with the nextOffset the previous call returned.")
          }
        },
        async ({ where, select, queryCapabilityPath, limit, offset }) => {
          try {
            return textResult(
              await runTypedSearch({
                client,
                config,
                defaultWhere: "ss:resourcetype=\"Package\"",
                where,
                select,
                queryCapabilityPath,
                limit,
                offset
              })
            );
          } catch (error) {
            return errorResult("ea_list_packages", error);
          }
        }
      );
    }
  },
  {
    name: "ea_find_model_roots",
    description: "Finds top-level model root packages (mr_{GUID}) by name. Model roots are the starting point of every EA project — you need a model root identifier (mr_...) as parentResourceIdentifier when creating root-level packages. Use this before creating any top-level structure.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool(
        "ea_find_model_roots",
        {
          description: "Finds top-level model root packages (mr_{GUID}) by name. Model roots are the starting point of every EA project — you need a model root identifier (mr_...) as parentResourceIdentifier when creating root-level packages. Use this before creating any top-level structure.",
          inputSchema: {
            title: z.string().min(1).describe("Model root title to find."),
            matchMode: z
              .enum(["exact", "contains"])
              .default("exact")
              .describe("Title matching mode. Use contains when server-side exact lookup is unreliable."),
            queryCapabilityPath: z
              .string()
              .optional()
              .describe("Optional query capability path. Defaults to /{model}/oslc/am/qc/."),
            select: z
              .string()
              .optional()
              .describe("Optional select fields. Defaults to dcterms:title,dcterms:identifier,ss:resourcetype.")
          }
        },
        async ({ title, matchMode, queryCapabilityPath, select }) => {
          try {
            const path = queryCapabilityPath ?? client.getDefaultQueryCapabilityPath();
            const whereParts = ['ss:resourcetype="Package"'];
            if (matchMode === "exact") {
              whereParts.push(`dcterms:title="${title.replaceAll('"', '\\"')}"`);
            }

            const query: Record<string, string> = {
              "oslc.where": whereParts.join(" and "),
              "oslc.select":
                sanitizeSelectClause(select) ?? "dcterms:title,dcterms:identifier,ss:resourcetype,ss:parentresourceidentifier"
            };

            const primary = await client.request({
              method: "GET",
              path,
              query
            });
            const primaryItems = summarizeItemsFromResponse(primary, config);
            const matchedPrimary = filterModelRootsByTitle(primaryItems, title, matchMode);

            if (matchedPrimary.length > 0) {
              return textResult({
                url: primary.url,
                status: primary.status,
                strategy: "primary_where",
                items: matchedPrimary
              });
            }

            const fallback = await client.request({
              method: "GET",
              path,
              query: {
                "oslc.where": 'ss:resourcetype="Package"',
                "oslc.select":
                  sanitizeSelectClause(select) ?? "dcterms:title,dcterms:identifier,ss:resourcetype,ss:parentresourceidentifier"
              }
            });
            const fallbackItems = summarizeItemsFromResponse(fallback, config);
            const matchedFallback = filterModelRootsByTitle(fallbackItems, title, matchMode);

            return textResult({
              url: fallback.url,
              status: fallback.status,
              strategy: "fallback_client_filter",
              items: matchedFallback
            });
          } catch (error) {
            return errorResult("ea_find_model_roots", error);
          }
        }
      );
    }
  },
  {
    name: "ea_list_elements",
    description: "Lists elements (Class, Component, Actor, UseCase, etc.) in the model. Use 'where' to filter by type (dcterms:type=\"Class\"), parent package (ss:parentresourceidentifier=\"pk_...\") or name. Returns el_{GUID} identifiers needed as source/target for connectors and for adding attributes/operations.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_list_elements",
        {
          description: "Lists elements (Class, Component, Actor, UseCase, etc.) in the model. Use 'where' to filter by type (dcterms:type=\"Class\"), parent package (ss:parentresourceidentifier=\"pk_...\") or name. Returns el_{GUID} identifiers needed as source/target for connectors and for adding attributes/operations.",
          inputSchema: {
            where: z
              .string()
              .optional()
              .describe("Optional OSLC where expression for narrowing the element list."),
            select: z.string().optional().describe("Optional oslc.select clause."),
            queryCapabilityPath: z
              .string()
              .optional()
              .describe("Optional query capability path. Defaults to /{model}/oslc/am/qc/."),
            limit: z
              .number()
              .int()
              .optional()
              .describe("How many to return. Default 50. Use 0 for the whole collection — a large model can answer with hundreds of kilobytes."),
            offset: z
              .number()
              .int()
              .optional()
              .describe("Where to start. Pair with the nextOffset the previous call returned.")
          }
        },
        async ({ where, select, queryCapabilityPath, limit, offset }) => {
          try {
            return textResult(
              await runTypedSearch({
                client,
                config,
                defaultWhere: "ss:resourcetype=\"Element\"",
                where,
                select,
                queryCapabilityPath,
                limit,
                offset
              })
            );
          } catch (error) {
            return errorResult("ea_list_elements", error);
          }
        }
      );
    }
  },
  {
    name: "ea_list_diagrams",
    description: "Lists diagrams in the model (Class, Sequence, Use Case, Component, etc.). Use 'where' to filter by parent package. Returns dg_{GUID} identifiers needed for placing elements on diagrams.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_list_diagrams",
        {
          description: "Lists diagrams in the model (Class, Sequence, Use Case, Component, etc.). Use 'where' to filter by parent package. Returns dg_{GUID} identifiers needed for placing elements on diagrams.",
          inputSchema: {
            where: z
              .string()
              .optional()
              .describe("Optional OSLC where expression for narrowing the diagram list."),
            select: z.string().optional().describe("Optional oslc.select clause."),
            queryCapabilityPath: z
              .string()
              .optional()
              .describe("Optional query capability path. Defaults to /{model}/oslc/am/qc/."),
            limit: z
              .number()
              .int()
              .optional()
              .describe("How many to return. Default 50. Use 0 for the whole collection — a large model can answer with hundreds of kilobytes."),
            offset: z
              .number()
              .int()
              .optional()
              .describe("Where to start. Pair with the nextOffset the previous call returned.")
          }
        },
        async ({ where, select, queryCapabilityPath, limit, offset }) => {
          try {
            return textResult(
              await runTypedSearch({
                client,
                config,
                defaultWhere: "ss:resourcetype=\"Diagram\"",
                where,
                select,
                queryCapabilityPath,
                limit,
                offset
              })
            );
          } catch (error) {
            return errorResult("ea_list_diagrams", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_package_details",
    description: "Fetches full details of a specific package by its resource path (e.g. /DemoModel/oslc/am/resource/pk_{GUID}/) or absolute URL. Returns name, description, type, parent and a WebEA link.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_get_package_details",
        {
          description: "Fetches full details of a specific package by its resource path (e.g. /DemoModel/oslc/am/resource/pk_{GUID}/) or absolute URL. Returns name, description, type, parent and a WebEA link.",
          inputSchema: {
            path: z.string().min(1).describe("Package resource path or absolute URL."),
            accept: z.string().optional().describe("Optional Accept header override.")
          }
        },
        async ({ path, accept }) => {
          try {
            const response = await client.request({
              method: "GET",
              path,
              ...(accept ? { headers: { Accept: accept } } : {})
            });
            const items = summarizeItemsFromResponse(response, config);
            return textResult({
              url: response.url,
              status: response.status,
              package: items[0] ?? null,
              relatedItems: items.slice(1),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_get_package_details", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_element_details",
    description: "Fetches full details of a specific element by its resource path or absolute URL. Returns name, type, stereotype, description, parent package and a WebEA link. Use this to inspect an element before adding attributes, operations or connectors.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_get_element_details",
        {
          description: "Fetches full details of a specific element by its resource path or absolute URL. Returns name, type, stereotype, description, parent package and a WebEA link. Use this to inspect an element before adding attributes, operations or connectors.",
          inputSchema: {
            path: z.string().min(1).describe("Element resource path or absolute URL."),
            accept: z.string().optional().describe("Optional Accept header override.")
          }
        },
        async ({ path, accept }) => {
          try {
            const response = await client.request({
              method: "GET",
              path,
              ...(accept ? { headers: { Accept: accept } } : {})
            });
            const items = summarizeItemsFromResponse(response, config);
            return textResult({
              url: response.url,
              status: response.status,
              element: items[0] ?? null,
              relatedItems: items.slice(1),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_get_element_details", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_diagram_details",
    description: "Fetches full details of a specific diagram by its resource path or absolute URL. Returns name, type, parent package and a WebEA link. Use before placing elements on a diagram to confirm its identity.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_get_diagram_details",
        {
          description: "Fetches full details of a specific diagram by its resource path or absolute URL. Returns name, type, parent package and a WebEA link. Use before placing elements on a diagram to confirm its identity.",
          inputSchema: {
            path: z.string().min(1).describe("Diagram resource path or absolute URL."),
            accept: z.string().optional().describe("Optional Accept header override.")
          }
        },
        async ({ path, accept }) => {
          try {
            const response = await client.request({
              method: "GET",
              path,
              ...(accept ? { headers: { Accept: accept } } : {})
            });
            const items = summarizeItemsFromResponse(response, config);
            return textResult({
              url: response.url,
              status: response.status,
              diagram: items[0] ?? null,
              relatedItems: items.slice(1),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_get_diagram_details", error);
          }
        }
      );
    }
  },
  {
    name: "ea_search_items",
    description: "General-purpose OSLC search across all resource types. Use when you need to find packages, elements or diagrams by any criteria (name, type, stereotype, status). For type-specific searches prefer ea_list_packages, ea_list_elements or ea_list_diagrams. OSLC where syntax: ss:resourcetype=\"Element\" and dcterms:title=\"OrderService\".",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_search_items",
        {
          description: "General-purpose OSLC search across all resource types. Use when you need to find packages, elements or diagrams by any criteria (name, type, stereotype, status). For type-specific searches prefer ea_list_packages, ea_list_elements or ea_list_diagrams. OSLC where syntax: ss:resourcetype=\"Element\" and dcterms:title=\"OrderService\".",
          inputSchema: {
            where: z.string().optional().describe("Optional OSLC where expression for narrowing the search."),
            select: z.string().optional().describe("Optional oslc.select clause."),
            queryCapabilityPath: z
              .string()
              .optional()
              .describe("Optional query capability path. Defaults to /{model}/oslc/am/qc/."),
            limit: z
              .number()
              .int()
              .optional()
              .describe("How many to return. Default 50. Use 0 for the whole collection — a large model can answer with hundreds of kilobytes."),
            offset: z
              .number()
              .int()
              .optional()
              .describe("Where to start. Pair with the nextOffset the previous call returned.")
          }
        },
        async ({ where, select, queryCapabilityPath, limit, offset }) => {
          try {
            const query: Record<string, string> = {};
            if (where) {
              query["oslc.where"] = where;
            }
            const safeSelect = sanitizeSelectClause(select);
            if (safeSelect) {
              query["oslc.select"] = safeSelect;
            }

            const response = await client.request({
              method: "GET",
              path: queryCapabilityPath ?? client.getDefaultQueryCapabilityPath(),
              ...(Object.keys(query).length > 0 ? { query } : {})
            });

            return textResult({
              url: response.url,
              status: response.status,
              items: summarizeItemsFromResponse(response, config)
            });
          } catch (error) {
            return errorResult("ea_search_items", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_item_details",
    description: "Universal tool for fetching details of any EA resource (package, element, diagram, connector) when you already have its resource path or URL. Use ea_get_package_details, ea_get_element_details or ea_get_diagram_details for typed variants with richer output.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_get_item_details",
        {
          description: "Universal tool for fetching details of any EA resource (package, element, diagram, connector) when you already have its resource path or URL. Use ea_get_package_details, ea_get_element_details or ea_get_diagram_details for typed variants with richer output.",
          inputSchema: {
            path: z
              .string()
              .min(1)
              .describe("Absolute or relative resource path, for example /MyModel/oslc/am/resource/..."),
            accept: z
              .string()
              .optional()
              .describe("Optional Accept header override, for example application/rdf+xml.")
          }
        },
        async ({ path, accept }) => {
          try {
            const response = await client.request({
              method: "GET",
              path,
              ...(accept ? { headers: { Accept: accept } } : {})
            });
            const items = summarizeItemsFromResponse(response, config);
            return textResult({
              url: response.url,
              status: response.status,
              item: items[0] ?? null,
              relatedItems: items.slice(1),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_get_item_details", error);
          }
        }
      );
    }
  },
  {
    name: "ea_query_resources",
    description: "Low-level OSLC query tool with full control over where/select/properties/prefix clauses. Use when ea_search_items or ea_list_* tools do not provide the needed flexibility. Prefer the higher-level tools for standard use cases.",
    toolset: "raw",
    isWrite: false,
    register(server, { client }) {
      server.registerTool(
        "ea_query_resources",
        {
          description: "Low-level OSLC query tool with full control over where/select/properties/prefix clauses. Use when ea_search_items or ea_list_* tools do not provide the needed flexibility. Prefer the higher-level tools for standard use cases.",
          inputSchema: {
            queryCapabilityPath: z
              .string()
              .optional()
              .describe("Optional query capability path. Defaults to /{model}/oslc/am/qc/."),
            where: z.string().optional().describe("OSLC where expression."),
            select: z.string().optional().describe("OSLC select clause."),
            properties: z.string().optional().describe("Optional oslc.properties clause."),
            prefix: z.string().optional().describe("Optional oslc.prefix declarations.")
          }
        },
        async ({ queryCapabilityPath, where, select, properties, prefix }) => {
          try {
            const query: Record<string, string> = {};
            if (where) query["oslc.where"] = where;
            if (select) query["oslc.select"] = select;
            if (properties) query["oslc.properties"] = properties;
            if (prefix) query["oslc.prefix"] = prefix;

            const response = await client.request({
              method: "GET",
              path: queryCapabilityPath ?? client.getDefaultQueryCapabilityPath(),
              ...(Object.keys(query).length > 0 ? { query } : {})
            });

            return textResult(response);
          } catch (error) {
            return errorResult("ea_query_resources", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_resource",
    description: "Low-level tool for fetching any raw OSLC resource by path. Returns the raw RDF/XML response without parsing. Use ea_get_item_details for a parsed version. Useful for debugging or accessing endpoints not covered by higher-level tools.",
    toolset: "raw",
    isWrite: false,
    register(server, { client }) {
      server.registerTool(
        "ea_get_resource",
        {
          description: "Fetches a single EA PCS OSLC resource by path or absolute URL.",
          inputSchema: {
            path: z
              .string()
              .min(1)
              .describe("Absolute or relative resource path, for example /MyModel/oslc/am/resource/..."),
            accept: z
              .string()
              .optional()
              .describe("Optional Accept header override, for example application/rdf+xml.")
          }
        },
        async ({ path, accept }) => {
          try {
            const response = await client.request({
              method: "GET",
              path,
              ...(accept ? { headers: { Accept: accept } } : {})
            });
            return textResult(response);
          } catch (error) {
            return errorResult("ea_get_resource", error);
          }
        }
      );
    }
  },
  {
    name: "ea_create_package",
    description: "Creates a new package in the EA model. Requires parentResourceIdentifier — ea_find_model_roots gives a model root's mr_{GUID}, ea_list_packages an existing package's pk_{GUID}. Which packages a model has is for the methodology to say (ea_rules_guidance).",
    toolset: "write",
    isWrite: true,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_create_package",
        {
          description: beforeWriteNotice(config.toolsets.has("rules")) + "Creates a new package in the EA model. Requires parentResourceIdentifier — ea_find_model_roots gives a model root's mr_{GUID}, ea_list_packages an existing package's pk_{GUID}. Which packages a model has is for the methodology to say (ea_rules_guidance).",
          inputSchema: {
            creationFactoryPath: z.string().min(1).optional()
              .describe("Optional override. Defaults to /{model}/oslc/am/cf/resource/, which is the factory for packages, elements AND diagrams."),
            name: z.string().min(1).describe("Package name."),
            parentResourceIdentifier: z
              .string()
              .min(1)
              .describe("Required parent resource identifier (model/project/package), for example mr_... or pk_..."),
            description: z.string().optional().describe("Optional package description."),
            resourceTypeUri: z.string().optional().describe("Optional package rdf:type URI."),
            stereotype: z.string().optional().describe(
              "'Profile::Name' of a profile PCS declares creates that profile's own element, on the base type PCS declares for it (ea_get_resource_shape('cfprofileresource') lists them; ea_rules_guidance names the ones a methodology uses). Any other value is a plain stereotype ('domain', 'control'). SET IT HERE OR NEVER — OSLC marks stereotype read-only on update."
            ),
            alias: z.string().optional().describe("Alias shown in EA alongside the name."),
            status: z.string().optional().describe("Approved | Implemented | Mandatory | Proposed | Validated."),
            priority: z.string().optional().describe("High | Medium | Low. Meaningful on Requirement-type elements."),
            difficulty: z.string().optional().describe("High | Medium | Low."),
            complexity: z.string().optional().describe("Easy | Medium | Difficult."),
            phase: z.string().optional().describe("Project phase, free text."),
            version: z.string().optional().describe("Version string, free text."),
            language: z.string().optional().describe("Programming language or database type."),
            subject: z.string().optional().describe("Keywords used to index the resource."),
            userIdentifier: z
              .string()
              .optional()
              .describe("Optional explicit useridentifier; defaults to current OSLC token when available.")
          }
        },
        async ({
          creationFactoryPath,
          name,
          parentResourceIdentifier,
          description,
          resourceTypeUri,
          stereotype,
          alias,
          status,
          priority,
          difficulty,
          complexity,
          phase,
          version,
          language,
          subject,
          userIdentifier
        }) => {
          try {
            const resolvedParentResourceIdentifier = requireExplicitParentResourceIdentifier({
              explicitParentResourceIdentifier: parentResourceIdentifier,
              toolName: "ea_create_package"
            });
            const body = buildBasicResourceBody({
              name,
              description,
              parentResourceIdentifier: resolvedParentResourceIdentifier,
              dctermsType: "Package",
              resourceType: "Package",
              resourceTypeUri,
              props: { stereotype, alias, status, priority, difficulty, complexity, phase, version, language, subject },
              userIdentifier: userIdentifier ?? (await client.ensureToken())
            });
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? client.getDefaultResourceCreationPath(),
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({
              url: response.url,
              status: response.status,
              package: echoedItem(response, config),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_create_package", error);
          }
        }
      );
    }
  },
  {
    name: "ea_create_element",
    description: "Creates a new element inside a package, or under an element. elementType is one of the element types PCS declares; a profile's element (ArchiMate, BPMN, …) is its 'Profile::Name', given as elementType or as stereotype. Returns el_{GUID}, which every follow-up needs. Stereotype, status, priority, alias, phase, version and language are set HERE — the stereotype above all, because OSLC makes it read-only once the element exists. ea_create_attribute and ea_create_operation add detail; ea_create_connector links elements.",
    toolset: "write",
    isWrite: true,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_create_element",
        {
          description: beforeWriteNotice(config.toolsets.has("rules")) + "Creates a new element inside a package, or under an element. elementType is one of the element types PCS declares; a profile's element (ArchiMate, BPMN, …) is its 'Profile::Name', given as elementType or as stereotype. Returns el_{GUID}, which every follow-up needs. Stereotype, status, priority, alias, phase, version and language are set HERE — the stereotype above all, because OSLC makes it read-only once the element exists. ea_create_attribute and ea_create_operation add detail; ea_create_connector links elements.",
          inputSchema: {
            creationFactoryPath: z.string().min(1).optional()
              .describe("Optional override. Defaults to /{model}/oslc/am/cf/resource/."),
            name: z.string().min(1).describe("Element name."),
            parentResourceIdentifier: z
              .string()
              .min(1)
              .describe("Required parent resource identifier (project/package/element), for example mr_..., pk_... or el_..."),
            elementType: catalogEnum(platformCatalog().elementTypes)
              .default("Class")
              .describe("EA element type as PCS declares it, e.g. Class, Component, Actor, UseCase, Interface, Requirement, Node, Sequence (a lifeline), Boundary. For a profile element give the profile's stereotype instead; its base type then comes from PCS."),
            description: z.string().optional().describe("Optional element description."),
            resourceTypeUri: z.string().optional().describe("Optional element rdf:type URI."),
            stereotype: z.string().optional().describe(
              "'Profile::Name' of a profile element PCS declares (ea_get_resource_shape('cfprofileresource')) creates that profile's own element; any other value is a plain stereotype. Set it here — it cannot be added afterwards."
            ),
            alias: z.string().optional().describe("Alias shown in EA alongside the name."),
            status: z.string().optional().describe("Approved | Implemented | Mandatory | Proposed | Validated."),
            priority: z.string().optional().describe("High | Medium | Low. Meaningful on Requirement-type elements."),
            difficulty: z.string().optional().describe("High | Medium | Low."),
            complexity: z.string().optional().describe("Easy | Medium | Difficult."),
            phase: z.string().optional().describe("Project phase, free text."),
            version: z.string().optional().describe("Version string, free text."),
            language: z.string().optional().describe("Programming language or database type."),
            subject: z.string().optional().describe("Keywords used to index the resource."),
            userIdentifier: z
              .string()
              .optional()
              .describe("Optional explicit useridentifier; defaults to current OSLC token when available.")
          }
        },
        async ({
          creationFactoryPath,
          name,
          parentResourceIdentifier,
          elementType,
          description,
          resourceTypeUri,
          stereotype,
          alias,
          status,
          priority,
          difficulty,
          complexity,
          phase,
          version,
          language,
          subject,
          userIdentifier
        }) => {
          try {
            const resolvedParentResourceIdentifier = requireExplicitParentResourceIdentifier({
              explicitParentResourceIdentifier: parentResourceIdentifier,
              toolName: "ea_create_element"
            });
            // A profile stereotype becomes the profile's type: sent as a plain stereotype, PCS
            // would store a look-alike that EA does not bind to the MDG.
            const type = resolveCreateType(platformCatalog(), "element", elementType, stereotype);
            if ("problem" in type) return errorResult("ea_create_element", type.problem);
            const body = buildBasicResourceBody({
              name,
              description,
              parentResourceIdentifier: resolvedParentResourceIdentifier,
              dctermsType: type.dctermsType,
              resourceType: "Element",
              resourceTypeUri,
              props: { stereotype: type.stereotype, alias, status, priority, difficulty, complexity, phase, version, language, subject },
              userIdentifier: userIdentifier ?? (await client.ensureToken())
            });
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? client.getDefaultResourceCreationPath(),
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({
              url: response.url,
              status: response.status,
              element: echoedItem(response, config),
              ...createdAs(type),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_create_element", error);
          }
        }
      );
    }
  },
  {
    name: "ea_check_write",
    description: "Runs this server's own checks on a write tool's arguments without writing anything — that a profile stereotype on an element, diagram or connector names a type the profile has, and that a package, element or diagram of the same name is not already under the same parent. For a client that has changes approved before they run, so a call that would be refused, or would make something twice, is caught when it is proposed.",
    toolset: "write",
    isWrite: false,
    register(server, { client, config }) {
      registerTool(
        server,
        "ea_check_write",
        {
          description:
            "Checks a write tool's arguments the way that tool will, without writing. Returns the problems " +
            "found (empty when the call would pass) and whether the tool has checks here at all. A create " +
            "whose name is already taken under its parent is a problem too: the answer names the existing " +
            "identifier. PCS may still refuse a call that passes: this covers what the server checks itself, not PCS.",
          inputSchema: {
            tool: z.string().min(1).describe("The write tool, e.g. ea_create_element."),
            arguments: z.record(z.string(), z.unknown()).describe("The arguments that tool would be called with.")
          }
        },
        async ({ tool, arguments: args }) => {
          const childrenOf = async (parent: string) => summarizeItemsFromResponse(await client.request({
            method: "GET", path: `/${client.getModelName() ?? ""}/oslc/am/nestedresources/${parent}/`
          }), config);
          return textResult({ tool, checked: hasWriteChecks(tool), problems: await writeProblems(tool, args, childrenOf) });
        }
      );
    }
  },
  {
    name: "ea_create_diagram",
    description: "Creates a new diagram inside a package. diagramType is one of the diagram types PCS declares; a profile's view is its 'Profile::Name' ('ArchiMate3::Application'), given as diagramType or as stereotype. Which diagram fits a task, and what belongs on it, is for the methodology to say (ea_rules_guidance names it per step). ea_add_elements_to_diagram then populates it.",
    toolset: "write",
    isWrite: true,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_create_diagram",
        {
          description: beforeWriteNotice(config.toolsets.has("rules")) + "Creates a new diagram inside a package. diagramType is one of the diagram types PCS declares; a profile's view is its 'Profile::Name' ('ArchiMate3::Application'), given as diagramType or as stereotype. Which diagram fits a task, and what belongs on it, is for the methodology to say (ea_rules_guidance names it per step). ea_add_elements_to_diagram then populates it.",
          inputSchema: {
            creationFactoryPath: z.string().min(1).optional()
              .describe("Optional override. Defaults to /{model}/oslc/am/cf/resource/ — the service provider declares NO separate diagram factory, so diagrams are created through the resource one."),
            name: z.string().min(1).describe("Diagram name."),
            parentResourceIdentifier: z
              .string()
              .min(1)
              .describe("Required parent resource identifier (model/project/package), for example mr_... or pk_..."),
            diagramType: catalogEnum(platformCatalog().diagramTypes)
              .default("Logical")
              .describe("One of the diagram types PCS declares, or a profile view's 'Profile::Name' ('ArchiMate3::Application'). EA names some UML diagrams its own way; ea_rules_guidance gives the type each step uses."),
            description: z.string().optional().describe("Optional diagram description."),
            resourceTypeUri: z.string().optional().describe("Optional diagram rdf:type URI."),
            stereotype: z.string().optional().describe(
              "'Profile::Name' of a profile diagram PCS declares (ea_get_resource_shape('cfprofileresource')) creates that profile's own diagram ('ArchiMate3::Application'); any other value is a plain stereotype. Set it here — it cannot be added afterwards."
            ),
            alias: z.string().optional().describe("Alias shown in EA alongside the name."),
            status: z.string().optional().describe("Approved | Implemented | Mandatory | Proposed | Validated."),
            priority: z.string().optional().describe("High | Medium | Low. Meaningful on Requirement-type elements."),
            difficulty: z.string().optional().describe("High | Medium | Low."),
            complexity: z.string().optional().describe("Easy | Medium | Difficult."),
            phase: z.string().optional().describe("Project phase, free text."),
            version: z.string().optional().describe("Version string, free text."),
            language: z.string().optional().describe("Programming language or database type."),
            subject: z.string().optional().describe("Keywords used to index the resource."),
            userIdentifier: z
              .string()
              .optional()
              .describe("Optional explicit useridentifier; defaults to current OSLC token when available.")
          }
        },
        async ({
          creationFactoryPath,
          name,
          parentResourceIdentifier,
          diagramType,
          description,
          resourceTypeUri,
          stereotype,
          alias,
          status,
          priority,
          difficulty,
          complexity,
          phase,
          version,
          language,
          subject,
          userIdentifier
        }) => {
          try {
            const resolvedParentResourceIdentifier = requireExplicitParentResourceIdentifier({
              explicitParentResourceIdentifier: parentResourceIdentifier,
              toolName: "ea_create_diagram"
            });
            const type = resolveCreateType(platformCatalog(), "diagram", diagramType, stereotype);
            if ("problem" in type) return errorResult("ea_create_diagram", type.problem);
            const body = buildBasicResourceBody({
              name,
              description,
              parentResourceIdentifier: resolvedParentResourceIdentifier,
              dctermsType: type.dctermsType,
              resourceType: "Diagram",
              resourceTypeUri,
              props: { stereotype: type.stereotype, alias, status, priority, difficulty, complexity, phase, version, language, subject },
              userIdentifier: userIdentifier ?? (await client.ensureToken())
            });
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? client.getDefaultResourceCreationPath(),
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({
              url: response.url,
              status: response.status,
              diagram: echoedItem(response, config),
              ...createdAs(type),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_create_diagram", error);
          }
        }
      );
    }
  },
  {
    name: "ea_create_basic_resource",
    description: "Low-level generic creation tool for any EA resource type (Package, Element, Diagram) with explicit control over dctermsType and resourceTypeUri. Use ea_create_package, ea_create_element or ea_create_diagram for simpler typed alternatives. Use this when you need a custom rdf:type URI or non-standard resource type.",
    toolset: "write",
    isWrite: true,
    register(server, { client, config, runtimeState }) {
      server.registerTool(
        "ea_create_basic_resource",
        {
          description: "Low-level generic creation tool for any EA resource type (Package, Element, Diagram) with explicit control over dctermsType and resourceTypeUri. Use ea_create_package, ea_create_element or ea_create_diagram for simpler typed alternatives.",
          inputSchema: {
            creationFactoryPath: z
              .string()
              .min(1)
              .describe("Creation factory path or absolute URL."),
            title: z.string().min(1).describe("Resource title."),
            parentResourceIdentifier: z
              .string()
              .min(1)
              .describe("Required parent resource identifier (project/package/element), for example mr_..., pk_... or el_..."),
            dctermsType: z
              .string()
              .default("Package")
              .describe("dcterms:type value. Defaults to Package."),
            resourceType: z
              .enum(["Package", "Element", "Diagram"])
              .default("Package")
              .describe("ss:resourcetype value. Defaults to Package."),
            description: z.string().optional().describe("Optional description."),
            resourceTypeUri: z
              .string()
              .optional()
              .describe("Optional rdf:type URI from the service provider or resource shape."),
            userIdentifier: z
              .string()
              .optional()
              .describe("Optional explicit useridentifier; defaults to current OSLC token when available.")
          }
        },
        async ({
          creationFactoryPath,
          title,
          parentResourceIdentifier,
          dctermsType,
          resourceType,
          description,
          resourceTypeUri,
          userIdentifier
        }) => {
          try {
            if (/\/oslc\/am\/cf\/resourcelink\/?$/i.test(creationFactoryPath)) {
              throw new Error(
                "ea_create_basic_resource cannot be used with connector creation factory. Use ea_create_connector with sourceResourceIdentifier and targetResourceIdentifier."
              );
            }
            const resolvedParentResourceIdentifier = requireExplicitParentResourceIdentifier({
              explicitParentResourceIdentifier: parentResourceIdentifier,
              toolName: "ea_create_basic_resource"
            });
            const body = buildBasicResourceBody({
              name: title,
              description,
              parentResourceIdentifier: resolvedParentResourceIdentifier,
              dctermsType,
              resourceType,
              resourceTypeUri,
              userIdentifier: userIdentifier ?? (await client.ensureToken())
            });

            const response = await client.request({
              method: "POST",
              path: creationFactoryPath,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({
              url: response.url,
              status: response.status,
              item: echoedItem(response, config),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_create_basic_resource", error);
          }
        }
      );
    }
  },
  {
    name: "ea_create_connector",
    description: "Creates a relationship between two elements (OSLC cf/resourcelink/). connectorType is one of the connector types PCS can create; a profile's relationship ('ArchiMate3::ArchiMate_Serving') is its 'Profile::Name' given as stereotype, and the connector type PCS declares for it is then used. Returns the connector's con_{GUID} when the db toolset can look it up.",
    toolset: "write",
    isWrite: true,
    register(server, { client, config }) {
      server.registerTool(
        "ea_create_connector",
        {
          description: beforeWriteNotice(config.toolsets.has("rules")) + "Creates a relationship between two elements (OSLC cf/resourcelink/). connectorType is one of the connector types PCS can create; a profile's relationship ('ArchiMate3::ArchiMate_Serving') is its 'Profile::Name' given as stereotype, and the connector type PCS declares for it is then used. Returns the connector's con_{GUID} when the db toolset can look it up.",
          inputSchema: {
            sourceResourceIdentifier: z
              .string()
              .min(1)
              .describe("Source resource identifier (for example el_..., pk_...)."),
            targetResourceIdentifier: z
              .string()
              .min(1)
              .describe("Target resource identifier (for example el_..., pk_...) or absolute resource URL."),
            connectorType: catalogEnum(platformCatalog().connectorTypes)
              .default("Association")
              .describe("EA connector type that cf/resourcelink/ creates (Realisation, British spelling). For a profile's relationship give its stereotype instead; the connector type then comes from PCS."),
            stereotype: z.string().optional().describe(
              "'Profile::Name' of a profile relationship PCS declares (ea_get_resource_shape('cfprofilelinktype') lists them; ea_rules_guidance names the ones a methodology uses) creates that relationship; any other value is a plain stereotype ('trace', 'include')."
            ),
            creationFactoryPath: z
              .string()
              .optional()
              .describe("Optional connector creation factory path. Defaults to /{model}/oslc/am/cf/resourcelink/."),
            name: z.string().optional().describe("Optional connector name."),
            description: z.string().optional().describe("Optional connector notes."),
            // Free text here let a model send "outgoing", which PCS refused only after the card was
            // approved (four cards in one C4 run); the values are the ones PCS declares.
            direction: (platformCatalog().connectorDirections.length
              ? z.enum(platformCatalog().connectorDirections as [string, ...string[]])
              : z.string().min(1)
            ).optional().describe("EA connector direction. Omit it for the connector type's own default."),
            userIdentifier: z
              .string()
              .optional()
              .describe("Optional explicit useridentifier; defaults to current OSLC token when available.")
          }
        },
        async ({
          sourceResourceIdentifier,
          targetResourceIdentifier,
          connectorType,
          stereotype,
          creationFactoryPath,
          name,
          description,
          direction,
          userIdentifier
        }) => {
          try {
            const type = resolveCreateType(platformCatalog(), "connector", connectorType, stereotype);
            if ("problem" in type) return errorResult("ea_create_connector", type.problem);
            // A profile relationship is written under its UML base ("ArchiMate_Serving" is an Association).
            const linkType = type.profileType?.base ?? connectorType;
            const body = buildConnectorBody({
              sourceResourceIdentifier,
              targetResourceUrl: toAbsoluteResourceUrlByIdentifier(client, config, targetResourceIdentifier),
              linkType,
              dctermsType: type.dctermsType,
              stereotype: type.stereotype,
              name,
              description,
              direction,
              userIdentifier: userIdentifier ?? (await client.ensureToken())
            });

            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? client.getDefaultConnectorCreationPath(),
              body,
              contentType: "application/rdf+xml"
            });

            // cf/resourcelink/ answers with the SOURCE element's resource URL, not the
            // connector's — PCS exposes no identifier for the new connector at all. With the
            // db toolset configured we read it back (newest Connector_ID between the two ends,
            // of this type); without it, say so rather than hand back a misleading id.
            let connector: { connectorGuid: string; connectorId: number; connectorType: string } | null = null;
            let lookupNote: string | undefined;
            const created = response.status >= 200 && response.status < 300;
            const targetGuidMatch = /\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?/i
              .exec(String(targetResourceIdentifier));
            if (created && config.db && targetGuidMatch) {
              const dbClient = createEaDbClient(config.db, config.db.database || client.getModelName() || undefined);
              if (dbClient) {
                try {
                  connector = await dbClient.findNewestConnector(sourceResourceIdentifier, targetGuidMatch[0], linkType);
                  if (!connector) lookupNote = "Created, but no connector between these ends was found in t_connector.";
                } catch (lookupError) {
                  lookupNote = `Created, but the DB read-back failed: ${lookupError instanceof Error ? lookupError.message : String(lookupError)}`;
                } finally {
                  await dbClient.close();
                }
              }
            } else if (created) {
              lookupNote = "Not returned by PCS — cf/resourcelink/ echoes the source element. Configure EA_DB_* to get the con_{GUID} back.";
            }
            return textResult({
              url: response.url,
              status: response.status,
              connector,
              ...createdAs(type),
              ...(lookupNote ? { connectorIdentity: lookupNote } : {}),
              echoedSourceResource: echoedItem(response, config),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_create_connector", error);
          }
        }
      );
    }
  },
  {
    name: "ea_place_on_diagram_raw",
    description: "Does not work on PCS 6.1.165: pu/resource/ refuses ss:linkedresources (Invalid property). Use ea_add_element_to_diagram or ea_add_elements_to_diagram instead; they use the cf/diagramobject/ endpoint, which works.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_place_on_diagram_raw",
        {
          description:
            "Does not work on PCS 6.1.165: pu/resource/ refuses ss:linkedresources, so this PCS version cannot place elements on a diagram this way. Use ea_add_element_to_diagram or ea_add_elements_to_diagram.",
          inputSchema: {
            diagramResourceIdentifier: z
              .string()
              .min(1)
              .describe("Diagram resource identifier (for example dg_...)."),
            elementResourceIdentifiers: z
              .array(z.string().min(1))
              .min(1)
              .describe("Element resource identifiers (for example el_...)."),
            updatePath: z
              .string()
              .optional()
              .describe("Optional update endpoint path. Defaults to /{model}/oslc/am/pu/resource/."),
            startLeft: z.number().int().default(100),
            startTop: z.number().int().default(80),
            boxWidth: z.number().int().positive().default(180),
            boxHeight: z.number().int().positive().default(80),
            gapX: z.number().int().default(40),
            userIdentifier: z
              .string()
              .optional()
              .describe("Optional explicit useridentifier; defaults to current OSLC token when available.")
          }
        },
        async ({
          diagramResourceIdentifier,
          elementResourceIdentifiers,
          updatePath,
          startLeft,
          startTop,
          boxWidth,
          boxHeight,
          gapX,
          userIdentifier
        }) => {
          try {
            const body = buildDiagramPlacementBody({
              diagramResourceIdentifier,
              elementResourceIdentifiers,
              startLeft,
              startTop,
              boxWidth,
              boxHeight,
              gapX,
              userIdentifier: userIdentifier ?? (await client.ensureToken())
            });

            const response = await client.request({
              method: "POST",
              path: updatePath ?? client.getDefaultUpdatePath(),
              body,
              contentType: "application/rdf+xml"
            });

            return textResult({
              url: response.url,
              status: response.status,
              bodySent: body,
              raw: response.data,
              note:
                "Best-effort raw placement. If server ignores coordinates, use EA UI layout or adjust endpoint/payload for your PCS version."
            });
          } catch (error) {
            return errorResult("ea_place_on_diagram_raw", error);
          }
        }
      );
    }
  }, {
    name: "ea_add_element_to_diagram",
    description:
      "Adds ONE existing element to a diagram via OSLC cf/diagramobject/. Returns 409 when the element " +
      "already appears on ANY diagram — not merely on this one (PCS-DIAG-001), which is a PCS limit, not " +
      "a duplicate. The bounds passed here are silently discarded by this PCS: the element lands at 0,0 " +
      "until auto_layout_diagram writes real positions. Prefer ea_add_elements_to_diagram, which places " +
      "many at once and falls back to the db toolset on that 409.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_add_element_to_diagram",
        {
          description:
            "Adds one existing element to a diagram. 409 means the element is already on SOME diagram — " +
            "OSLC allows one diagram object per element. Bounds are discarded by this PCS; run " +
            "auto_layout_diagram afterwards to position anything.",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, for example dg_{GUID}."),
            elementGuid: z.string().min(1).describe("Element identifier, for example el_{GUID}."),
            bounds: z.object({
              left: z.number().int(),
              top: z.number().int(),
              right: z.number().int(),
              bottom: z.number().int()
            }).describe("Pixel bounds of the element on the diagram canvas."),
            style: z.string().optional().describe("Optional EA diagram object style string."),
            suppressDuplicates: z.boolean().default(true).describe("If true, returns success instead of error when element is already on diagram.")
          }
        },
        async ({ diagramGuid, elementGuid, bounds, style, suppressDuplicates }) => {
          try {
            const token = (await client.ensureToken());
            if (!token) throw new Error("Missing token. Run ea_login first.");
            const styleXml = style ? `\n    <ss:style>${xmlEscape(style)}</ss:style>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:diagramobject>
    <ss:diagramidentifier>${xmlEscape(diagramGuid)}</ss:diagramidentifier>
    <ss:resourceidentifier>${xmlEscape(elementGuid)}</ss:resourceidentifier>
    <ss:instanceidentifier>${xmlEscape(elementGuid)}</ss:instanceidentifier>
    <ss:objectidentifier>${xmlEscape(elementGuid)}</ss:objectidentifier>
    <ss:elementresourceidentifier>${xmlEscape(elementGuid)}</ss:elementresourceidentifier>
    <ss:diagramresourceidentifier>${xmlEscape(diagramGuid)}</ss:diagramresourceidentifier>
    <ss:left>${bounds.left}</ss:left>
    <ss:right>${bounds.right}</ss:right>
    <ss:top>${bounds.top}</ss:top>
    <ss:bottom>${bounds.bottom}</ss:bottom>${styleXml}
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>
  </ss:diagramobject>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: `/${client.getModelName() ?? ""}/oslc/am/cf/diagramobject/`,
              body,
              contentType: "application/rdf+xml"
            });
            if (response.status === 409 && suppressDuplicates) {
              return textResult({ status: 409, note: "Element is already on the diagram.", diagramGuid, elementGuid });
            }
            return textResult({ url: response.url, status: response.status, diagramGuid, elementGuid, bounds, raw: response.data });
          } catch (error) {
            return errorResult("ea_add_element_to_diagram", error);
          }
        }
      );
    }
  },
  {
    name: "ea_add_elements_to_diagram",
    description: "Bulk-adds multiple existing elements to a diagram in one call using the OSLC cf/diagramobject/ endpoint. Verified working on PCS 6.1. Each element gets individual bounds (left, top, right, bottom). An element OSLC refuses (409 already on another diagram — PCS-DIAG-001 —, 400/422 e.g. from another package) is placed via the db toolset when configured; forceDb=true places everything through the db toolset and keeps the bounds.",
    toolset: "write",
    isWrite: true,
    register(server, { client, config }) {
      server.registerTool(
        "ea_add_elements_to_diagram",
        {
          description:
            "Bulk-adds existing elements to a diagram via OSLC cf/diagramobject/. Each element gets its own " +
            "bounds, but NOTE: this PCS silently discards create-time bounds — every element lands at 0,0 " +
            "until auto_layout_diagram writes real positions. An element OSLC refuses (409: already on " +
            "ANOTHER diagram, PCS-DIAG-001; 400/422: e.g. it lives in another package) is placed through " +
            "the db toolset instead when EA_DB_* is configured; those rows come back marked via:\"db\". " +
            "forceDb=true skips OSLC and places everything through the db toolset, keeping the bounds. " +
            "Authorisation failures (401/403) are never routed around.",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, for example dg_{GUID}."),
            items: z
              .array(
                z.object({
                  elementGuid: z.string().min(1),
                  bounds: z.object({
                    left: z.number().int(),
                    top: z.number().int(),
                    right: z.number().int(),
                    bottom: z.number().int()
                  }),
                  style: z.string().optional()
                })
              )
              .min(1),
            suppressDuplicates: z.boolean().default(true),
            forceDb: z.boolean().default(false)
              .describe("Place every element through the db toolset (keeps the bounds, works across packages). Needs EA_DB_*.")
          }
        },
        async ({ diagramGuid, items, suppressDuplicates, forceDb }) => {
          try {
            const results: Array<Record<string, unknown>> = [];
            const deferredTo409: Array<{ elementGuid: string; bounds: { left: number; top: number; right: number; bottom: number }; oslcStatus?: number }> = [];
            if (forceDb && !config.db) throw new Error("forceDb needs the db toolset (EA_DB_*).");
            const token = forceDb ? "" : ((await client.ensureToken()) ?? "");
            if (!forceDb && !token) throw new Error("Missing token. Run ea_login first.");
            for (const item of (forceDb ? [] : items)) {
              const { elementGuid, bounds, style } = item;
              const styleXml = style ? `\n    <ss:style>${xmlEscape(style)}</ss:style>` : "";
              const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:diagramobject>
    <ss:diagramidentifier>${xmlEscape(diagramGuid)}</ss:diagramidentifier>
    <ss:resourceidentifier>${xmlEscape(elementGuid)}</ss:resourceidentifier>
    <ss:instanceidentifier>${xmlEscape(elementGuid)}</ss:instanceidentifier>
    <ss:objectidentifier>${xmlEscape(elementGuid)}</ss:objectidentifier>
    <ss:elementresourceidentifier>${xmlEscape(elementGuid)}</ss:elementresourceidentifier>
    <ss:diagramresourceidentifier>${xmlEscape(diagramGuid)}</ss:diagramresourceidentifier>
    <ss:left>${bounds.left}</ss:left>
    <ss:right>${bounds.right}</ss:right>
    <ss:top>${bounds.top}</ss:top>
    <ss:bottom>${bounds.bottom}</ss:bottom>${styleXml}
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>
  </ss:diagramobject>
</rdf:RDF>`;
              const response = await client.request({
                method: "POST",
                path: `/${client.getModelName() ?? ""}/oslc/am/cf/diagramobject/`,
                body,
                contentType: "application/rdf+xml"
              });
              if (response.status === 409 || response.status === 400 || response.status === 422) {
                // PCS rejects ANY element that already has a diagram object somewhere, so a
                // 409 here usually means "shown on another diagram", not "already on this
                // one"; 400/422 covers refusals such as an element from another package.
                // Collect them for the DB fallback below rather than deciding now — only the
                // database can tell the cases apart. 401/403 are NOT deferred: a DB write
                // must never route around an authorisation refusal.
                deferredTo409.push({ elementGuid, bounds, oslcStatus: response.status });
              } else {
                results.push({ elementGuid, status: response.status, bounds });
              }
            }

            if (forceDb) {
              for (const item of items) deferredTo409.push({ elementGuid: item.elementGuid, bounds: item.bounds });
            }

            // ── DB fallback ────────────────────────────────────────────────
            // Deliberately narrow: it runs only for elements OSLC just refused (or all of
            // them with forceDb), and only when the db toolset is configured. See
            // PCS-DIAG-001 in the knowledge base for why OSLC cannot do this at all.
            if (deferredTo409.length > 0) {
              // EA_DB_DATABASE is usually unset — the database is named after the active
              // model, which is what every other DB path in this file resolves to. Passing
              // config.db.database alone silently returned a null client and the fallback
              // never ran.
              const dbDatabase = config.db
                ? (config.db.database || client.getModelName() || undefined)
                : undefined;
              const dbClient = config.db ? createEaDbClient(config.db, dbDatabase) : null;
              if (dbClient) {
                try {
                  const placed = await dbClient.createDiagramObjects(
                    diagramGuid,
                    // db-client speaks width/height; the OSLC tool surface speaks right/bottom.
                    deferredTo409.map(d => ({
                      elementGuid: d.elementGuid,
                      bounds: {
                        left: d.bounds.left, top: d.bounds.top,
                        width: d.bounds.right - d.bounds.left,
                        height: d.bounds.bottom - d.bounds.top
                      }
                    }))
                  );
                  const boundsByGuid = new Map(deferredTo409.map(d => [d.elementGuid, d.bounds]));
                  for (const p of placed) {
                    const oslcStatus = deferredTo409.find(d => d.elementGuid === p.elementGuid)?.oslcStatus;
                    results.push(p.created
                      ? { elementGuid: p.elementGuid, status: 201, bounds: boundsByGuid.get(p.elementGuid), via: "db",
                          ...(oslcStatus ? { oslcStatus } : {}) }
                      : { elementGuid: p.elementGuid, status: oslcStatus ?? 409,
                          note: p.reason === "Already on this diagram"
                            ? "Already on this diagram; nothing changed. Position it with auto_layout_diagram or ea_db_move_diagram_objects."
                            : p.reason ?? "Could not place" });
                  }
                } catch (dbError) {
                  const msg = dbError instanceof Error ? dbError.message : String(dbError);
                  for (const d of deferredTo409) {
                    results.push({ elementGuid: d.elementGuid, status: 409, note: `OSLC 409; DB fallback failed: ${msg}` });
                  }
                } finally {
                  await dbClient.close();
                }
              } else {
                for (const d of deferredTo409) {
                  results.push({
                    elementGuid: d.elementGuid, status: 409,
                    note: suppressDuplicates
                      ? "Already placed on another diagram. OSLC allows one diagram object per element (PCS-DIAG-001); configure EA_DB_* to place it here."
                      : "Already on diagram"
                  });
                }
              }
            }

            // The bounds above are what was asked for. PCS keeps none of them, so say so where the
            // caller reads the result, not only in the tool description: a run that skipped the
            // layout left three diagrams of 0×0 shapes and took them for drawn.
            const placedByOslc = results.some(r => r.status === 201 && r.via !== "db");
            return textResult({
              diagramGuid, results,
              ...(placedByOslc ? { note: "PCS placed the OSLC rows at 0,0 with no size, whatever bounds were sent. " +
                "Run auto_layout_diagram on this diagram before rendering or reviewing it." } : {})
            });
          } catch (error) {
            return errorResult("ea_add_elements_to_diagram", error);
          }
        }
      );
    }
  }, {
    name: "ea_create_resource",
    description: "Low-level raw creation tool — sends custom RDF/XML body to any OSLC creation factory. Use only when higher-level tools (ea_create_element, ea_create_package, ea_create_connector, etc.) do not cover your use case. You must construct the correct RDF body manually.",
    toolset: "raw",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_resource",
        {
          description: "Low-level raw creation — sends custom RDF/XML body to any OSLC creation factory. Use ea_create_element, ea_create_package etc. for standard types.",
          inputSchema: {
            creationFactoryPath: z
              .string()
              .min(1)
              .describe("Creation factory path or absolute URL."),
            body: z.string().min(1).describe("RDF/XML payload. Write {{useridentifier}} where the OSLC token goes (<ss:useridentifier>{{useridentifier}}</ss:useridentifier>) — the server fills in the current one."),
            contentType: z
              .string()
              .default("application/rdf+xml")
              .describe("Payload content type. Defaults to application/rdf+xml.")
          }
        },
        async ({ creationFactoryPath, body, contentType }) => {
          try {
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath,
              body: withToken(body, (await client.ensureToken())),
              contentType
            });
            return textResult(response);
          } catch (error) {
            return errorResult("ea_create_resource", error);
          }
        }
      );
    }
  },
  {
    name: "ea_update_resource",
    description: "Low-level update — sends an RDF/XML body to the EA OSLC update endpoint (pu/resource/), for resource properties OSLC lets you change. PCS has no PUT; this POST-based endpoint is the update.",
    toolset: "raw",
    isWrite: true,
    register(server, { client, config }) {
      server.registerTool(
        "ea_update_resource",
        {
          description: beforeWriteNotice(config.toolsets.has("rules")) + "Low-level update — sends an RDF/XML body to the EA OSLC update endpoint (pu/resource/), for resource properties OSLC lets you change. PCS has no PUT; this POST-based endpoint is the update.",
          inputSchema: {
            updatePath: z
              .string()
              .min(1)
              .optional()
              .describe("EA update endpoint path or absolute URL. Defaults to /{model}/oslc/am/pu/resource/ of the request's model."),
            body: z.string().min(1).describe("RDF/XML payload. POST to updatePath /{model}/oslc/am/pu/resource/ (no id in the path) and name the target in the body: <dcterms:identifier>el_{GUID}</dcterms:identifier>. Write {{useridentifier}} where the OSLC token goes — the server fills it in. Stereotype cannot be updated over OSLC (use ea_db_set_element_properties)."),
            contentType: z
              .string()
              .default("application/rdf+xml")
              .describe("Payload content type. Defaults to application/rdf+xml."),
            ifMatch: z
              .string()
              .optional()
              .describe("Optional ETag value for optimistic concurrency.")
          }
        },
        async ({ updatePath, body, contentType, ifMatch }) => {
          try {
            const headers = ifMatch ? { "If-Match": ifMatch } : undefined;
            const response = await client.request({
              method: "POST",
              path: updatePath ?? client.getDefaultUpdatePath(),
              body: withToken(body, (await client.ensureToken())),
              contentType,
              ...(headers ? { headers } : {})
            });
            return textResult(response);
          } catch (error) {
            return errorResult("ea_update_resource", error);
          }
        }
      );
    }
  },
  {
    name: "ea_delete_resource",
    description: "Permanently deletes an EA resource (package, element, diagram) by its resource path. This operation is irreversible. Always confirm the resource identifier before calling. Supports pk_{GUID}, el_{GUID}, dg_{GUID} and other identifiable resource types.",
    toolset: "raw",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_delete_resource",
        {
          description: "Permanently deletes an EA resource. This is irreversible — confirm the identifier before calling.",
          inputSchema: {
            path: z.string().min(1).describe("Resource path or absolute URL."),
            ifMatch: z
              .string()
              .optional()
              .describe("Optional ETag value for optimistic concurrency.")
          }
        },
        async ({ path, ifMatch }) => {
          try {
            const response = await client.request({
              method: "DELETE",
              path,
              ...(ifMatch ? { headers: { "If-Match": ifMatch } } : {})
            });
            return textResult(response);
          } catch (error) {
            return errorResult("ea_delete_resource", error);
          }
        }
      );
    }
  },
  // ─── READ: linked / nested resources, link types ───────────────────────────

  {
    name: "ea_get_linked_resources",
    description: "Returns all connectors (relationships) of an EA element — both outgoing and incoming. Use this to inspect existing relationships before creating new ones, or to understand how an element is connected to the rest of the model. Returns connector type, direction and linked element identifiers.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool(
        "ea_get_linked_resources",
        {
          description: "Returns all connectors (relationships) of an EA element — both outgoing and incoming. Use this to inspect existing relationships before creating new ones, or to understand how an element is connected to the rest of the model.",
          inputSchema: {
            resourceIdentifier: z
              .string()
              .min(1)
              .describe("Element resource identifier, for example el_{GUID}."),
            path: z
              .string()
              .optional()
              .describe("Optional override path. Defaults to /{model}/oslc/am/linkedresources/{resourceIdentifier}/.")
          }
        },
        async ({ resourceIdentifier, path }) => {
          try {
            const resolvedPath =
              path ?? `/${client.getModelName() ?? ""}/oslc/am/linkedresources/${resourceIdentifier}/`;
            const response = await client.request({ method: "GET", path: resolvedPath });
            return textResult({
              url: response.url,
              status: response.status,
              items: summarizeItemsFromResponse(response, config),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_get_linked_resources", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_nested_resources",
    description: "Returns direct children of a package or element — sub-packages, child elements and diagrams. Use this to traverse the model hierarchy and discover what is inside a package before creating new content or to check existing structure.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool(
        "ea_get_nested_resources",
        {
          description: "Returns direct children of a package or element — sub-packages, child elements and diagrams. Use this to traverse the model hierarchy and discover what is inside a package.",
          inputSchema: {
            resourceIdentifier: z
              .string()
              .min(1)
              .describe("Package or element resource identifier, for example pk_{GUID} or el_{GUID}."),
            path: z
              .string()
              .optional()
              .describe("Optional override path. Defaults to /{model}/oslc/am/nestedresources/{resourceIdentifier}/.")
          }
        },
        async ({ resourceIdentifier, path }) => {
          try {
            const resolvedPath =
              path ?? `/${client.getModelName() ?? ""}/oslc/am/nestedresources/${resourceIdentifier}/`;
            const response = await client.request({ method: "GET", path: resolvedPath });
            return textResult({
              url: response.url,
              status: response.status,
              items: summarizeItemsFromResponse(response, config),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_get_nested_resources", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_resource_shape",
    description:
      "AUTHORITATIVE introspection: returns the OSLC Resource Shape the PCS itself publishes, parsed into " +
      "readable JSON — every property it accepts, whether it is required, whether it is read-only, its " +
      "allowed values and max length. Call this before creating or updating anything whose valid values you " +
      "are unsure of. IMPORTANT: this PCS does NOT reject an invalid dcterms:type — it silently remaps it (a " +
      "diagram created as 'Class' becomes 'Logical'), so HTTP 201 is not proof the value was accepted as " +
      "sent. The shape is the only reliable source. Shapes: 'cfresource' (CREATE an element/package/diagram — " +
      "carries the full list of valid element and diagram types, and is where stereotype is settable), " +
      "'resource' (read/update — stereotype is read-only here), 'linktype', 'cflinktype', 'cfattribute', " +
      "'cfoperation', 'cfoperationparameter', 'cftaggedvalue', 'cftest', 'cfdiscussion', 'cfreply', " +
      "'cfresourceallocation', 'cfchange', 'cfeffort', 'resourcefeatures', 'stereotypename', 'cfstereotypename'.",
    toolset: "discovery",
    isWrite: false,
    register(server, { client }) {
      registerTool(
        server,
        "ea_get_resource_shape",
        {
          description:
            "The OSLC shape for a resource kind, parsed: which properties exist, which are required, which " +
            "are read-only, and the exact allowed values. Check a type or status here before writing it.",
          inputSchema: {
            shape: z
              .string()
              .default("cfresource")
              .describe(
                "Shape name. 'cfresource' = what may be set when CREATING an element, package or diagram " +
                "(includes every valid element and diagram type). 'resource' = what may be read or updated. " +
                "Also: linktype, cflinktype, cfattribute, cfoperation, cfoperationparameter, cftaggedvalue, " +
                "cftest, cfdiscussion, cfreply, cfresourceallocation, cfchange, cfeffort, resourcefeatures, " +
                "stereotypename, cfstereotypename."
              ),
            includeAllowedValues: z
              .boolean()
              .optional()
              .describe("Include each property's allowed-value list. Default true — usually the reason to call this.")
          }
        },
        async ({ shape, includeAllowedValues }) => {
          try {
            const model = client.getModelName() ?? "";
            const response = await client.request({
              method: "GET",
              path: `/${model}/oslc/am/rs/${encodeURIComponent(shape)}/`,
              headers: { Accept: "application/rdf+xml" }
            });
            const xml = typeof response.data === "string" ? response.data : String(response.data ?? "");
            if (response.status < 200 || response.status >= 300) {
              return textResult({ shape, status: response.status, error: xml.slice(0, 400) });
            }

            // Parsed rather than handed over as 20 kB of RDF: the useful part is a dozen
            // fields per property, and an agent should not have to parse XML to learn them.
            // Same parser as the knowledge-base snapshot (scripts/sync-oslc-api.mjs).
            const parsed = parseShape(shape, xml);
            const props = includeAllowedValues !== false
              ? parsed.properties
              : parsed.properties.map(({ allowedValues: _v, allowedValueSets: _s, ...rest }) => rest);

            return textResult({
              shape,
              title: parsed.title,
              propertyCount: props.length,
              writable: props.filter(p => !p.readOnly).map(p => p.name),
              readOnly: props.filter(p => p.readOnly).map(p => p.name),
              properties: props,
              note:
                "HTTP 201 does not prove a value was accepted as sent — this PCS silently remaps an invalid " +
                "dcterms:type. Check allowedValues here first."
            });
          } catch (error) {
            return errorResult("ea_get_resource_shape", error);
          }
        }
      );
    }
  },
  {
    name: "ea_get_element_features",
    description:
      "Returns ALL features of one element — its attributes and operations together — in a single call via " +
      "the OSLC features/ endpoint. Use instead of calling ea_get_element_attributes and " +
      "ea_get_element_operations separately when you want an element's whole interface at once, for example " +
      "when READING an existing model rather than building one.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      registerTool(
        server,
        "ea_get_element_features",
        {
          description:
            "All features (attributes plus operations) of an element in one call, from the OSLC features/ endpoint.",
          inputSchema: {
            elementIdentifier: z
              .string()
              .min(1)
              .describe("Element identifier, e.g. el_{GUID}. Packages and diagrams carry no features.")
          }
        },
        async ({ elementIdentifier }) => {
          try {
            const model = client.getModelName() ?? "";
            const response = await client.request({
              method: "GET",
              path: `/${model}/oslc/am/features/${elementIdentifier}/`,
              headers: { Accept: "application/rdf+xml" }
            });
            const items = summarizeItemsFromResponse(response, config);
            return textResult({
              elementIdentifier,
              status: response.status,
              count: items.length,
              features: items,
              ...(items.length === 0
                ? { note: "No features — the element carries no attributes or operations. Not an error." }
                : {})
            });
          } catch (error) {
            return errorResult("ea_get_element_features", error);
          }
        }
      );
    }
  },
  {
    name: "ea_list_link_types",
    description: "Returns all connector types supported by this EA PCS instance. Use this to verify which connector types are available before calling ea_create_connector. The list is authoritative — only types returned here can be used as connectorType.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool(
        "ea_list_link_types",
        {
          description: "Returns all connector types supported by this EA PCS instance. Use to verify available connector types before calling ea_create_connector.",
          inputSchema: {
            path: z
              .string()
              .optional()
              .describe("Optional override path. Defaults to /{model}/oslc/am/lt/.")
          }
        },
        async ({ path }) => {
          try {
            const resolvedPath = path ?? `/${client.getModelName() ?? ""}/oslc/am/lt/`;
            const response = await client.request({ method: "GET", path: resolvedPath });
            return textResult({
              url: response.url,
              status: response.status,
              items: summarizeItemsFromResponse(response, config),
              raw: response.data
            });
          } catch (error) {
            return errorResult("ea_list_link_types", error);
          }
        }
      );
    }
  },

  // ─── READ: sub-resource endpoints ────────────────────────────────────────

  {
    name: "ea_get_element_attributes",
    description: "Returns all attributes of an EA element (at_{GUID} identifiers). Use after ea_create_attribute to verify it was created, or before adding tagged values to a specific attribute. Returns attribute name, type, scope and default value.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_element_attributes", {
        description: "Returns all attributes of an EA element. Use to verify attribute creation or get at_{GUID} identifiers for tagged value operations.",
        inputSchema: {
          elementResourceIdentifier: z.string().min(1).describe("Element identifier (el_{GUID}).")
        }
      }, async ({ elementResourceIdentifier }) => {
        try {
          const path = `/${client.getModelName() ?? ""}/oslc/am/attributes/${elementResourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_element_attributes", error); }
      });
    }
  },
  {
    name: "ea_get_element_operations",
    description: "Returns all operations (methods) of an EA element (op_{GUID} identifiers). Use after ea_create_operation to verify it was created, or to get op_{GUID} needed for ea_create_operation_parameter.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_element_operations", {
        description: "Returns all operations of an EA element. Use to get op_{GUID} identifiers needed for ea_create_operation_parameter.",
        inputSchema: {
          elementResourceIdentifier: z.string().min(1).describe("Element identifier (el_{GUID}).")
        }
      }, async ({ elementResourceIdentifier }) => {
        try {
          const path = `/${client.getModelName() ?? ""}/oslc/am/operations/${elementResourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_element_operations", error); }
      });
    }
  },
  {
    name: "ea_get_tagged_values",
    description: "Returns all tagged values on a package, element, attribute (at_{GUID}) or operation (op_{GUID}). Tagged values store custom metadata — version, status, domain-specific properties. Use to inspect existing tags before adding new ones.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_tagged_values", {
        description: "Returns all tagged values on a package, element, attribute or operation. Tagged values store custom metadata — version, status, domain properties.",
        inputSchema: {
          resourceIdentifier: z.string().min(1).describe("Resource identifier (pk_..., el_..., at_..., op_...).")
        }
      }, async ({ resourceIdentifier }) => {
        try {
          const path = `/${client.getModelName() ?? ""}/oslc/am/taggedvalues/${resourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_tagged_values", error); }
      });
    }
  },
  {
    name: "ea_get_tests",
    description: "Returns all test items on a package or element. Tests track unit/integration/acceptance test coverage in the EA model. Use to inspect test status before adding new tests or updating existing ones.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_tests", {
        description: "Returns all test items on a package or element — unit, integration, acceptance tests with status and run history.",
        inputSchema: {
          resourceIdentifier: z.string().min(1).describe("Resource identifier (pk_... or el_...).")
        }
      }, async ({ resourceIdentifier }) => {
        try {
          const path = `/${client.getModelName() ?? ""}/oslc/am/tests/${resourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_tests", error); }
      });
    }
  },
  {
    name: "ea_get_discussions",
    description: "Returns all review discussions and comments on a package, element or diagram. Use to read existing review feedback before adding a reply (ea_create_discussion_reply) or to check discussion status.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_discussions", {
        description: "Returns all review discussions and comments on a package, element or diagram. Use to read feedback before adding a reply.",
        inputSchema: {
          resourceIdentifier: z.string().min(1).describe("Resource identifier (pk_..., el_..., dg_...).")
        }
      }, async ({ resourceIdentifier }) => {
        try {
          const path = `/${client.getModelName() ?? ""}/oslc/am/discussions/${resourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_discussions", error); }
      });
    }
  },
  {
    name: "ea_get_resource_allocations",
    description: "Returns all resource allocations on a package or element — who is assigned, role, time estimates and completion percentage. Use for project planning and capacity tracking.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_resource_allocations", {
        description: "Returns all resource allocations on a package or element — who is assigned, role, time estimates and completion percentage.",
        inputSchema: {
          resourceIdentifier: z.string().min(1).describe("Resource identifier (pk_... or el_...).")
        }
      }, async ({ resourceIdentifier }) => {
        try {
          const path = `/${client.getModelName() ?? ""}/oslc/am/resourceallocations/${resourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_resource_allocations", error); }
      });
    }
  },
  {
    name: "ea_get_maintenance_items",
    description: "Returns maintenance items of a package or element. Filter by itemType: 'changes', 'defects', 'issues', 'tasks', 'events', 'decisions', 'documents', 'features'. Use for change management and issue tracking in the EA model.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_maintenance_items", {
        description: "Returns maintenance items (changes, defects, issues, tasks, events, decisions, features) of a package or element. Use itemType to filter by specific type.",
        inputSchema: {
          resourceIdentifier: z.string().min(1).describe("Resource identifier (pk_... or el_...)."),
          itemType: z.enum(["changes", "defects", "issues", "tasks", "events", "decisions", "documents", "features"]).optional().describe("Filter by item type. If omitted, returns all change items.")
        }
      }, async ({ resourceIdentifier, itemType }) => {
        try {
          const endpoint = itemType ?? "changes";
          const path = `/${client.getModelName() ?? ""}/oslc/am/${endpoint}/${resourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_maintenance_items", error); }
      });
    }
  },
  {
    name: "ea_get_project_management_items",
    description: "Returns project management items of a package or element. Filter by itemType: 'efforts' (time estimates per person), 'risks' (risk register), 'metrics' (quality measurements). Use for project tracking and reporting.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool("ea_get_project_management_items", {
        description: "Returns project management items (Effort/Risk/Metric) of a package or element. Filter by itemType: efforts, risks, metrics.",
        inputSchema: {
          resourceIdentifier: z.string().min(1).describe("Resource identifier (pk_... or el_...)."),
          itemType: z.enum(["efforts", "risks", "metrics"]).optional().describe("Filter by type. Defaults to efforts.")
        }
      }, async ({ resourceIdentifier, itemType }) => {
        try {
          const endpoint = itemType ?? "efforts";
          const path = `/${client.getModelName() ?? ""}/oslc/am/${endpoint}/${resourceIdentifier}/`;
          const response = await client.request({ method: "GET", path });
          return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
        } catch (error) { return errorResult("ea_get_project_management_items", error); }
      });
    }
  },

  // ─── WRITE: tagged value ─────────────────────────────────────────────────

  {
    name: "ea_create_tagged_value",
    description: "Adds a custom metadata tag to a package, element, attribute (at_{GUID}) or operation (op_{GUID}). Tagged values extend EA elements with domain-specific properties — e.g. 'version=1.0', 'owner=TeamA', 'status=Approved'. Use ea_get_tagged_values first to avoid duplicates (set allowDuplicates=false).",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_tagged_value",
        {
          description: "Adds a custom metadata tag to a package, element, attribute or operation. Returns tv_{GUID} identifier of the created tagged value.",
          inputSchema: {
            creationFactoryPath: z
              .string()
              .optional()
              .describe("Optional override. Defaults to /{model}/oslc/am/cf/taggedvalue/."),
            resourceIdentifier: z
              .string()
              .min(1)
              .describe("Parent resource identifier (pk_..., el_..., attribute or operation identifier)."),
            name: z.string().min(1).describe("Tagged value name."),
            value: z.string().optional().describe("Tagged value value."),
            description: z.string().optional().describe("Optional description."),
            allowDuplicates: z.boolean().optional().default(false).describe("Allow duplicate tag names. Defaults to false."),
            userIdentifier: z
              .string()
              .optional()
              .describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, resourceIdentifier, name, value, description, allowDuplicates, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) {
              throw new Error("Missing useridentifier token. Run ea_login first.");
            }
            const valueXml = value !== undefined ? `\n    <ss:value>${xmlEscape(value)}</ss:value>` : "";
            const descXml = description ? `\n    <dcterms:description>${xmlEscape(description)}</dcterms:description>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:taggedvalue>
    <dcterms:title>${xmlEscape(name)}</dcterms:title>
    <ss:resourceidentifier>${xmlEscape(resourceIdentifier)}</ss:resourceidentifier>
    <ss:allowduplicates>${allowDuplicates ? "true" : "false"}</ss:allowduplicates>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${valueXml}${descXml}
  </ss:taggedvalue>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? client.getDefaultTaggedValueCreationPath(),
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, identifier: createdFeatureId(response.data, "tv"), raw: response.data });
          } catch (error) {
            return errorResult("ea_create_tagged_value", error);
          }
        }
      );
    }
  },

  // ─── WRITE: attribute / operation / operation parameter ──────────────────

  {
    name: "ea_create_attribute",
    description: "Adds an attribute (property/field) to an EA element. Use for Class attributes (e.g. orderId: String), Entity columns, or Component properties. Requires elementResourceIdentifier (el_{GUID}). Returns at_{GUID} which can be used as parent for ea_create_tagged_value.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_attribute",
        {
          description: "Adds an attribute (property/field) to an EA element. Returns at_{GUID} identifier. Use ea_get_element_attributes to verify creation.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/attribute/."),
            elementResourceIdentifier: z.string().min(1).describe("Parent element identifier (el_...)."),
            name: z.string().min(1).describe("Attribute name."),
            classifierName: z.string().optional().describe("Type name, for example String, Integer."),
            classifierResourceIdentifier: z.string().optional().describe("Type resource identifier if it is a known EA element."),
            defaultValue: z.string().optional().describe("Default value."),
            stereotype: z.string().optional().describe("Stereotype."),
            scope: z.string().optional().describe("Visibility scope: Public, Private, Protected, Package."),
            description: z.string().optional().describe("Attribute notes/description."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, elementResourceIdentifier, name, classifierName, classifierResourceIdentifier, defaultValue, stereotype, scope, description, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const classifierNameXml = classifierName ? `\n    <ss:classifiername>${xmlEscape(classifierName)}</ss:classifiername>` : "";
            const classifierIdXml = classifierResourceIdentifier ? `\n    <ss:classifierresourceidentifier>${xmlEscape(classifierResourceIdentifier)}</ss:classifierresourceidentifier>` : "";
            const defaultXml = defaultValue !== undefined ? `\n    <ss:defaultvalue>${xmlEscape(defaultValue)}</ss:defaultvalue>` : "";
            const stereoXml = stereotype ? `\n    <ss:stereotype>${xmlEscape(stereotype)}</ss:stereotype>` : "";
            const scopeXml = scope ? `\n    <ss:scope>${xmlEscape(scope)}</ss:scope>` : "";
            const descXml = description ? `\n    <dcterms:description>${xmlEscape(description)}</dcterms:description>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:attribute>
    <dcterms:title>${xmlEscape(name)}</dcterms:title>
    <ss:resourceidentifier>${xmlEscape(elementResourceIdentifier)}</ss:resourceidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${classifierNameXml}${classifierIdXml}${defaultXml}${stereoXml}${scopeXml}${descXml}
  </ss:attribute>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/attribute/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, identifier: createdFeatureId(response.data, "at"), raw: response.data });
          } catch (error) {
            return errorResult("ea_create_attribute", error);
          }
        }
      );
    }
  },
  {
    name: "ea_create_operation",
    description: "Adds an operation (method/function) to an EA element. Use for Class methods, Interface operations, or Component services. After creation use ea_get_element_operations to get the op_{GUID} identifier, then ea_create_operation_parameter to add parameters.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_operation",
        {
          description: "Adds an operation (method) to an EA element. Returns op_{GUID} identifier. Use ea_create_operation_parameter to add parameters to it.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/operation/."),
            elementResourceIdentifier: z.string().min(1).describe("Parent element identifier (el_...)."),
            name: z.string().min(1).describe("Operation name."),
            classifierName: z.string().optional().describe("Return type name, for example void, String."),
            classifierResourceIdentifier: z.string().optional().describe("Return type resource identifier if it is a known EA element."),
            stereotype: z.string().optional().describe("Stereotype."),
            scope: z.string().optional().describe("Visibility: Public, Private, Protected, Package."),
            concurrency: z.string().optional().describe("Concurrency: Sequential, Guarded, Concurrent."),
            description: z.string().optional().describe("Operation notes/description."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, elementResourceIdentifier, name, classifierName, classifierResourceIdentifier, stereotype, scope, concurrency, description, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const classifierNameXml = classifierName ? `\n    <ss:classifiername>${xmlEscape(classifierName)}</ss:classifiername>` : "";
            const classifierIdXml = classifierResourceIdentifier ? `\n    <ss:classifierresourceidentifier>${xmlEscape(classifierResourceIdentifier)}</ss:classifierresourceidentifier>` : "";
            const stereoXml = stereotype ? `\n    <ss:stereotype>${xmlEscape(stereotype)}</ss:stereotype>` : "";
            const scopeXml = scope ? `\n    <ss:scope>${xmlEscape(scope)}</ss:scope>` : "";
            const concurrencyXml = concurrency ? `\n    <ss:concurrency>${xmlEscape(concurrency)}</ss:concurrency>` : "";
            const descXml = description ? `\n    <dcterms:description>${xmlEscape(description)}</dcterms:description>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:operation>
    <dcterms:title>${xmlEscape(name)}</dcterms:title>
    <ss:resourceidentifier>${xmlEscape(elementResourceIdentifier)}</ss:resourceidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${classifierNameXml}${classifierIdXml}${stereoXml}${scopeXml}${concurrencyXml}${descXml}
  </ss:operation>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/operation/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, identifier: createdFeatureId(response.data, "op"), raw: response.data });
          } catch (error) {
            return errorResult("ea_create_operation", error);
          }
        }
      );
    }
  },
  {
    name: "ea_create_operation_parameter",
    description: "Adds a parameter to an existing operation. Requires operationResourceIdentifier (op_{GUID}) — get it from ea_get_element_operations. Use position (0-based) to control parameter order. classifierName is required (defaults to 'String' if omitted).",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_operation_parameter",
        {
          description: "Adds a parameter to an existing operation. Requires op_{GUID} from ea_get_element_operations. classifierName defaults to String.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/operationparameter/."),
            operationResourceIdentifier: z.string().min(1).describe("Parent operation resource identifier (op_...)."),
            name: z.string().min(1).describe("Parameter name."),
            classifierName: z.string().optional().describe("Parameter type name, for example String, Integer."),
            classifierResourceIdentifier: z.string().optional().describe("Parameter type resource identifier."),
            defaultValue: z.string().optional().describe("Default value."),
            paramDirection: z.string().optional().describe("Direction: in, out, inout, return."),
            position: z.number().int().optional().describe("Parameter position (0-based)."),
            fixedValue: z.string().optional().describe("Fixed value."),
            description: z.string().optional().describe("Parameter notes."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, operationResourceIdentifier, name, classifierName, classifierResourceIdentifier, defaultValue, paramDirection, position, fixedValue, description, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const classifierNameXml = classifierName ? `\n    <ss:classifiername>${xmlEscape(classifierName)}</ss:classifiername>` : "";
            const classifierIdXml = classifierResourceIdentifier ? `\n    <ss:classifierresourceidentifier>${xmlEscape(classifierResourceIdentifier)}</ss:classifierresourceidentifier>` : "";
            const defaultXml = defaultValue !== undefined ? `\n    <ss:defaultvalue>${xmlEscape(defaultValue)}</ss:defaultvalue>` : "";
            const dirXml = paramDirection ? `\n    <ss:paramdirection>${xmlEscape(paramDirection)}</ss:paramdirection>` : "";
            const posXml = position !== undefined ? `\n    <ss:position>${position}</ss:position>` : "";
            const fixedXml = fixedValue !== undefined ? `\n    <ss:fixedvalue>${xmlEscape(fixedValue)}</ss:fixedvalue>` : "";
            const descXml = description ? `\n    <dcterms:description>${xmlEscape(description)}</dcterms:description>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:parameter>
    <dcterms:title>${xmlEscape(name)}</dcterms:title>
    <ss:classifiername>${xmlEscape(classifierName ?? "String")}</ss:classifiername>
    <ss:operationidentifier>${xmlEscape(operationResourceIdentifier)}</ss:operationidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${classifierIdXml}${defaultXml}${dirXml}${posXml}${fixedXml}${descXml}
  </ss:parameter>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/operationparameter/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, identifier: createdFeatureId(response.data, "pr"), raw: response.data });
          } catch (error) {
            return errorResult("ea_create_operation_parameter", error);
          }
        }
      );
    }
  },

  // ─── WRITE: discussion / reply ────────────────────────────────────────────

  {
    name: "ea_create_discussion",
    description: "Adds a review comment or discussion thread to a package, element or diagram. Useful for documenting design decisions, open questions or review findings. Creator, status (Open/Closed) and priority (High/Medium/Low) are required by the PCS API.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_discussion",
        {
          description: "Adds a review comment or discussion thread. creator, status and priority are required fields. Use ea_get_discussions to get discussionIdentifier for replies.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/discussion/."),
            resourceIdentifier: z.string().min(1).describe("Parent resource identifier (pk_..., el_..., dg_...)."),
            description: z.string().min(1).describe("Discussion body text."),
            status: z.enum(["Open", "Alert", "Error", "Accept", "Reject", "Deferred", "Closed"]).optional().describe("Default Open."),
            priority: z.enum(["High", "Medium", "Low", "None"]).optional().describe("Default Medium."),
            creator: z.string().min(1).optional().describe("Author's EA display name (sent as dcterms:creator/foaf:Person, see ea_get_resource_shape('cfdiscussion')). Defaults to the logged-in user."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, resourceIdentifier, description, status, priority, creator, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const who = (explicit: string | undefined, field: string): string => {
              const name = explicit ?? client.getUserFullName();
              if (!name) throw new Error(`${field} is required: pass it, or run ea_login so the server knows your display name.`);
              return name;
            };

            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#" xmlns:foaf="http://xmlns.com/foaf/0.1/">
  <ss:discussion>
    <dcterms:description>${xmlEscape(description)}</dcterms:description>
    <dcterms:creator><foaf:Person><foaf:name>${xmlEscape(who(creator, "creator"))}</foaf:name></foaf:Person></dcterms:creator>
    <ss:status>${xmlEscape(status ?? "Open")}</ss:status>
    <ss:priority>${xmlEscape(priority ?? "Medium")}</ss:priority>
    <ss:resourceidentifier>${xmlEscape(resourceIdentifier)}</ss:resourceidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>
  </ss:discussion>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/discussion/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, raw: response.data });
          } catch (error) {
            return errorResult("ea_create_discussion", error);
          }
        }
      );
    }
  },
  {
    name: "ea_create_discussion_reply",
    description: "Adds a reply to an existing discussion thread. First call ea_get_discussions to find the discussionIdentifier (discussion GUID). Both resourceIdentifier (parent element/package) and discussionIdentifier are required.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_discussion_reply",
        {
          description: "Adds a reply to an existing discussion thread. Use ea_get_discussions first to get the discussionIdentifier.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/reply/."),
            resourceIdentifier: z.string().min(1).describe("Parent resource identifier (pk_..., el_...)."),
            discussionIdentifier: z.string().min(1).describe("Discussion identifier to reply to (discussion GUID or id)."),
            description: z.string().min(1).describe("Reply body text."),
            creator: z.string().min(1).optional().describe("Author's EA display name. Defaults to the logged-in user."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, resourceIdentifier, discussionIdentifier, description, creator, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const who = (explicit: string | undefined, field: string): string => {
              const name = explicit ?? client.getUserFullName();
              if (!name) throw new Error(`${field} is required: pass it, or run ea_login so the server knows your display name.`);
              return name;
            };

            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#" xmlns:foaf="http://xmlns.com/foaf/0.1/">
  <ss:reply>
    <dcterms:description>${xmlEscape(description)}</dcterms:description>
    <ss:resourceidentifier>${xmlEscape(resourceIdentifier)}</ss:resourceidentifier>
    <ss:discussionidentifier>${xmlEscape(discussionIdentifier)}</ss:discussionidentifier>
    <dcterms:creator><foaf:Person><foaf:name>${xmlEscape(who(creator, "creator"))}</foaf:name></foaf:Person></dcterms:creator>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>
  </ss:reply>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/reply/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, raw: response.data });
          } catch (error) {
            return errorResult("ea_create_discussion_reply", error);
          }
        }
      );
    }
  },

  // ─── WRITE: test ─────────────────────────────────────────────────────────

  {
    name: "ea_create_test",
    description: "Creates a test record on a package or element to track test coverage. Fields dcterms:type (e.g. Unit, Integration, System, Acceptance), classtype, status (Not Run/Pass/Fail/Deferred), lastrun and runby are all required by the PCS API.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_test",
        {
          description: "Creates a test record (Unit/Integration/System/Acceptance) on a package or element. testType, classType, status, runBy are required by PCS API.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/test/."),
            resourceIdentifier: z.string().min(1).describe("Parent resource identifier (pk_... or el_...)."),
            name: z.string().min(1).describe("Test name."),
            testType: z.enum(["Standard", "Regression", "Load"]).optional().describe("Test type. Default Standard."),
            classType: z.enum(["Unit", "Integration", "System", "Acceptance", "Scenario", "Inspection"]).optional().describe("Test class. Default Unit."),
            status: z.enum(["Not Run", "Pass", "Fail", "Deferred", "Cancelled"]).optional().describe("Default Not Run."),
            lastRun: z.string().optional().describe("Last run date, YYYY-MM-DD. PCS requires it; defaults to today."),
            runBy: z.string().optional().describe("EA display name of who runs the test. Defaults to the logged-in user."),
            checkedBy: z.string().optional().describe("EA display name of who checks the test."),
            description: z.string().optional().describe("Test description/steps."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, resourceIdentifier, name, testType, classType, status, lastRun, runBy, checkedBy, description, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const who = (explicit: string | undefined, field: string): string => {
              const name = explicit ?? client.getUserFullName();
              if (!name) throw new Error(`${field} is required: pass it, or run ea_login so the server knows your display name.`);
              return name;
            };

            const typeXml = testType ? `\n    <ss:type>${xmlEscape(testType)}</ss:type>` : "";
            const classTypeXml = classType ? `\n    <ss:classtype>${xmlEscape(classType)}</ss:classtype>` : "";
            const statusXml = status ? `\n    <ss:status>${xmlEscape(status)}</ss:status>` : "";
            const runByXml = runBy ? `\n    <ss:runby>${xmlEscape(runBy)}</ss:runby>` : "";
            const checkedByXml = checkedBy ? `\n    <ss:checkedby>${xmlEscape(checkedBy)}</ss:checkedby>` : "";
            const descXml = description ? `\n    <dcterms:description>${xmlEscape(description)}</dcterms:description>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:test>
    <dcterms:title>${xmlEscape(name)}</dcterms:title>
    <dcterms:type>${xmlEscape(testType ?? "Standard")}</dcterms:type>
    <ss:classtype>${xmlEscape(classType ?? "Unit")}</ss:classtype>
    <ss:status>${xmlEscape(status ?? "Not Run")}</ss:status>
    <ss:lastrun>${xmlEscape(lastRun ?? new Date().toISOString().split("T")[0]!)}</ss:lastrun>
    <ss:runby>${xmlEscape(who(runBy, "runBy"))}</ss:runby>
    <ss:resourceidentifier>${xmlEscape(resourceIdentifier)}</ss:resourceidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${checkedByXml}${descXml}
  </ss:test>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/test/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, raw: response.data });
          } catch (error) {
            return errorResult("ea_create_test", error);
          }
        }
      );
    }
  },

  // ─── WRITE: resource allocation ──────────────────────────────────────────

  {
    name: "ea_create_resource_allocation",
    description: "Assigns a person or role to a package or element with time and completion tracking. Use for project planning — track who works on what, how many hours are allocated vs expended. resourceName is the person/role name, resourceIdentifier is the parent pk_/el_.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_resource_allocation",
        {
          description: "Assigns a person or role to a package or element with time and completion tracking. resourceName, role, startDate and endDate are required: PCS refuses an allocation without any of them (its identifier is element + role + name).",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/resourceallocation/."),
            resourceIdentifier: z.string().min(1).describe("Parent resource identifier (pk_... or el_...)."),
            resourceName: z.string().min(1).describe("Name of the allocated resource (person/role)."),
            role: z.string().min(1).describe("Role of the resource, e.g. 'Business Analyst'. Required by PCS."),
            startDate: z.string().min(1).describe("Start date (ISO 8601, e.g. 2026-01-01). Required by PCS."),
            endDate: z.string().min(1).describe("End date (ISO 8601). Required by PCS."),
            percentageComplete: z.number().int().min(0).max(100).optional().describe("Percentage complete (0-100)."),
            expectedTime: z.number().optional().describe("Expected time in hours."),
            allocatedTime: z.number().optional().describe("Allocated time in hours."),
            expendedTime: z.number().optional().describe("Expended time in hours."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, resourceIdentifier, resourceName, role, startDate, endDate, percentageComplete, expectedTime, allocatedTime, expendedTime, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const roleXml = `\n    <ss:role>${xmlEscape(role)}</ss:role>`;
            const startXml = startDate ? `\n    <ss:startdate>${xmlEscape(startDate)}</ss:startdate>` : "";
            const endXml = endDate ? `\n    <ss:enddate>${xmlEscape(endDate)}</ss:enddate>` : "";
            const pctXml = percentageComplete !== undefined ? `\n    <ss:percentagecomplete>${percentageComplete}</ss:percentagecomplete>` : "";
            const expXml = expectedTime !== undefined ? `\n    <ss:expectedtime>${expectedTime}</ss:expectedtime>` : "";
            const allocXml = allocatedTime !== undefined ? `\n    <ss:allocatedtime>${allocatedTime}</ss:allocatedtime>` : "";
            const expendXml = expendedTime !== undefined ? `\n    <ss:expendedtime>${expendedTime}</ss:expendedtime>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:resourceallocation>
    <ss:resourcename>${xmlEscape(resourceName)}</ss:resourcename>
    <ss:resourceidentifier>${xmlEscape(resourceIdentifier)}</ss:resourceidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${roleXml}${startXml}${endXml}${pctXml}${expXml}${allocXml}${expendXml}
  </ss:resourceallocation>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/resourceallocation/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, raw: response.data });
          } catch (error) {
            return errorResult("ea_create_resource_allocation", error);
          }
        }
      );
    }
  },

  // ─── WRITE: maintenance items (Change/Defect/Issue/Task/Event/Decision/Document/Feature) ───

  {
    name: "ea_create_maintenance_item",
    description: "Creates a change management item on a package or element. itemType determines the root element type: Change, Defect, Issue, Task, Event, Decision, Document, Feature. Fields requestedBy, requestedOn, status and priority are required. Use for tracking changes, bugs and decisions in the model.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_maintenance_item",
        {
          description: "Creates a change management item (Change/Defect/Issue/Task/Event/Decision/Document/Feature). requestedBy, requestedOn, status and priority are required by PCS API.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/maintenanceitem/."),
            resourceIdentifier: z.string().min(1).describe("Parent resource identifier (pk_... or el_...)."),
            name: z.string().min(1).describe("Item name/title."),
            itemType: z
              .enum(["Change", "Defect", "Issue", "Task", "Event", "Decision", "Document", "Feature"])
              .default("Issue")
              .describe("Maintenance item type."),
            requestedBy: z.string().optional().describe("EA display name of who requested it. Defaults to the logged-in user."),
            completedBy: z.string().optional().describe("Who completed this item."),
            requestedOn: z.string().optional().describe("Request date (ISO 8601)."),
            completedOn: z.string().optional().describe("Completion date (ISO 8601)."),
            status: z.string().optional().describe("Default New. For a Change: Active, Complete, Deferred, New, Paused, Proving, Rejected, Verified — other item types: see ea_get_resource_shape('cf<type>')."),
            priority: z.enum(["High", "Medium", "Low"]).optional().describe("Default Medium."),
            version: z.string().optional().describe("Version."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, resourceIdentifier, name, itemType, requestedBy, completedBy, requestedOn, completedOn, status, priority, version, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            const who = (explicit: string | undefined, field: string): string => {
              const name = explicit ?? client.getUserFullName();
              if (!name) throw new Error(`${field} is required: pass it, or run ea_login so the server knows your display name.`);
              return name;
            };

            const reqByXml = requestedBy ? `\n    <ss:requestedby>${xmlEscape(requestedBy)}</ss:requestedby>` : "";
            const cmpByXml = completedBy ? `\n    <ss:completedby>${xmlEscape(completedBy)}</ss:completedby>` : "";
            const reqOnXml = requestedOn ? `\n    <ss:requestedon>${xmlEscape(requestedOn)}</ss:requestedon>` : "";
            const cmpOnXml = completedOn ? `\n    <ss:completedon>${xmlEscape(completedOn)}</ss:completedon>` : "";
            const statusXml = status ? `\n    <ss:status>${xmlEscape(status)}</ss:status>` : "";
            const priorityXml = priority ? `\n    <ss:priority>${xmlEscape(priority)}</ss:priority>` : "";
            const versionXml = version ? `\n    <ss:version>${xmlEscape(version)}</ss:version>` : "";
            // Root element must match item type in lowercase (ss:issue, ss:change, ss:defect, etc.)
            const rootTag = itemType.toLowerCase();
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:${rootTag}>
    <dcterms:title>${xmlEscape(name)}</dcterms:title>
    <ss:requestedby>${xmlEscape(who(requestedBy, "requestedBy"))}</ss:requestedby>
    <ss:requestedon>${xmlEscape(requestedOn ?? new Date().toISOString().split("T")[0]!)}</ss:requestedon>
    <ss:status>${xmlEscape(status ?? "New")}</ss:status>
    <ss:priority>${xmlEscape(priority ?? "Medium")}</ss:priority>
    <ss:resourceidentifier>${xmlEscape(resourceIdentifier)}</ss:resourceidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${cmpByXml}${cmpOnXml}${versionXml}
  </ss:${rootTag}>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/maintenanceitem/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, raw: response.data });
          } catch (error) {
            return errorResult("ea_create_maintenance_item", error);
          }
        }
      );
    }
  },

  // ─── WRITE: project management items (Effort/Risk/Metric) ────────────────

  {
    name: "ea_create_project_management_item",
    description: "Creates a project management item on a package or element. itemType: Effort (time tracking per person), Risk (risk register entry), Metric (quality measurement). Use for tracking estimated vs actual effort and identifying project risks.",
    toolset: "write",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_create_project_management_item",
        {
          description: "Creates a project management item (Effort/Risk/Metric) on a package or element. Use Effort for time tracking, Risk for risk register, Metric for quality measurements.",
          inputSchema: {
            creationFactoryPath: z.string().optional().describe("Optional override. Defaults to /{model}/oslc/am/cf/projectmanagementitem/."),
            resourceIdentifier: z.string().min(1).describe("Parent resource identifier (pk_... or el_...)."),
            name: z.string().min(1).describe("Item name/title."),
            itemType: z
              .enum(["Effort", "Risk", "Metric"])
              .default("Effort")
              .describe("Project management item type."),
            pmType: z.string().optional().describe("Category within the item type (dcterms:type), e.g. 'Technical'. Defaults to the item type."),
            time: z.number().optional().describe("Time in hours (Effort)."),
            weight: z.string().optional().describe("Weight (Risk, Metric). PCS requires it; default 1."),
            description: z.string().optional().describe("Description/notes."),
            resourceIdentifierRef: z.string().optional().describe("Resource identifier reference (for Effort — links to a resource/person)."),
            userIdentifier: z.string().optional().describe("Optional explicit useridentifier; defaults to current OSLC token.")
          }
        },
        async ({ creationFactoryPath, resourceIdentifier, name, itemType, pmType, time, weight, description, resourceIdentifierRef, userIdentifier }) => {
          try {
            const token = userIdentifier ?? (await client.ensureToken());
            if (!token) throw new Error("Missing useridentifier token. Run ea_login first.");
            // The root element names the kind (ss:effort / ss:risk / ss:metric) — it was
            // hard-coded to ss:effort, so a Risk came back as an Effort (measured live).
            const rootTag = itemType.toLowerCase();
            const timeXml = itemType === "Effort" ? `\n    <ss:time>${time ?? 0}</ss:time>` : "";
            const weightXml = itemType !== "Effort" ? `\n    <ss:weight>${xmlEscape(weight ?? "1")}</ss:weight>` : "";
            const descXml = description ? `\n    <dcterms:description>${xmlEscape(description)}</dcterms:description>` : "";
            const resIdXml = resourceIdentifierRef ? `\n    <ss:resourceidentifier>${xmlEscape(resourceIdentifierRef)}</ss:resourceidentifier>` : "";
            const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <ss:${rootTag}>
    <dcterms:title>${xmlEscape(name)}</dcterms:title>
    <dcterms:type>${xmlEscape(pmType ?? itemType)}</dcterms:type>
    <ss:resourceidentifier>${xmlEscape(resourceIdentifier)}</ss:resourceidentifier>
    <ss:useridentifier>${xmlEscape(token)}</ss:useridentifier>${timeXml}${weightXml}${descXml}${resIdXml}
  </ss:${rootTag}>
</rdf:RDF>`;
            const response = await client.request({
              method: "POST",
              path: creationFactoryPath ?? `/${client.getModelName() ?? ""}/oslc/am/cf/projectmanagementitem/`,
              body,
              contentType: "application/rdf+xml"
            });
            return textResult({ url: response.url, status: response.status, raw: response.data });
          } catch (error) {
            return errorResult("ea_create_project_management_item", error);
          }
        }
      );
    }
  },

  {
    name: "ea_get_diagram_objects",
    description: "Returns all elements currently placed on a diagram. Use before ea_add_element_to_diagram to check which elements are already on the diagram (to avoid 409 conflict). Returns el_{GUID} identifiers and element titles.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      server.registerTool(
        "ea_get_diagram_objects",
        {
          description: "Returns all elements currently placed on a diagram. Use before ea_add_element_to_diagram to check which elements are already on the diagram (to avoid 409 conflict).",
          inputSchema: {
            resourceIdentifier: z.string().min(1).describe("Diagram identifier, for example dg_{GUID}.")
          }
        },
        async ({ resourceIdentifier }) => {
          try {
            const path = `/${client.getModelName() ?? ""}/oslc/am/diagramobjects/${resourceIdentifier}/`;
            const response = await client.request({ method: "GET", path });
            return textResult({ url: response.url, status: response.status, items: summarizeItemsFromResponse(response, config), raw: response.data });
          } catch (error) { return errorResult("ea_get_diagram_objects", error); }
        }
      );
    }
  },

  // ─── RAW ─────────────────────────────────────────────────────────────────

  {
    name: "ea_raw_request",
    description: "Sends a completely custom HTTP request to any EA PCS endpoint. Use as last resort when no other tool covers the needed endpoint. You must set method, path, headers and body manually.",
    toolset: "raw",
    isWrite: true,
    register(server, { client }) {
      server.registerTool(
        "ea_raw_request",
        {
          description: "Sends a completely custom HTTP request to any EA PCS endpoint. Use as last resort when no other tool covers the needed endpoint.",
          inputSchema: {
            method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
            path: z.string().min(1).describe("Relative path or absolute URL."),
            query: z.record(z.string(), z.string()).optional(),
            headers: z.record(z.string(), z.string()).optional(),
            body: z.string().optional(),
            contentType: z.string().optional()
          }
        },
        async ({ method, path, query, headers, body, contentType }) => {
          try {
            const response = await client.request({
              method,
              path,
              ...(query ? { query } : {}),
              ...(headers ? { headers } : {}),
              ...(body ? { body } : {}),
              ...(contentType ? { contentType } : {})
            });
            return textResult(response);
          } catch (error) {
            return errorResult("ea_raw_request", error);
          }
        }
      );
    }
  },
  {
    name: "auto_layout_diagram",
    description: "Automatically layouts diagram objects using intelligent algorithm selection. Accepts dg_{GUID}, diagram resource path, or legacy diagramId.",
    toolset: "write",
    isWrite: true,
    register: (server: McpServer, context: ToolRegistrationContext) => {
      registerTool(
        server,
        "auto_layout_diagram",
        {
          description: "Automatically layout diagram with intelligent algorithm selection",
          inputSchema: {
            // In the schema, so a proposal carrying something else ("DemoModel", the model's name, in a P1
            // run) is refused before it becomes a card rather than failing once approved.
            diagramIdentifier: z.string().regex(/^dg_\S+$/i, "a diagram identifier, dg_{GUID}").optional().describe("Diagram identifier (dg_{GUID})"),
            diagramResourcePath: z.string().optional().describe("OSLC resource path or absolute URL containing dg_{GUID}"),
            diagramId: z.union([z.string(), z.number()]).optional().describe("Legacy input. Prefer diagramIdentifier = dg_{GUID}."),
            algorithm: z.enum(["auto", "dagre", "d3-force", "planar", "sequence"]).optional().describe("Layout algorithm. 'auto' = intelligent selection based on diagramType + graph metrics. 'sequence' = UML sequence diagram (lifelines horizontal). 'dagre' = layered directed graph. 'd3-force' = force-directed. 'planar' = grid."),
            diagramType: z.string().optional().describe("Diagram type hint for 'auto' algorithm selection (e.g. 'sequence', 'class', 'component', 'activity', 'state', 'usecase', 'deployment', 'erd', 'archimate', 'bpmn', 'network'). When provided, 'auto' always picks the best engine + direction for that diagram type."),
            forceRecompute: z.boolean().optional().describe("Ignore cache and recompute layout"),
            nodeSpacing: z.number().optional().describe("Spacing between nodes (pixels)"),
            direction: z.enum(["LR", "TB", "RL", "BT"]).optional().describe("Layout direction override. When omitted, 'auto' derives the best direction from diagramType."),
            preserveElementSizes: z.boolean().optional().describe("Keep the width/height each element already has in EA (default true). Set false to let the layout engine resize every node to a uniform box — this discards hand-tuned sizes."),
            artifactProfile: z.string().min(1).optional().describe(`Which artifact this diagram is, which decides the layout style: 'auto' (default) or one of ${artifactProfiles().map(p => `'${p}'`).join(", ")}. 'auto' reads it from the element composition — the EA diagram type alone is not reliable. 'generic' forces the plain graph engines.`),
            respectExistingContainers: z.boolean().optional().describe("Lay elements out INSIDE the Boundary/Package/ActivityPartition that already encloses them, sizing each container to its contents (default true). Set false to treat every element as top-level."),
            routeConnectors: z.boolean().optional().describe("Also draw the relationships on the diagram, choosing which edge of each shape the line leaves from (default true). Connectors a person already placed are never touched. Requires the db toolset."),
            membership: z.record(z.string(), z.array(z.string().min(1))).optional().describe(
              "Which elements go INSIDE which container, as {containerGuid: [memberGuid, …]} (el_{GUID}s). Use it when nothing in the model says so — e.g. which BPMN lane each step belongs to, or which Parts sit inside a Class on a composite-structure diagram. Wins over relationships and geometry. A key becomes a container for this layout even if its type normally is not."),
            containerOrder: z.array(z.string().min(1)).optional().describe(
              "Left-to-right order of sibling lanes (container el_{GUID}s), e.g. the order of roles in a BPMN pool.")
          }
        },
        async (args: any) => {
          try {
            const {
              diagramIdentifier,
              diagramResourcePath,
              diagramId,
              algorithm = "auto",
              diagramType: diagramTypeHint,
              forceRecompute = false,
              // 150 px gap between nodes produces readable diagrams and leaves
              // room for connector labels. Previously 60 produced cramped "single-row"
              // layouts for ArchiMate component flows.
              nodeSpacing = 150,
              direction: directionOverride,
              preserveElementSizes = true,
              artifactProfile,
              respectExistingContainers = true,
              routeConnectors = true,
              membership: membershipArg,
              containerOrder: containerOrderArg,
            } = args;

            const rawDiagramInput = diagramIdentifier ?? diagramResourcePath ?? diagramId;
            if (rawDiagramInput === undefined || rawDiagramInput === null) {
              return errorResult("auto_layout_diagram", "Missing diagram identifier. Pass diagramIdentifier (dg_{GUID}) or diagramResourcePath.");
            }

            const resolvedDiagramIdentifier = resolveDiagramIdentifierForLayoutInput(rawDiagramInput);
            if (!/^dg_/i.test(resolvedDiagramIdentifier)) {
              return errorResult(
                "auto_layout_diagram",
                `Diagram identifier '${resolvedDiagramIdentifier}' is not valid for OSLC layout. Pass dcterms:identifier in dg_{GUID} format.`
              );
            }

            const loadDiagramElementObjects = async () => {
              const loaded = await getDiagramObjectsForLayout(context.client, context.config, resolvedDiagramIdentifier);
              return loaded.filter(obj => /^el_/i.test(String(obj.ElementID)));
            };

            let objects = await loadDiagramElementObjects();
            if (objects.length === 0) {
              // PCS can lag right after ea_add_elements_to_diagram; retry briefly before reporting empty.
              for (let i = 0; i < 3 && objects.length === 0; i += 1) {
                await new Promise(resolve => setTimeout(resolve, 800));
                objects = await loadDiagramElementObjects();
              }
            }

            if (objects.length === 0) {
              return textResult({
                diagramIdentifier: resolvedDiagramIdentifier,
                // The model read the bare warning as "placing did not stick" and gave up on the diagram.
                warning: "Diagram has no elements placed on it yet, so there is nothing to lay out. Place them with " +
                  "ea_add_elements_to_diagram first, then run this tool to position them."
              });
            }

            const connectors = await getDiagramConnectorsForLayout(
              context.client,
              context.config,
              objects,
              resolvedDiagramIdentifier,
            );

            // ── Enrich from the DB before laying anything out ────────────────────
            // OSLC gives names and types but no geometry, no stereotype and no z-order.
            // Load those once here; the same result is reused for the do_ID write-back
            // map further down, so this costs no extra round trip.
            const dbDatabaseForRead = context.config.db
              ? (context.config.db.database || context.client.getModelName() || undefined)
              : undefined;
            const dbObjectByElementGuid = new Map<string, DiagramObject>();
            let resolvedDiagramType = "";

            // ONE database connection for the whole run — opened here for the enrichment
            // read, reused for the write-back below, closed once at the end.
            //
            // Direct SQL is the deployment's largest attack surface, so the rule is: as few
            // connections and statements as the job genuinely needs. Two connections per
            // layout were one more than necessary. What is left cannot be moved to OSLC —
            // measured, not assumed (see the note at the write-back).
            const layoutDbClient = context.config.db
              ? createEaDbClient(context.config.db, dbDatabaseForRead)
              : null;

            if (layoutDbClient) {
              try {
                for (const dbObj of await layoutDbClient.getDiagramObjects(resolvedDiagramIdentifier)) {
                  dbObjectByElementGuid.set(dbObj.elementGuid, dbObj);
                  resolvedDiagramType ||= dbObj.diagramType;
                }
              } catch {
                // Layout still works from OSLC data alone — just without sizes/stereotypes.
              }
            }

            // Single source of truth lives in containment.ts — see the note there on why
            // Component and Node count.

            const elements: DiagramElement[] = objects.map(obj => {
              const id = String(obj.ElementID);
              const db = dbObjectByElementGuid.get(id);
              // DB first: the OSLC summary reports ss:resourcetype, which is the coarse
              // "Element"/"Package"/"Diagram" bucket — every element came back as "Element",
              // so profile detection saw no Requirements, Actors or Boundaries at all.
              // t_object.Object_Type is the real EA type.
              const type = db?.elementType || obj.ElementType || "";
              return {
                id,
                label: obj.ElementName,
                type,
                // A size below 20 px is a placeholder, not a hand-tuned box: a caller that
                // placed an element through the db path with dummy bounds (e.g. 0,0–10,10)
                // otherwise had that 10×10 box preserved by the layout — measured live.
                ...(db && db.logicalWidth >= 20 && db.logicalHeight >= 20
                  ? {
                      width: db.logicalWidth,
                      height: db.logicalHeight,
                      existing: {
                        left: db.logicalLeft, top: db.logicalTop,
                        width: db.logicalWidth, height: db.logicalHeight
                      }
                    }
                  : {}),
                ...(db?.elementStereotype ? { stereotype: db.elementStereotype } : {}),
                ...(db ? { sequence: db.sequence } : {}),
                ...(isContainerType(type) ? { isContainer: true } : {})
              };
            });

            // Caller-given membership / lane order, re-keyed to the ids the layout uses (OSLC and
            // the DB can disagree on GUID letter case, so match on the normalised GUID).
            const idByGuid = new Map<string, string>();
            for (const el of elements) {
              try { idByGuid.set(toEaGuid(el.id), el.id); } catch { /* non-element id */ }
            }
            const toLayoutId = (g: string): string => {
              try { return idByGuid.get(toEaGuid(g)) ?? g; } catch { return g; }
            };
            const explicitMembership: Record<string, string[]> = {};
            for (const [container, members] of Object.entries((membershipArg ?? {}) as Record<string, string[]>)) {
              explicitMembership[toLayoutId(container)] = members.map(toLayoutId);
            }
            const explicitOrder: string[] = ((containerOrderArg ?? []) as string[]).map(toLayoutId);
            const hasExplicitMembership = Object.keys(explicitMembership).length > 0;
            let membershipReport: { applied: number; ignored: string[] } | undefined;
            const withExplicit = (els: DiagramElement[]): DiagramElement[] => {
              if (!hasExplicitMembership) return els;
              const r = applyExplicitMembership(els, explicitMembership);
              membershipReport = { applied: r.applied, ignored: r.ignored };
              return r.elements;
            };

            const edges: DiagramEdge[] = connectors.map(conn => ({
              from: String(conn.SourceID),
              to: String(conn.TargetID),
              ...(conn.ConnectorName ? { label: conn.ConnectorName } : {}),
              ...(conn.ConnectorType ? { connectorType: String(conn.ConnectorType) } : {}),
              ...(conn.ConnectorStereotype ? { connectorStereotype: String(conn.ConnectorStereotype) } : {})
            }));
            // Model ownership (a requirement refined into sub-requirements) guides placement.
            edges.push(...ownershipEdges(
              elements,
              id => {
                const parentGuid = dbObjectByElementGuid.get(id)?.parentGuid;
                return parentGuid ? toLayoutId(parentGuid) : undefined;
              },
              edges
            ));

            // Install the engine policy for this run. Everything the layout decides that is
            // a CHOICE — how a profile is recognised, container types, membership connectors,
            // the retry ladder — comes from the knowledge base, so a new diagram type needs a
            // rule, not a release. Installed before detection, which reads it.
            setEnginePolicy(await loadEnginePolicy());
            const retryLadder = enginePolicy().overlapRetrySpacing;

            // ── Which artifact is this, and does it want the container engine? ────
            // The caller may pin the profile; otherwise it is read from the element
            // composition, because the EA diagram type does not carry the answer (no
            // reference diagram has a stereotype, requirements are typed "Custom").
            const effectiveDiagramType = diagramTypeHint ?? resolvedDiagramType;
            const detection = artifactProfile && artifactProfile !== "auto"
              ? { profile: artifactProfile as ArtifactProfile, confidence: 1,
                  reason: "profile pinned by caller" }
              : resolveArtifactProfile({
                  ...(effectiveDiagramType ? { diagramType: effectiveDiagramType } : {}),
                  elements
                });
            const hints = profileLayoutHints(detection.profile);
            // Nesting is not a property of the artifact TYPE — it is a property of the
            // diagram. Any diagram carrying containers plus a signal for what belongs in
            // them should be laid out as nested, whatever it is called. Tying this to the
            // recognised profiles left class, component, deployment and package diagrams
            // with their frames drawn but empty, elements scattered beside them.
            const hasContainers = elements.some(el => isContainerType(el.type));

            const selection = selector.selectAlgorithm(elements, edges, diagramTypeHint);

            // When algorithm="auto", use what the selector picked (engine + direction).
            // When a specific algorithm is explicitly requested, honour it but still
            // use the selector's direction unless the caller also passed direction.
            const VALID_ENGINES = ["dagre", "d3-force", "planar", "sequence"] as const;
            type ValidEngine = typeof VALID_ENGINES[number];

            const requestedAlgorithm: ValidEngine =
              algorithm !== "auto" && (VALID_ENGINES as readonly string[]).includes(algorithm)
                ? (algorithm as ValidEngine)
                : selection.primaryAlgorithm;

            const selectedAlgorithm: ValidEngine = requestedAlgorithm;

            // An interaction is never a containment problem, so the container engine must
            // not claim it. Component is a container TYPE, so on a sequence diagram whose
            // participants are components `hasContainers` goes true and ELK would win —
            // measured: the selector correctly picked "sequence", the container engine ran
            // anyway, and the lifelines came out stacked down the page (tops 30/270/270/510)
            // instead of side by side along the top.
            //
            // A lifeline is not a frame. Nesting has no meaning in an interaction, so the
            // chosen algorithm wins here rather than the element types.
            //
            // Otherwise the PROFILE decides, when its rule says which engine it wants. Before
            // this a profile could only switch the container engine on: the ArchiMate rule
            // said "does NOT use the container engine", one Grouping frame on the diagram
            // made hasContainers true, ELK ran, and the leaves then went to d3-force because
            // the graph's density crossed 0.3. The rule was read and had no effect.
            const profileRules = await getLayoutRules(detection.profile);
            const profileEngine = selectedAlgorithm === "sequence" ? "sequence" : profileRules.engine;
            const useRowsEngine = profileEngine === "rows";
            const blockMin = enginePolicy().unconnectedBlockMinElements;
            const isUnconnectedBlock = blockMin > 0 && edges.length === 0 && elements.length >= blockMin;
            const useContainerEngine =
              !useRowsEngine &&
              selectedAlgorithm !== "sequence" &&
              respectExistingContainers &&
              (profileEngine === "container" || hasExplicitMembership ||
                (profileEngine !== "flat" && (hints.useContainerEngine || hasContainers || isUnconnectedBlock)));
            const engineName = useRowsEngine ? "rows" : useContainerEngine ? "elk-container" : selectedAlgorithm;

            // Direction: explicit override > selector recommendation > "TB" fallback
            const direction: "LR" | "TB" | "RL" | "BT" =
              directionOverride ?? selection.direction ?? "TB";

            const hash = cache.generateHash(elements, edges);
            // The cache key names the engine that ACTUALLY runs and the rules it ran with.
            // Keyed on the selector's pick alone, a diagram once laid out by d3-force kept
            // coming back from cache after its profile moved to another engine, and a rule
            // retuned in the knowledge base changed nothing until someone forced a recompute.
            const cacheKey = `${engineName}:${detection.profile}:` +
              createHash("sha1").update(JSON.stringify([profileRules, explicitMembership, explicitOrder])).digest("hex").slice(0, 12);
            let positions: Map<string, { x: number; y: number; width?: number; height?: number }> = new Map();
            let fromCache = false;

            if (!forceRecompute) {
              const cachedLayout = await cache.getLayout(resolvedDiagramIdentifier, hash, cacheKey);
              if (cachedLayout) {
                positions = cachedLayout.positions as Map<string, { x: number; y: number; width?: number; height?: number }>;
                fromCache = true;
              }
            }

            // Sequence (z-order) only comes out of the container engine; the flat engines
            // have no notion of one thing being behind another.
            let sequenceById = new Map<string, number>();
            let edgeRoutes = new Map<string, Array<{ x: number; y: number }>>();
            let membershipEdges = new Set<string>();
            let layoutGroups: Array<{ containerId: string; label: string; members: number; depth: number }> = [];
            let containmentDepthUsed = 0;
            // How the overlap guard went — reported so a caller can tell "clean first try"
            // from "clean only after we spread it out" from "still overlapping".
            let overlapAttempts = 0;
            let overlapRemaining = 0;
            let spacingUsed = 0;
            let rowsUsed: Array<{ layer: string; aspect?: string; elements: number }> = [];
            let rowsCatalogueFound = false;

            // A cached nested layout still needs to know which relationships are membership,
            // or the connector pass draws a line from every frame to each of its members.
            // (Latent until now: the container cache was saved under a different key than it
            // was read with, so it never hit.)
            if (fromCache && (useRowsEngine || useContainerEngine)) {
              membershipEdges = synthesiseContainment(
                deriveContainment(elements), edges, detection.profile
              ).consumedEdges;
            }

            if (!fromCache && useRowsEngine) {
              // Same containment recovery as the container engine — a frame is whatever
              // the model relationships (or, failing that, the geometry) say holds something.
              const { elements: synthesised, consumedEdges } = synthesiseContainment(
                deriveContainment(elements), edges, detection.profile
              );
              const nested = withExplicit(synthesised);
              membershipEdges = consumedEdges;
              const layoutEdges = edges.filter(e => !consumedEdges.has(`${e.from}->${e.to}`));
              // Which layer each element is in comes from the catalogue the profile NAMES,
              // not from code. No catalogue → one row, never invented layers.
              const catalogue = await loadLayerCatalogue(profileRules.rows?.layerSource);
              rowsCatalogueFound = catalogue !== null;
              const result = layoutRows(nested, layoutEdges, { rules: profileRules, catalogue });
              positions = new Map(
                [...result.positions].map(([id, p]) => [id, { x: p.x, y: p.y, width: p.width, height: p.height }])
              );
              sequenceById = new Map([...result.positions].map(([id, p]) => [id, p.sequence]));
              edgeRoutes = result.edgeRoutes;
              layoutGroups = result.groups;
              containmentDepthUsed = result.maxDepth;
              rowsUsed = result.rows;

              // Overlap-free by construction, but scored anyway: a claim about the output
              // is only worth reporting if it was measured on the output.
              const frameIds = new Set(result.groups.map(g => g.containerId));
              overlapRemaining = scoreLayout(
                [...positions].map(([id, p]) => ({
                  id, left: p.x, top: p.y, right: p.x + (p.width ?? 0), bottom: p.y + (p.height ?? 0),
                  ...(frameIds.has(id) ? { isContainer: true } : {})
                })),
                []
              ).overlappingPairs;
              overlapAttempts = 1;
              spacingUsed = profileRules.gap;

              await cache.saveLayout(
                resolvedDiagramIdentifier, hash, cacheKey,
                positions as Map<string, { x: number; y: number; width: number; height: number }>,
                0, edges.length
              );
            } else if (!fromCache && useContainerEngine) {
              // Nesting has to be measured from geometry: EA stores no parent for a diagram
              // object, only overlapping rects plus z-order.
              // Recover the author's nesting from geometry; if there is none to recover
              // (a diagram assembled over OSLC), infer it from the model relationships.
              // Caller-given membership (e.g. BPMN lanes) is applied last and wins.
              const { elements: synthesised, consumedEdges } = synthesiseContainment(
                deriveContainment(elements), edges, detection.profile
              );
              const nested = withExplicit(synthesised);
              // Edges already read as "belongs to" must not also be drawn as relationships,
              // or the engine lays a container out in sequence with its own children.
              const layoutEdges = edges.filter(e => !consumedEdges.has(`${e.from}->${e.to}`));
              // Same edges must not be DRAWN either. A relationship already expressed by
              // one box sitting inside another adds nothing as a line — and drawn from a
              // frame to each of its members it produces a starburst across the diagram.
              membershipEdges = consumedEdges;
              const rules = await getLayoutRules(detection.profile);

              // Overlap is a hard defect, not a preference: two leaf boxes on top of each
              // other make a diagram wrong, however tidy the rest of it is. So the layout
              // is SCORED BEFORE it is written, and a run that overlaps is recomputed with
              // more room rather than committed and reported after the fact.
              //
              // Re-running the engine (rather than nudging boxes apart afterwards) is what
              // keeps nesting intact — pushing a child out of the way can push it out of
              // its container, trading one defect for a worse one.
              const baseSpacing = nodeSpacing ?? rules.gap;
              for (let attempt = 0; attempt < retryLadder.length; attempt++) {
                const spacing = Math.round(baseSpacing * retryLadder[attempt]!);
                const elk = await layoutHierarchical(nested, layoutEdges, {
                  rules,
                  direction: elkDirectionOf(directionOverride) ?? hints.direction,
                  nodeSpacing: spacing,
                  equalise: hints.equalise,
                  preserveElementSizes,
                  ...(explicitOrder.length ? { containerOrder: explicitOrder } : {})
                });
                positions = new Map(
                  [...elk.positions].map(([id, p]) => [id, { x: p.x, y: p.y, width: p.width, height: p.height }])
                );
                sequenceById = new Map([...elk.positions].map(([id, p]) => [id, p.sequence]));
                edgeRoutes = elk.edgeRoutes;
                layoutGroups = elk.groups;
                containmentDepthUsed = elk.maxDepth;

                // Score exactly what would be written, containers excluded from the
                // leaf-overlap check (a frame enclosing its members is correct nesting).
                const containerIds = new Set(nested.filter(n => n.isContainer).map(n => n.id));
                const overlaps = scoreLayout(
                  [...positions].map(([id, p]) => ({
                    id,
                    left: Math.round(p.x), top: Math.round(p.y),
                    right: Math.round(p.x + (p.width ?? 120)),
                    bottom: Math.round(p.y + (p.height ?? 60)),
                    ...(containerIds.has(id) ? { isContainer: true } : {})
                  })),
                  []
                ).overlappingPairs;

                overlapAttempts = attempt + 1;
                overlapRemaining = overlaps;
                spacingUsed = spacing;
                if (overlaps === 0) break;
              }

              await cache.saveLayout(
                resolvedDiagramIdentifier, hash, cacheKey,
                positions as Map<string, { x: number; y: number; width: number; height: number }>,
                0, edges.length
              );
            } else if (!fromCache) {
              const layoutEngine = layoutEngines[selectedAlgorithm as keyof typeof layoutEngines] as any;

              // The flat engines get the same overlap guard as the container one. dagre
              // separates its nodes, but d3-force carries no separation guarantee at all,
              // and preserved element sizes are applied AFTER layout — a hand-tuned 400px
              // box dropped into a slot the engine sized for 120px overlaps its neighbour
              // however well the engine did. So score the sizes that will actually be
              // WRITTEN, not the ones the engine placed.
              const keptSize = new Map<string, { width: number; height: number }>();
              if (preserveElementSizes) {
                for (const el of elements) {
                  // A container on a FLAT layout holds nothing, so its stored size is the
                  // frame a previous nested layout fitted to children it no longer has —
                  // measured live: a package kept a 166x123 empty frame after un-nesting.
                  if (isContainerType(el.type)) continue;
                  if (el.width && el.height) keptSize.set(el.id, { width: el.width, height: el.height });
                }
              }
              // The sequence engine sizes lifeline heads from their labels and paces
              // messages by the interaction's length, so it needs the rules — and it needs
              // the `sequence` PROFILE, not the detected artifact profile, which for an
              // interaction of components comes back "generic".
              const flatRules = selectedAlgorithm === "sequence"
                ? await getLayoutRules("sequence")
                : undefined;

              const baseFlatSpacing = nodeSpacing ?? flatRules?.sequence?.minLifelineGap ?? 50;
              for (let attempt = 0; attempt < retryLadder.length; attempt++) {
                const spacing = Math.round(baseFlatSpacing * retryLadder[attempt]!);
                positions = layoutEngine.apply(elements, edges, {
                  nodeSpacing: spacing,
                  direction,
                  ...(flatRules ? { rules: flatRules, preserveElementSizes } : {})
                });
                // The flat engines place everything in uniform 120x60 cells. Give each
                // element the size its profile rule names for its type (a 30x30 initial
                // node, a 180x80 class …), centred on its cell — measured live: every
                // StateNode and Decision on a generic diagram was written as a 120x60 box.
                // Sizes an element already has in EA still win (keptSize, below).
                if (selectedAlgorithm !== "sequence") {
                  const typeOf = new Map(elements.map(el => [el.id, el.type]));
                  positions = new Map([...positions].map(([id, p]) => {
                    const size = keptSize.has(String(id)) ? undefined : profileRules.sizes?.[typeOf.get(String(id)) ?? ""];
                    if (!size) return [id, p];
                    const w0 = p.width ?? 120, h0 = p.height ?? 60;
                    return [id, {
                      x: Math.round(p.x + (w0 - size.width) / 2),
                      y: Math.round(p.y + (h0 - size.height) / 2),
                      width: size.width, height: size.height
                    }];
                  }));
                }

                const overlaps = scoreLayout(
                  [...positions].map(([id, p]) => {
                    const kept = keptSize.get(String(id));
                    const w = kept?.width ?? p.width ?? 120;
                    const h = kept?.height ?? p.height ?? 60;
                    return {
                      id: String(id),
                      left: Math.round(p.x), top: Math.round(p.y),
                      right: Math.round(p.x + w), bottom: Math.round(p.y + h)
                    };
                  }),
                  []
                ).overlappingPairs;

                overlapAttempts = attempt + 1;
                overlapRemaining = overlaps;
                spacingUsed = spacing;
                if (overlaps === 0) break;
              }

              await cache.saveLayout(
                resolvedDiagramIdentifier,
                hash,
                cacheKey,
                positions as Map<string, { x: number; y: number; width: number; height: number }>,
                0,
                edges.length
              );
            }

            const objectGuidByElementId = new Map<string, string>();
            for (const object of objects as Array<{ ElementID: string; ObjectGUID?: string }>) {
              if (object.ElementID && object.ObjectGUID) {
                objectGuidByElementId.set(String(object.ElementID), String(object.ObjectGUID));
              }
            }

            let connectorsDrawn = 0;
            let updatedObjects = 0;
            const updateErrors: Array<{ elementId: string; objectGuid: string; message: string }> = [];
            const computedBounds: Array<{
              elementId: string;
              objectGuid: string;
              left: number;
              top: number;
              right: number;
              bottom: number;
            }> = [];

            // Sizes the elements already have in EA. The engines resize every node to their
            // own nodeWidth × nodeHeight, which flattens hand-tuned boxes (a 762×511
            // Boundary and a 216×72 Requirement both came out 120×60). Element size is an
            // input to layout, not an output of it, so it wins here.
            //
            // Deliberately NOT applied when the container engine ran: there a container's
            // size is a computed OUTPUT (ELK grows it to fit its children), so restoring the
            // old size shrinks the box and spills the children out of it — measured as
            // 33/34 elements nested before a run and only 17/34 after. Leaf sizes are
            // already honoured inside the engine via leafSize().
            const elementSizeById = new Map<string, { width: number; height: number }>();
            if (!useContainerEngine && !useRowsEngine) {
              for (const el of elements) {
                if (isContainerType(el.type)) continue;   // empty frame on a flat layout — see keptSize
                if (!el.width || !el.height) continue;
                const kept = { width: el.width, height: el.height };
                // Kept, but still large enough for its caption (grown, never shrunk).
                const text = profileRules.textSizing ?? DEFAULT_TEXT_SIZING;
                elementSizeById.set(el.id, isFixedGlyph(el.type, text) ? kept : grownToLabel(kept, el.label, el.stereotype, text));
              }
            }

            // A lifeline's HEIGHT is a property of the interaction, not of the element.
            // Preserving it is a category error: the stored height is whatever the element
            // measured when it sat on some other diagram as a component, and reusing it
            // leaves a 9-message interaction with 90-unit stubs instead of lines spanning
            // the page. Measured on a live run: aspectRatio 10.5 with the height preserved,
            // 1.46 with it computed — and the hand-drawn reference model has every
            // lifeline 569 tall on a shared top. Width may still be preserved.
            const isInteraction = selectedAlgorithm === "sequence";

            // Build computed bounds list from layout positions
            for (const [elementId, pos] of positions.entries()) {
              const kept = preserveElementSizes ? elementSizeById.get(String(elementId)) : undefined;
              const width  = kept?.width  ?? pos.width  ?? 120;
              const height = isInteraction
                ? (pos.height ?? kept?.height ?? 60)
                : (kept?.height ?? pos.height ?? 60);
              const left  = Math.round(pos.x);
              const top   = Math.round(pos.y);
              const right = Math.round(pos.x + width);
              const bottom = Math.round(pos.y + height);
              const objectGuid = objectGuidByElementId.get(String(elementId));
              computedBounds.push({
                elementId: String(elementId),
                objectGuid: objectGuid ?? "",
                left, top, right, bottom
              });
            }

            // ── Write-back: prefer DB (moveDiagramObjects) when config.db is present ──
            // OSLC PUT /do/{dg}/{do_GUID} is unreliable — PCS primary diagramobjects/
            // endpoint does not expose do_ identifiers, so objectGuid is empty for most
            // elements.  The DB path is the only reliable write-back mechanism.
            let writeBackMethod = "none";

            // Reuses the connection opened for the enrichment read above.
            //
            // Why this still has to be SQL, verified live on PCS 6.1.168 rather than
            // assumed: OSLC cf/diagramobject/ SILENTLY DISCARDS the bounds sent at create
            // time — an element placed with left=1234, top=5678 lands in t_diagramobjects
            // with rect 0,0,0,0 — and the update endpoint needs a do_{GUID} that the
            // OSLC diagramobjects/ listing does not expose. There is no OSLC path to a
            // laid-out diagram; this is the minimum, not a shortcut.
            if (layoutDbClient) {
              {
                const dbClient = layoutDbClient;
                try {
                  // do_{Diagram_ID}_{Object_ID} identifiers come from the enrichment read
                  // above — no second round trip.
                  const doIdByElementGuid = new Map<string, string>();
                  for (const dbObj of dbObjectByElementGuid.values()) {
                    doIdByElementGuid.set(dbObj.elementGuid, dbObj.diagramObjectId);
                  }

                  const moves: Array<{ diagramObjectId: string; bounds: { left: number; top: number; width: number; height: number } }> = [];
                  for (const b of computedBounds) {
                    const doId = doIdByElementGuid.get(b.elementId);
                    if (!doId) {
                      updateErrors.push({ elementId: b.elementId, objectGuid: "", message: "Element not found in t_diagramobjects" });
                      continue;
                    }
                    const seq = sequenceById.get(b.elementId);
                    moves.push({
                      diagramObjectId: doId,
                      bounds: {
                        left: b.left, top: b.top,
                        width: b.right - b.left, height: b.bottom - b.top,
                        // Only written when the container engine produced one — otherwise
                        // leave EA's existing z-order alone.
                        ...(seq !== undefined ? { sequence: seq } : {})
                      }
                    });
                  }

                  if (moves.length > 0) {
                    const rowsAffected = await dbClient.moveDiagramObjects(moves);
                    updatedObjects = rowsAffected;
                    writeBackMethod = "db";
                  }

                  // ── Draw the connectors ───────────────────────────────────
                  // A diagram assembled over OSLC has no t_diagramlinks rows, so EA falls
                  // back to routing every relationship as a straight centre-to-centre line
                  // that cuts across whatever sits between. Creating the row lets us name
                  // the edge each line leaves from, which removes the worst of that.
                  if (routeConnectors && edges.length > 0) {
                    try {
                      const diagramIntId = [...dbObjectByElementGuid.values()][0]?.diagramIntId;
                      const duidByElement = new Map<string, string>();
                      for (const dbObj of dbObjectByElementGuid.values()) {
                        if (dbObj.duid) duidByElement.set(dbObj.elementGuid, dbObj.duid);
                      }
                      const boxOf = (id: string) => {
                        const p = positions.get(id);
                        return p ? { x: p.x, y: p.y, width: p.width ?? 120, height: p.height ?? 60 } : undefined;
                      };

                      // Lines meeting one side of a box end apart (knowledge base: connectorEnds).
                      const drawable = connectors.flatMap(conn => {
                        const from = boxOf(String(conn.SourceID)), to = boxOf(String(conn.TargetID));
                        const route = edgeRoutes.get(`${conn.SourceID}->${conn.TargetID}`);
                        return conn.ConnectorId && from && to && !membershipEdges.has(`${conn.SourceID}->${conn.TargetID}`)
                          ? [{ key: String(conn.ConnectorId), from: String(conn.SourceID), to: String(conn.TargetID),
                               fromBox: from, toBox: to,
                               ...(route && route.length > 2 ? { firstBend: route[1]!, lastBend: route[route.length - 2]! } : {}) }]
                          : [];
                      });
                      const ends = spreadEnds(drawable, enginePolicy().connectorEnds?.sideShare ?? 0);

                      const newLinks: Array<{ connectorId: number; style: string; geometry: string }> = [];
                      for (const conn of connectors) {
                        const id = conn.ConnectorId;
                        if (!id) continue;
                        if (membershipEdges.has(`${conn.SourceID}->${conn.TargetID}`)) continue;
                        const srcDuid = duidByElement.get(String(conn.SourceID));
                        const tgtDuid = duidByElement.get(String(conn.TargetID));
                        const from = boxOf(String(conn.SourceID));
                        const to = boxOf(String(conn.TargetID));
                        if (!srcDuid || !tgtDuid || !from || !to) continue;
                        const route = edgeRoutes.get(`${conn.SourceID}->${conn.TargetID}`);
                        // With bend points the line leaves toward the FIRST bend, not toward
                        // the target — a same-row connector routed through the channel below
                        // must leave from the bottom, though its target lies to the side.
                        const firstBend = route && route.length > 2 ? route[1]! : undefined;
                        newLinks.push({
                          connectorId: id,
                          style: buildStyle(srcDuid, tgtDuid),
                          geometry: buildGeometry(edgeTowards(from, firstBend ? { ...firstBend, width: 0, height: 0 } : to), ends.get(String(id))),
                          // The bend points ELK chose to get around whatever is in the way.
                          ...(route ? { path: buildPath(route) } : {})
                        });
                      }

                      if (diagramIntId && newLinks.length > 0) {
                        connectorsDrawn = await dbClient.createDiagramLinks(diagramIntId, newLinks);
                      }
                    } catch (routeError) {
                      // Positions are already committed and useful on their own; a failure
                      // to draw the lines must not fail the whole layout.
                      updateErrors.push({
                        elementId: "", objectGuid: "",
                        message: `Connector routing failed: ${routeError instanceof Error ? routeError.message : String(routeError)}`
                      });
                    }
                  }
                } catch (dbError) {
                  const msg = dbError instanceof Error ? dbError.message : String(dbError);
                  updateErrors.push({ elementId: "", objectGuid: "", message: `DB write-back failed: ${msg}` });
                } finally {
                  await dbClient.close();
                }
              }
            }

            // ── Fallback: OSLC PUT (only when DB not configured and do_ GUIDs are available) ──
            if (writeBackMethod === "none") {
              for (const b of computedBounds) {
                const objectGuid = b.objectGuid;
                if (!objectGuid) {
                  updateErrors.push({
                    elementId: b.elementId,
                    objectGuid: "",
                    message: "Missing do_{GUID} — DB not configured (EA_DB_*) and OSLC diagramobjects/ does not expose do_ identifiers. Configure EA_DB_* for reliable auto-layout."
                  });
                  continue;
                }

                const body = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:oslc_am="http://open-services.net/ns/am#" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#">
  <oslc_am:Resource>
    <ss:left>${b.left}</ss:left>
    <ss:top>${b.top}</ss:top>
    <ss:right>${b.right}</ss:right>
    <ss:bottom>${b.bottom}</ss:bottom>
  </oslc_am:Resource>
</rdf:RDF>`;

                try {
                  const updateResponse = await context.client.request({
                    method: "PUT",
                    path: `/${context.client.getModelName() ?? ""}/oslc/am/do/${resolvedDiagramIdentifier}/${objectGuid}`,
                    headers: { Accept: "application/rdf+xml" },
                    body,
                    contentType: "application/rdf+xml"
                  });

                  if (updateResponse.status >= 200 && updateResponse.status < 300) {
                    updatedObjects += 1;
                    writeBackMethod = "oslc";
                  } else {
                    const responseText = typeof updateResponse.data === "string"
                      ? updateResponse.data
                      : JSON.stringify(updateResponse.data);
                    updateErrors.push({
                      elementId: b.elementId,
                      objectGuid,
                      message: `HTTP ${updateResponse.status}: ${responseText.slice(0, 180)}`
                    });
                  }
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  updateErrors.push({ elementId: b.elementId, objectGuid, message });
                }
              }
            }

            // Score the SAME bounds being written back, so this describes what the diagram
            // will actually look like rather than an idealised version of it.
            //
            // Edges are scored only where a reader will see one. Membership relationships
            // are deliberately not drawn (containment already says it), so measuring where
            // their line would have run describes nothing on the canvas — on a use case
            // diagram every reported crossing was a Boundary→UseCase aggregation that is
            // not on the diagram at all. And on a sequence diagram a message from lifeline
            // 2 to lifeline 4 MUST pass over lifeline 3; that is UML, not clutter.
            // A connector that got bend points is measured along them — that is the line EA
            // draws — and one without is measured straight, as EA draws that.
            const scoredEdges =
              selectedAlgorithm === "sequence"
                ? []
                : edges
                    .filter(e => !e.layoutOnly && !membershipEdges.has(`${e.from}->${e.to}`))
                    .map(e => {
                      const route = edgeRoutes.get(`${e.from}->${e.to}`);
                      return route ? { ...e, points: route } : e;
                    });
            const scorecard = scoreLayout(
              computedBounds.map(b => ({
                id: b.elementId, left: b.left, top: b.top, right: b.right, bottom: b.bottom,
                ...(elements.find(el => el.id === b.elementId)?.isContainer || explicitMembership[b.elementId]
                  ? { isContainer: true } : {})
              })),
              scoredEdges
            );

            // overlappingPairs is the one hard invariant. It has to reach the caller in
            // the STATUS line, not only buried in the scorecard — a layout that still
            // overlaps after the retry ladder is a defect the caller must see without
            // going looking for it.
            const overlapSuffix =
              scorecard.overlappingPairs > 0
                ? ` — WARNING: ${scorecard.overlappingPairs} overlapping element pair(s) remain after ${overlapAttempts} spacing attempt(s). The diagram needs manual attention.`
                : overlapAttempts > 1
                  ? ` (overlap cleared by widening spacing to ${spacingUsed} on attempt ${overlapAttempts})`
                  : "";

            const status =
              (updatedObjects === elements.length
                ? `Layout applied via ${writeBackMethod.toUpperCase()}`
                : updatedObjects === 0
                  ? `Layout computed but write-back failed (method=${writeBackMethod}). Configure EA_DB_* for reliable auto-layout.`
                  : `Layout partially applied via ${writeBackMethod.toUpperCase()} (${updatedObjects}/${elements.length})`) + overlapSuffix;

            // Derive reason the engine was picked — helps the caller explain
            // the choice without guessing ("dagre handles cycles" and similar
            // fabrications come from missing transparency, not from the code).
            const reasonParts: string[] = [];
            if (selection.diagramTypeMatched) {
              reasonParts.push(`diagramType matched "${diagramTypeHint ?? ""}"`);
            }
            if (selection.metrics.hasCycles) {
              reasonParts.push("graph has cycles");
            }
            if (selection.metrics.density > 0.3) {
              reasonParts.push(`density ${selection.metrics.density.toFixed(2)} > 0.3 (mesh)`);
            }
            if (
              !selection.metrics.hasCycles &&
              selection.metrics.density <= 0.3 &&
              selection.primaryAlgorithm === "dagre" &&
              direction === "TB"
            ) {
              reasonParts.push("fan-out detected (DAG with branching)");
            }

            return textResult({
              diagramIdentifier: resolvedDiagramIdentifier,
              elements: elements.length,
              connectors: edges.filter(e => !e.layoutOnly).length,
              // Why this layout: profile drives the style, and the container engine only
              // runs for profiles that actually nest.
              artifactProfile: detection.profile,
              profileReason: detection.reason,
              profileConfidence: detection.confidence,
              resolvedDiagramType: effectiveDiagramType || null,
              layoutEngine: engineName,
              ...(membershipReport ? { explicitMembership: membershipReport } : {}),
              ...(useContainerEngine || useRowsEngine
                ? {
                    containment: {
                      depth: containmentDepthUsed,
                      groups: layoutGroups.map(g => ({ label: g.label, members: g.members, depth: g.depth }))
                    }
                  }
                : {}),
              // Which row each layer landed in, and whether the layer catalogue was found.
              // Without it every element shares one row — say so rather than let a flat
              // result pass as a layered one.
              // A cached layout reads no catalogue: reported as missing, it sent the assistant of
              // a live run inventing 35 "layer" tagged values to fix a layout that was fine.
              ...(useRowsEngine && fromCache
                ? {
                    layerCatalogue: `not read — the positions came from the cache, laid out earlier with ` +
                      `${profileRules.rows?.layerSource ?? "the profile's rules"}; forceRecompute lays it out again`
                  }
                : {}),
              ...(useRowsEngine && !fromCache
                ? {
                    rows: rowsUsed,
                    layerCatalogue: rowsCatalogueFound
                      ? profileRules.rows?.layerSource
                      : `NOT FOUND (${profileRules.rows?.layerSource ?? "no layerSource in the profile rule"}) — all elements in one row`
                  }
                : {}),
              // Readability, measured rather than asserted. overlappingPairs must be 0 —
              // that is a hard invariant, not a preference. The rest describe legibility:
              // aspectRatio near 1–2 reads as a page rather than a strip, gapVariance near 0
              // means siblings are evenly spaced, linesThroughBoxes counts connectors that
              // visibly cut across a box neither endpoint touches.
              scorecard,
              // What the overlap guard did before anything was written. attempts > 1 means
              // the first computed layout overlapped and was recomputed with more room.
              ...(!fromCache
                ? { overlapGuard: { attempts: overlapAttempts, nodeSpacingUsed: spacingUsed, remaining: overlapRemaining } }
                : {}),
              algorithm: useRowsEngine ? "rows" : selectedAlgorithm,
              direction,
              confidence: selection.confidence,
              diagramTypeMatched: selection.diagramTypeMatched,
              metrics: {
                nodeCount: selection.metrics.nodeCount,
                edgeCount: selection.metrics.edgeCount,
                density: Number(selection.metrics.density.toFixed(3)),
                hasCycles: selection.metrics.hasCycles,
                isDAG: selection.metrics.isDAG,
                averageDegree: Number(selection.metrics.averageDegree.toFixed(2)),
              },
              selectionReason: reasonParts.length > 0 ? reasonParts.join("; ") : "default (linear chain)",
              fromCache,
              updatedObjects,
              failedUpdates: updateErrors.length,
              writeBackMethod,
              connectorsDrawn,
              computedBounds,
              ...(updateErrors.length > 0 ? { updateErrors } : {}),
              status
            });
          } catch (error) {
            return errorResult("auto_layout_diagram", error);
          }
        }
      );
    }
  },
  {
    name: "analyze_diagram",
    description: "Analyzes a diagram and recommends layout algorithm.",
    toolset: "read",
    isWrite: false,
    register(server, { client, config }) {
      registerTool(
        server,
        "analyze_diagram",
        {
          description: "Analyzes a diagram and recommends layout algorithm.",
          inputSchema: {
            // In the schema, so a proposal carrying something else ("DemoModel", the model's name, in a P1
            // run) is refused before it becomes a card rather than failing once approved.
            diagramIdentifier: z.string().regex(/^dg_\S+$/i, "a diagram identifier, dg_{GUID}").optional().describe("Diagram identifier (dg_{GUID})"),
            diagramResourcePath: z.string().optional().describe("OSLC resource path or absolute URL containing dg_{GUID}"),
            diagramId: z.union([z.string(), z.number()]).optional().describe("Legacy input. Prefer diagramIdentifier = dg_{GUID}."),
            diagramType: z.string().optional().describe("Diagram type hint (e.g. 'sequence', 'class', 'archimate', 'erd', 'bpmn') for more accurate recommendation.")
          }
        },
        async ({ diagramIdentifier, diagramResourcePath, diagramId, diagramType: diagramTypeHint }) => {
          try {
            const rawDiagramInput = diagramIdentifier ?? diagramResourcePath ?? diagramId;
            if (rawDiagramInput === undefined || rawDiagramInput === null) {
              return errorResult("analyze_diagram", "Missing diagram identifier. Pass diagramIdentifier (dg_{GUID}) or diagramResourcePath.");
            }

            const resolvedDiagramIdentifier = resolveDiagramIdentifierForLayoutInput(rawDiagramInput);
            if (!/^dg_/i.test(resolvedDiagramIdentifier)) {
              return errorResult(
                "analyze_diagram",
                `Diagram identifier '${resolvedDiagramIdentifier}' is not valid. Pass dcterms:identifier in dg_{GUID} format.`
              );
            }

            const objects = await getDiagramObjectsForLayout(client, config, resolvedDiagramIdentifier);
            const connectors = await getDiagramConnectorsForLayout(
              client,
              config,
              objects,
              resolvedDiagramIdentifier,
            );

            // The EA type and stereotype from the DB, as auto_layout_diagram reads them: the OSLC
            // summary has neither, and without the stereotypes this dry run called an ArchiMate
            // view "generic" while the real run laid it out by layers.
            const dbObjects = new Map<string, DiagramObject>();
            let dbDiagramType = "";
            const dbClient = dbClientFor(config, client);
            if (dbClient) {
              try {
                for (const dbObj of await dbClient.getDiagramObjects(resolvedDiagramIdentifier)) {
                  dbObjects.set(dbObj.elementGuid, dbObj);
                  dbDiagramType ||= dbObj.diagramType;
                }
              } catch {
                // The analysis still runs on the OSLC data alone.
              } finally {
                await dbClient.close();
              }
            }

            const elements: DiagramElement[] = objects.map(obj => {
              const db = dbObjects.get(String(obj.ElementID));
              return {
                id: String(obj.ElementID),
                label: obj.ElementName,
                type: db?.elementType || obj.ElementType,
                ...(db?.elementStereotype ? { stereotype: db.elementStereotype } : {}),
              };
            });

            const edges: DiagramEdge[] = connectors.map(conn => ({
              from: String(conn.SourceID),
              to: String(conn.TargetID),
            }));

            // Same policy the real run would install — a dry run that predicted the layout
            // under DIFFERENT rules than the write would be worse than no dry run.
            setEnginePolicy(await loadEnginePolicy());

            // Predict exactly what auto_layout_diagram would do — the point of a dry run
            // is to be able to trust it. The previous version returned a second "comprehensive"
            // recommendation naming engines that do not exist here (graphviz-circo,
            // elk-layered), and said nothing about the artifact profile or the container
            // engine, which are what actually decide the layout.
            const effectiveDiagramType = diagramTypeHint ?? dbDiagramType;
            const detection = resolveArtifactProfile({
              elements,
              ...(effectiveDiagramType ? { diagramType: effectiveDiagramType } : {})
            });
            const hints = profileLayoutHints(detection.profile);
            const selection = selector.selectAlgorithm(elements, edges, diagramTypeHint);

            const hasContainers = elements.some(el => isContainerType(el.type));
            // Mirrors the decision in auto_layout_diagram exactly: an interaction is never a
            // containment problem, and otherwise the profile's rule has the last word.
            const profileRules = await getLayoutRules(detection.profile);
            const profileEngine = selection.primaryAlgorithm === "sequence" ? "sequence" : profileRules.engine;
            const wouldUseRowsEngine = profileEngine === "rows";
            const blockMin = enginePolicy().unconnectedBlockMinElements;
            const isUnconnectedBlock = blockMin > 0 && edges.length === 0 && elements.length >= blockMin;
            const wouldUseContainerEngine =
              !wouldUseRowsEngine &&
              selection.primaryAlgorithm !== "sequence" &&
              (profileEngine === "container" ||
                (profileEngine !== "flat" && (hints.useContainerEngine || hasContainers || isUnconnectedBlock)));

            const layoutProfile = selection.primaryAlgorithm === "sequence"
              ? "sequence"
              : detection.profile;

            return textResult({
              diagramIdentifier: resolvedDiagramIdentifier,
              elements: elements.length,
              connectors: edges.length,
              artifactProfile: detection.profile,
              profileReason: detection.reason,
              profileConfidence: detection.confidence,
              // What will actually run, not a menu of options.
              layoutEngine: wouldUseRowsEngine ? "rows" : wouldUseContainerEngine ? "elk-container" : selection.primaryAlgorithm,
              layoutProfile,
              direction: selection.direction,
              containerTypesPresent: [...new Set(elements.filter(el => isContainerType(el.type)).map(el => el.type))],
              metrics: selection.metrics,
              confidence: selection.confidence,
              diagramTypeMatched: selection.diagramTypeMatched,
              note: elements.length === 0
                ? "Diagram is empty — nothing to lay out."
                : undefined
            });
          } catch (error) {
            return errorResult("analyze_diagram", error);
          }
        }
      );
    }
  },
  {
    name: "cache_stats",
    description: "Returns layout cache statistics.",
    toolset: "status",
    isWrite: false,
    register(server) {
      registerTool(
        server,
        "cache_stats",
        {
          description: "Returns layout cache statistics."
        },
        async () => {
          try {
            return textResult(await cache.getStats());
          } catch (error) {
            return errorResult("cache_stats", error);
          }
        }
      );
    }
  },
  {
    name: "invalidate_cache",
    description: "Invalidates layout cache for one diagram or all diagrams.",
    toolset: "write",
    isWrite: true,
    register(server) {
      registerTool(
        server,
        "invalidate_cache",
        {
          description: "Invalidates layout cache for one diagram or all diagrams.",
          inputSchema: {
            diagramId: z.number().int().positive().optional().describe("Optional diagram identifier.")
          }
        },
        async ({ diagramId }) => {
          try {
            await cache.invalidate(diagramId);
            return textResult({
              ok: true,
              scope: diagramId ? "diagram" : "all",
              ...(diagramId ? { diagramId } : {})
            });
          } catch (error) {
            return errorResult("invalidate_cache", error);
          }
        }
      );
    }
  },

  // ─── DB toolset ────────────────────────────────────────────────────────────
  // Requires EA_DB_SERVER + EA_DB_DATABASE env vars.
  // user/password optional — omit for Windows Integrated Authentication.
  // Provides direct MS SQL access to t_diagramobjects for diagram object
  // repositioning — not possible via OSLC API alone.
  // NOTE: t_diagramobjects has no ea_guid column. The composite identifier
  // is do_{Diagram_ID}_{Object_ID}, e.g. do_660_9292.

  {
    name: "ea_db_status",
    description:
      "Tests the direct MS SQL database connection and returns server version. " +
      "Use this to verify EA_DB_* credentials before calling other db tools. " + SPARX_DB_NOTICE,
    toolset: "db" as ToolsetId,
    isWrite: false,
     register(server, { config, client: pcs }) {
        server.registerTool(
          "ea_db_status",
          {
            description:
              "Tests the direct MS SQL database connection and returns server version. " +
              "Use this to verify EA_DB_* credentials before calling other db tools. " + SPARX_DB_NOTICE,
            inputSchema: {
              database: z
                .string()
                .min(1)
                .optional()
                .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
              password: z
                .string()
                .min(1)
                .optional()
                .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
            }
          },
          async ({ database, password }: any) => {
            if (!config.db) {
              return textResult({
                ok: false,
                error:
                  "DB not configured. Set EA_DB_SERVER and EA_DB_USER."
              });
            }
            const client = dbClientFor(config, pcs, database, password);
            if (!client) {
              return textResult({ ok: false, error: "Database not specified. Provide 'database' parameter, e.g. database='EA_SMART_VA'." });
            }
            try {
              const version = await client.testConnection();
              return textResult({ ok: true, database: database || config.db.database, sqlServerVersion: version });
            } catch (error) {
             return errorResult("ea_db_status", error);
           } finally {
             await client.close();
           }
         }
       );
     }
  },

  {
    name: "ea_db_get_diagram_objects",
    description:
      "Returns all diagram objects for a diagram directly from the MS SQL database, " +
      "including do_{GUID} identifiers, element names, types, and pixel coordinates. " +
      "Use this when you need do_{GUID} to call ea_db_move_diagram_object or ea_db_move_diagram_objects. " +
      "Requires DB toolset (EA_DB_* env vars).",
    toolset: "db" as ToolsetId,
    isWrite: false,
    register(server, { config, client: pcs }) {
      server.registerTool(
        "ea_db_get_diagram_objects",
        {
          description:
            "Returns all diagram objects for a diagram directly from the MS SQL database, " +
            "including do_{GUID} identifiers, element names, types, and pixel coordinates. " +
            "Use this when you need do_{GUID} to call ea_db_move_diagram_object.",
           inputSchema: {
             diagramGuid: z
               .string()
               .min(1)
               .describe("Diagram identifier, e.g. dg_{679A3687-0241-4c3b-A1C3-B2ADB06EBC9A}."),
             database: z
               .string()
               .min(1)
               .optional()
               .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
             password: z
               .string()
               .min(1)
               .optional()
               .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
           }
         },
         async ({ diagramGuid, database, password }: any) => {
          if (!config.db) {
            return textResult({
              ok: false,
              error: "DB not configured. Set EA_DB_SERVER, EA_DB_USER, EA_DB_PASSWORD."
            });
          }
          const client = dbClientFor(config, pcs, database, password);
          if (!client) {
            return textResult({
              ok: false,
              error: "Database not specified. Provide 'database' parameter, e.g. database='EA_SMART_VA'."
            });
          }
          try {
            const objects = await client.getDiagramObjects(diagramGuid);
            return textResult({ diagramGuid, database: database || config.db.database, count: objects.length, objects });
          } catch (error) {
            return errorResult("ea_db_get_diagram_objects", error);
          } finally {
            await client.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_get_element_connectors",
    description:
      "Every relationship touching one or more elements, WITH ITS DIRECTION — whether or not it is " +
      "drawn on any diagram. This is the tool for READING an existing model: OSLC's linkedresources/ " +
      "is symmetric (A lists B and B lists A, with nothing saying which way the arrow points), so " +
      "anything built on it has to guess the direction and a wrong guess silently reverses the edge. " +
      "Returns source and target by name and GUID, the connector type and stereotype, and SeqNo — " +
      "which on a sequence diagram is the message order and is exposed nowhere else. " +
      "Requires DB toolset (EA_DB_* env vars).",
    toolset: "db" as ToolsetId,
    isWrite: false,
    register(server, { config, client: pcs }) {
      server.registerTool(
        "ea_db_get_element_connectors",
        {
          description:
            "All relationships touching the given elements, with authoritative direction, type and SeqNo. " +
            "Includes relationships not drawn on any diagram. Each carries sourceEnd and targetEnd " +
            "(multiplicity, role, aggregation none|shared|composite, navigable navigable|non-navigable|unspecified) " +
            "and connectorDirection as EA stores it (\"Source -> Destination\", \"Bi-Directional\", \"Unspecified\"); " +
            "`direction` is outgoing/incoming relative to the elements you passed. Any number of elements.",
          inputSchema: {
            elementIdentifiers: z
              .array(z.string().min(1))
              .min(1)
              .describe("Element identifiers, e.g. ['el_{GUID}', 'el_{GUID}']. Edges leading OUTSIDE this set are included — that is usually where the rest of the model is."),
            database: z.string().min(1).optional()
              .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
            password: z.string().min(1).optional()
              .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
          }
        },
        async ({ elementIdentifiers, database, password }: any) => {
          if (!config.db) {
            return textResult({ ok: false, error: "DB not configured. Set EA_DB_SERVER." });
          }
          const client = dbClientFor(config, pcs, database, password);
          if (!client) {
            return textResult({ ok: false, error: "Database not specified. Provide 'database'." });
          }
          try {
            const connectors = await client.getElementConnectors(elementIdentifiers);
            const outgoing = connectors.filter(c => c.direction === "outgoing").length;
            return textResult({
              elements: elementIdentifiers.length,
              database: database || config.db.database,
              count: connectors.length,
              outgoing,
              incoming: connectors.length - outgoing,
              connectors
            });
          } catch (error) {
            return errorResult("ea_db_get_element_connectors", error);
          } finally {
            await client.close();
          }
        }
      );
    }
  },
  {
    name: "ea_db_get_element_features",
    description:
      "Attributes, operations and enumeration values of many elements in one call, from the repository. " +
      "Requires DB toolset (EA_DB_* env vars).",
    toolset: "db" as ToolsetId,
    isWrite: false,
    register(server, { config, client: pcs }) {
      server.registerTool(
        "ea_db_get_element_features",
        {
          description:
            "Attributes, operations and enumeration values of the given elements, read from t_attribute, " +
            "t_attributetag, t_operation and t_operationparams. Per attribute: type, classifierGuid, stereotype, " +
            "scope, lowerBound/upperBound, length/precision/scale, default, isStatic, isCollection, isOrdered, " +
            "allowDuplicates, notes, position and tags. Per operation: stereotype, returnType and parameters. " +
            "An Enumeration's values are its attributes. Values are raw: on a table, EA keeps a «column»'s NOT NULL " +
            "in allowDuplicates and its keys as «PK»/«FK» operations whose parameters name the columns. " +
            "ea_get_element_attributes (OSLC) gives only name, type, visibility and default.",
          inputSchema: {
            elementIdentifiers: z
              .array(z.string().min(1))
              .min(1)
              .describe("Element identifiers, e.g. ['el_{GUID}']. Any number; read in batches."),
            database: z.string().min(1).optional()
              .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
            password: z.string().min(1).optional()
              .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
          }
        },
        async ({ elementIdentifiers, database, password }: any) => {
          if (!config.db) {
            return textResult({ ok: false, error: "DB not configured. Set EA_DB_SERVER." });
          }
          const client = dbClientFor(config, pcs, database, password);
          if (!client) {
            return textResult({ ok: false, error: "Database not specified. Provide 'database'." });
          }
          try {
            const elements = await client.getElementFeatures(elementIdentifiers);
            const found = new Set(elements.map(e => toEaGuid(e.elementGuid)));
            const notFound = (elementIdentifiers as string[]).filter(g => !found.has(toEaGuid(g)));
            return textResult({
              database: database || config.db.database,
              count: elements.length,
              ...(notFound.length ? { notFound } : {}),
              elements
            });
          } catch (error) {
            return errorResult("ea_db_get_element_features", error);
          } finally {
            await client.close();
          }
        }
      );
    }
  },
  {
    name: "ea_db_get_package_changes",
    description:
      "Whether a package subtree changed since it was last read: counts, newest modification date and a checksum. " +
      "Requires DB toolset (EA_DB_* env vars).",
    toolset: "db" as ToolsetId,
    isWrite: false,
    register(server, { config, client: pcs }) {
      server.registerTool(
        "ea_db_get_package_changes",
        {
          description:
            "A cheap probe of a package and everything under it: elementCount, packageCount, diagramCount, " +
            "connectorCount (relationships with an end in the subtree), attributeCount, lastModified (newest " +
            "ModifiedDate of elements, packages and diagrams; ISO 8601 in the repository's local time) and a checksum " +
            "that changes when anything in the subtree changes, deletions and relationship edits included. Keep " +
            "lastModified and checksum from the last read; when either differs, the model changed. With `since` " +
            "(pass a lastModified you kept) it also lists the elements modified after it, newest first. A changed or " +
            "deleted relationship changes only the checksum: EA records no modification date for relationships.",
          inputSchema: {
            packageIdentifier: z.string().min(1)
              .describe("pk_{GUID} of the package, or mr_{GUID} of a model root."),
            since: z.string().min(1).optional()
              .describe("e.g. 2026-11-10T08:27:36 — no zone, as lastModified comes back."),
            database: z.string().min(1).optional()
              .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
            password: z.string().min(1).optional()
              .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
          }
        },
        async ({ packageIdentifier, since, database, password }: any) => {
          if (!config.db) {
            return textResult({ ok: false, error: "DB not configured. Set EA_DB_SERVER." });
          }
          const client = dbClientFor(config, pcs, database, password);
          if (!client) {
            return textResult({ ok: false, error: "Database not specified. Provide 'database'." });
          }
          try {
            const changes = await client.getPackageChanges(packageIdentifier, since);
            if (!changes) {
              return errorResult("ea_db_get_package_changes", `No package ${packageIdentifier} in this repository.`);
            }
            return textResult({ database: database || config.db.database, ...changes });
          } catch (error) {
            return errorResult("ea_db_get_package_changes", error);
          } finally {
            await client.close();
          }
        }
      );
    }
  },
  {
    name: "ea_db_get_diagram_links",
    description:
      "Returns the connectors DRAWN on a diagram (rows of t_diagramlinks) with their Geometry, " +
      "Style, Path and t_connector.SeqNo. Use it to inspect how EA actually stores a diagram's " +
      "lines — which edge each leaves from, which endpoints the style binds to, and what order " +
      "sequence messages carry. Requires DB toolset (EA_DB_* env vars).",
    toolset: "db" as ToolsetId,
    isWrite: false,
    register(server, { config, client: pcs }) {
      server.registerTool(
        "ea_db_get_diagram_links",
        {
          description:
            "Connectors drawn on a diagram, with Geometry, Style, Path and SeqNo, straight from t_diagramlinks.",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, e.g. dg_{GUID}."),
            database: z.string().min(1).optional()
              .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
            password: z.string().min(1).optional()
              .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
          }
        },
        async ({ diagramGuid, database, password }: any) => {
          if (!config.db) {
            return textResult({ ok: false, error: "DB not configured. Set EA_DB_SERVER." });
          }
          const client = dbClientFor(config, pcs, database, password);
          if (!client) {
            return textResult({ ok: false, error: "Database not specified. Provide 'database'." });
          }
          try {
            const links = await client.getDiagramLinks(diagramGuid);
            return textResult({
              diagramGuid, database: database || config.db.database,
              count: links.length, links
            });
          } catch (error) {
            return errorResult("ea_db_get_diagram_links", error);
          } finally {
            await client.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_get_diagram_stats",
    description:
      "Returns object count and link count for a diagram directly from MS SQL. " +
      "Faster than loading all objects when you only need counts.",
    toolset: "db" as ToolsetId,
    isWrite: false,
    register(server, { config, client: pcs }) {
       server.registerTool(
         "ea_db_get_diagram_stats",
         {
           description:
             "Returns object count and link count for a diagram directly from MS SQL. " +
             "Faster than loading all objects when you only need counts.",
           inputSchema: {
             diagramGuid: z
               .string()
               .min(1)
               .describe("Diagram identifier, e.g. dg_{...}."),
             database: z
               .string()
               .min(1)
               .optional()
               .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
             password: z
               .string()
               .min(1)
               .optional()
               .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
           }
         },
         async ({ diagramGuid, database, password }: any) => {
           if (!config.db) {
             return textResult({
               ok: false,
               error: "DB not configured. Set EA_DB_SERVER, EA_DB_USER, EA_DB_PASSWORD."
             });
           }
           const client = dbClientFor(config, pcs, database, password);
           if (!client) {
             return textResult({
               ok: false,
               error: "Database not specified. Provide 'database' parameter, e.g. database='EA_SMART_VA'."
             });
           }
           try {
             const stats = await client.getDiagramStats(diagramGuid);
             return textResult({ diagramGuid, database: database || config.db.database, ...stats });
           } catch (error) {
             return errorResult("ea_db_get_diagram_stats", error);
           } finally {
             await client.close();
           }
         }
       );
    }
  },

  {
    name: "ea_db_render_diagram",
    description:
      "Draws a diagram as a picture, straight from the repository, so you can SEE what you built: elements in " +
      "the wrong lane or frame, a connector that detours around half the canvas, a label that does not fit, a " +
      "view that is technically overlap-free but does not read. Call it after auto_layout_diagram or after " +
      "placing elements. It is a schematic, not EA's own rendering — no profile icons, themes or EA fonts — but " +
      "every position, size, frame and connector route is exactly what EA reads, so a defect in the picture is " +
      "a defect in the model. Read-only. Requires the db toolset.",
    toolset: "db",
    isWrite: false,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_render_diagram",
        {
          description:
            "Schematic picture (PNG) of a diagram from repository geometry — check a layout visually. Read-only.",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, dg_{GUID}."),
            format: z
              .enum(["png", "svg"])
              .default("png")
              .describe("png (default) returns an image you can look at; svg returns the drawing as markup."),
            maxEdge: z
              .number()
              .int()
              .min(400)
              .max(4096)
              .default(1600)
              .describe("Longest side of the PNG in pixels. Large diagrams are scaled down to fit; raise it when text comes out too small."),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ diagramGuid, format, maxEdge, database, password }) => {
          if (!config.db) return errorResult("ea_db_render_diagram", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_render_diagram", "Database not specified.");
          try {
            const preview = await renderDiagramPreview(db, diagramGuid, { format, zoom: DIAGRAM_PREVIEW_ZOOM, maxEdge });
            const summary = {
              diagramGuid: preview.diagram.diagramGuid,
              name: preview.diagram.name,
              diagramType: preview.diagram.diagramType,
              ...(preview.diagram.profileType ? { profileType: preview.diagram.profileType } : {}),
              drawn: preview.drawn,
              ...(preview.skipped.objects || preview.skipped.links ? { skipped: preview.skipped } : {}),
              canvas: preview.canvas,
              ...(preview.png
                ? { image: { width: preview.png.width, height: preview.png.height, scale: round2(preview.png.scale) } }
                : {}),
              ...(preview.png && preview.png.scale < SMALL_TEXT_SCALE
                ? { hint: `Scaled to ${round2(preview.png.scale)}x to fit ${maxEdge}px; raise maxEdge (up to 4096) if labels are hard to read.` }
                : {}),
              note: "Schematic preview drawn from t_diagramobjects / t_diagramlinks, not EA's rendering."
            };
            return preview.png
              ? imageResult(summary, preview.png.png)
              : textResult({ ...summary, svg: preview.svg });
          } catch (error) {
            return errorResult("ea_db_render_diagram", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_move_diagram_object",
    description:
      "Moves / resizes a single diagram object in MS SQL t_diagramobjects. " +
      "Address it by diagramGuid + elementGuid, or by diagramObjectId (do_{Diagram_ID}_{Object_ID}) from ea_db_get_diagram_objects. " +
      "Coordinates are logical pixels, positive Y top-down. " +
      "Changes are visible after EA refreshes the diagram.",
    toolset: "db" as ToolsetId,
    isWrite: true,
    register(server, { config, client: pcs }) {
       server.registerTool(
         "ea_db_move_diagram_object",
         {
           description:
             "Moves / resizes a single diagram object in MS SQL t_diagramobjects. " +
             "Address it by diagramGuid + elementGuid, or by diagramObjectId from ea_db_get_diagram_objects.",
           inputSchema: {
             diagramObjectId: z
               .string()
               .min(1)
               .optional()
               .describe("Diagram object identifier from ea_db_get_diagram_objects, e.g. do_660_9292. Alternative to diagramGuid + elementGuid."),
             diagramGuid: z.string().min(1).optional().describe("Diagram identifier, e.g. dg_{GUID}. Use with elementGuid."),
             elementGuid: z.string().min(1).optional().describe("Element identifier, e.g. el_{GUID}. Use with diagramGuid."),
             left: z.number().int().describe("Left edge in logical pixels (positive x)."),
             top: z.number().int().describe("Top edge in logical pixels (positive y, top-down)."),
             width: z.number().int().min(10).describe("Width in logical pixels."),
             height: z.number().int().min(10).describe("Height in logical pixels."),
             database: z
               .string()
               .min(1)
               .optional()
               .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
             password: z
               .string()
               .min(1)
               .optional()
               .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
           }
         },
         async ({ diagramObjectId, diagramGuid, elementGuid, left, top, width, height, database, password }: any) => {
           if (!config.db) {
             return textResult({
               ok: false,
               error: "DB not configured. Set EA_DB_SERVER and EA_DB_USER."
             });
           }
           const client = dbClientFor(config, pcs, database, password);
           if (!client) {
             return textResult({
               ok: false,
               error: "Database not specified. Provide 'database' parameter, e.g. database='EA_SMART_VA'."
             });
           }
           try {
             if (!diagramObjectId) {
               if (!diagramGuid || !elementGuid) {
                 return errorResult("ea_db_move_diagram_object", "Pass diagramObjectId, or both diagramGuid and elementGuid.");
               }
               const moved = await client.setDiagramGeometry(
                 diagramGuid, [{ elementGuid, bounds: { left, top, width, height } }], { placeMissing: false });
               if (!moved.diagramFound) return errorResult("ea_db_move_diagram_object", `Diagram ${diagramGuid} not found.`);
               const r = moved.results[0];
               return textResult({
                 ok: r?.action === "moved", diagramGuid, elementGuid,
                 database: database || config.db.database,
                 ...(r?.reason ? { reason: r.reason } : {}),
                 bounds: { left, top, right: left + width, bottom: top + height, width, height }
               });
             }
             const rowsAffected = await client.moveDiagramObject(diagramObjectId, {
               left,
               top,
               width,
               height
             });
             return textResult({
               ok: rowsAffected > 0,
               diagramObjectId,
               database: database || config.db.database,
               rowsAffected,
               bounds: { left, top, right: left + width, bottom: top + height, width, height }
             });
           } catch (error) {
             return errorResult("ea_db_move_diagram_object", error);
           } finally {
             await client.close();
           }
         }
       );
    }
  },

  {
    name: "ea_db_move_diagram_objects",
    description:
      "Bulk-moves multiple diagram objects in a single SQL transaction. " +
      "Address objects by elementGuid (with diagramGuid), or by diagramObjectId (do_{Diagram_ID}_{Object_ID}) from ea_db_get_diagram_objects. " +
      "All moves succeed or all are rolled back. " +
      "Ideal for applying auto-layout results to an entire diagram.",
    toolset: "db" as ToolsetId,
    isWrite: true,
    register(server, { config, client: pcs }) {
       server.registerTool(
         "ea_db_move_diagram_objects",
         {
           description:
             "Bulk-moves multiple diagram objects in a single SQL transaction. " +
             "All moves succeed or all are rolled back. Address objects by elementGuid (+ diagramGuid) or by diagramObjectId.",
           inputSchema: {
             diagramGuid: z.string().min(1).optional()
               .describe("Diagram identifier, e.g. dg_{GUID}. Required when moves use elementGuid."),
             moves: z
               .array(
                 z.object({
                   diagramObjectId: z
                     .string()
                     .min(1)
                     .optional()
                     .describe("do_{Diagram_ID}_{Object_ID} from ea_db_get_diagram_objects, e.g. do_660_9292."),
                   elementGuid: z.string().min(1).optional()
                     .describe("Element identifier, e.g. el_{GUID}. Alternative to diagramObjectId (needs diagramGuid)."),
                   left: z.number().int().describe("Left edge in logical pixels."),
                   top: z.number().int().describe("Top edge in logical pixels (positive, top-down)."),
                   width: z.number().int().min(10).describe("Width in logical pixels."),
                   height: z.number().int().min(10).describe("Height in logical pixels.")
                 })
               )
               .min(1)
               .describe("Array of diagram object moves."),
             database: z
               .string()
               .min(1)
               .optional()
               .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
             password: z
               .string()
               .min(1)
               .optional()
               .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
           }
         },
         async ({ diagramGuid, moves, database, password }: any) => {
           if (!config.db) {
             return textResult({
               ok: false,
               error: "DB not configured. Set EA_DB_SERVER and EA_DB_USER."
             });
           }
           const client = dbClientFor(config, pcs, database, password);
           if (!client) {
             return textResult({
               ok: false,
               error: "Database not specified. Provide 'database' parameter, e.g. database='EA_SMART_VA'."
             });
           }
           try {
             const byElement = (moves as any[]).filter((m: any) => !m.diagramObjectId);
             if (byElement.length > 0) {
               if (byElement.length !== moves.length) {
                 return errorResult("ea_db_move_diagram_objects", "Address every move the same way: all by diagramObjectId, or all by elementGuid.");
               }
               if (!diagramGuid || byElement.some((m: any) => !m.elementGuid)) {
                 return errorResult("ea_db_move_diagram_objects", "Moves by elementGuid need diagramGuid and an elementGuid on every move.");
               }
               const moved = await client.setDiagramGeometry(
                 diagramGuid,
                 byElement.map((m: any) => ({ elementGuid: m.elementGuid, bounds: { left: m.left, top: m.top, width: m.width, height: m.height } })),
                 { placeMissing: false });
               if (!moved.diagramFound) return errorResult("ea_db_move_diagram_objects", `Diagram ${diagramGuid} not found.`);
               const skipped = moved.results.filter(r => r.action === "skipped");
               return textResult({
                 ok: skipped.length === 0,
                 database: database || config.db.database,
                 moveCount: moves.length,
                 moved: moved.results.length - skipped.length,
                 ...(skipped.length ? { skipped } : {})
               });
             }
             const rowsAffected = await client.moveDiagramObjects(
               (moves as any[]).map((m: any) => ({
                 diagramObjectId: m.diagramObjectId,
                 bounds: { left: m.left, top: m.top, width: m.width, height: m.height }
               }))
             );
             return textResult({
               ok: rowsAffected > 0,
               database: database || config.db.database,
               moveCount: moves.length,
               rowsAffected
             });
           } catch (error) {
             return errorResult("ea_db_move_diagram_objects", error);
           } finally {
             await client.close();
           }
         }
       );
    }
  },

  // ─── ea_db_create_model_root ───────────────────────────────────────────────

  {
    name: "ea_db_create_model_root",
    description:
      "Creates a new model root package (Parent_ID=0) directly in t_package via MS SQL. " +
      "Model roots are the top-level containers visible in the EA Project Browser root. " +
      "OSLC API cannot create model roots — this is the only way to do it programmatically. " +
      "Returns the DB-created mr_{GUID}; before using it in OSLC writes, re-fetch the root via ea_find_model_roots to get the OSLC-recognized mr_{GUID}. " +
      "Requires DB toolset (EA_DB_* env vars). EA must reload the project to see the new root.",
    toolset: "db" as ToolsetId,
    isWrite: true,
    register(server, { config, client: pcs }) {
       server.registerTool(
         "ea_db_create_model_root",
         {
           description:
             "Creates a new model root package (Parent_ID=0) directly in t_package via MS SQL. " +
             "Returns the DB-created mr_{GUID}. After creation, call ea_find_model_roots again and use the OSLC-recognized mr_{GUID} for ea_create_package. " +
             "EA must reload the project (File → Reload Project) to see the new root.",
           inputSchema: {
             name: z
               .string()
               .min(1)
               .describe("Display name of the new model root package, e.g. 'Example2'."),
             notes: z
               .string()
               .optional()
               .describe("Optional description / notes for the model root."),
             guid: z
               .string()
               .optional()
               .describe(
                 "Optional explicit GUID (bare or braced). A new UUID is generated if omitted. " +
                 "Example: 'A1B2C3D4-E5F6-7890-ABCD-EF1234567890'."
               ),
             database: z
               .string()
               .min(1)
               .optional()
               .describe("Database name. Defaults to EA_DB_DATABASE, then to the active model."),
             password: z
               .string()
               .min(1)
               .optional()
               .describe("DB password. If omitted, uses EA_DB_PASSWORD env var.")
           }
         },
         async ({ name, notes, guid, database, password }: any) => {
           if (!config.db) {
             return textResult({
               ok: false,
               error: "DB not configured. Set EA_DB_SERVER and EA_DB_USER."
             });
           }
           const client = dbClientFor(config, pcs, database, password);
           if (!client) {
             return textResult({
               ok: false,
               error: "Database not specified. Provide 'database' parameter, e.g. database='EA_SMART_VA'."
             });
           }
           try {
             const created = await client.createModelRoot(name, guid, notes);
             return textResult({
               ok: true,
               name,
               database: database || config.db.database,
               packageId: created.packageId,
               eaGuid: created.eaGuid,
               mrIdentifier: created.mrIdentifier,
               requiresOslcRefetch: true,
               nextStep: "Call ea_find_model_roots to obtain the OSLC-recognized mr_{GUID} before ea_create_package.",
               note: "EA clients must reload the project (File → Reload Project) to see the new model root. Do not use the DB-created mrIdentifier directly as parentResourceIdentifier for OSLC writes."
             });
           } catch (error) {
             return errorResult("ea_db_create_model_root", error);
           } finally {
             await client.close();
           }
         }
       );
    }
  },


  {
    name: "ea_db_style_diagram_objects",
    description: "Sets fill, line and font colour of elements on a diagram. Colours are given as #RRGGBB and converted to EA's own encoding. Existing style is merged, never replaced.",
    toolset: "db",
    isWrite: true,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_style_diagram_objects",
        {
          description: "Colour elements on a diagram (#RRGGBB)",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, e.g. dg_{GUID}."),
            items: z.array(z.object({
              elementGuid: z.string().min(1).describe("Element identifier, e.g. el_{GUID}."),
              fillColor: z.string().optional().describe("Background, e.g. '#FFF2CC'."),
              lineColor: z.string().optional().describe("Border colour."),
              fontColor: z.string().optional().describe("Caption colour.")
            })).min(1),
            database: z.string().min(1).optional().describe("Database name, e.g. DemoModel."),
            password: z.string().min(1).optional()
          }
        },
        async ({ diagramGuid, items, database, password }:
               { diagramGuid: string; items: Array<{ elementGuid: string; fillColor?: string | undefined;
                 lineColor?: string | undefined; fontColor?: string | undefined }>;
                 database?: string | undefined; password?: string | undefined }) => {
          if (!config.db) return errorResult("ea_db_style_diagram_objects", "DB toolset not configured (EA_DB_*).");
          const client = dbClientFor(config, pcs, database, password);
          if (!client) return errorResult("ea_db_style_diagram_objects", "Could not create DB client.");
          try {
            // EA stores colour as a COLORREF (red + green*256 + blue*65536 — the reverse of
            // HTML byte order); toColorRef converts. One read + one transactional write for
            // the whole call, instead of a read and a write per object.
            const inputs: GeometryInput[] = items.map(item => {
              const style: Record<string, number> = {};
              const fill = toColorRef(item.fillColor), line = toColorRef(item.lineColor), font = toColorRef(item.fontColor);
              if (fill !== undefined) style.BCol = fill;
              if (line !== undefined) style.LCol = line;
              if (font !== undefined) style.FCol = font;
              return { elementGuid: item.elementGuid, style };
            });
            const result = await client.setDiagramGeometry(diagramGuid, inputs, { placeMissing: false });
            if (!result.diagramFound) return errorResult("ea_db_style_diagram_objects", `Diagram ${diagramGuid} not found.`);
            const skipped = result.results.filter(r => r.action === "skipped");
            return textResult({ ok: true, diagramGuid, styled: result.results.length - skipped.length,
              ...(skipped.length ? { notOnDiagram: skipped.map(s => s.elementGuid) } : {}) });
          } catch (error) {
            return errorResult("ea_db_style_diagram_objects", error);
          } finally {
            await client.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_set_diagram_geometry",
    description:
      "Places, moves, restacks and restyles elements on a diagram in ONE transaction, addressed by element GUID. " +
      "Use it to apply a layout the caller computed itself (swimlanes, overview grids). Elements not yet on the " +
      "diagram are placed when placeMissing=true (with a fresh DUID, so connectors can attach). " +
      "Coordinates are logical pixels, positive Y top-down. Requires the db toolset.",
    toolset: "db",
    isWrite: true,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_set_diagram_geometry",
        {
          description:
            "Place / move / z-order / style elements on a diagram in one transaction (by el_ GUID).",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, e.g. dg_{GUID}."),
            placeMissing: z.boolean().default(false)
              .describe("Insert elements that are not on the diagram yet (needs left/top/width/height). Default false: they are reported as skipped."),
            items: z.array(z.object({
              elementGuid: z.string().min(1).describe("Element identifier, e.g. el_{GUID}."),
              left: z.number().int().optional().describe("Left edge (logical px)."),
              top: z.number().int().optional().describe("Top edge (logical px, positive, top-down)."),
              width: z.number().int().min(1).optional(),
              height: z.number().int().min(1).optional(),
              sequence: z.number().int().optional().describe("z-order: a HIGHER value is drawn FURTHER BACK (containers ~900-1000, leaves 1-5)."),
              fillColor: z.union([z.string(), z.number().int()]).optional().describe("Background: '#RRGGBB' or an EA colour integer."),
              lineColor: z.union([z.string(), z.number().int()]).optional().describe("Border: '#RRGGBB' or an EA colour integer."),
              fontColor: z.union([z.string(), z.number().int()]).optional().describe("Caption: '#RRGGBB' or an EA colour integer."),
              style: z.record(z.string(), z.union([z.string(), z.number()])).optional()
                .describe("Other ObjectStyle keys to merge, e.g. {NSL: 0, BFol: -1}. DUID is never changed.")
            })).min(1),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ diagramGuid, placeMissing, items, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_set_diagram_geometry", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_set_diagram_geometry", "Database not specified.");
          try {
            const inputs: GeometryInput[] = (items as any[]).map((it: any) => {
              const hasAll = [it.left, it.top, it.width, it.height].every(v => v !== undefined);
              const hasAny = [it.left, it.top, it.width, it.height].some(v => v !== undefined);
              if (hasAny && !hasAll) throw new Error(`${it.elementGuid}: give all of left, top, width, height — or none.`);
              const style: Record<string, string | number> = { ...(it.style ?? {}) };
              const fill = toColorRef(it.fillColor), line = toColorRef(it.lineColor), font = toColorRef(it.fontColor);
              if (fill !== undefined) style.BCol = fill;
              if (line !== undefined) style.LCol = line;
              if (font !== undefined) style.FCol = font;
              return {
                elementGuid: it.elementGuid,
                ...(hasAll ? { bounds: { left: it.left, top: it.top, width: it.width, height: it.height } } : {}),
                ...(it.sequence !== undefined ? { sequence: it.sequence } : {}),
                ...(Object.keys(style).length ? { style } : {})
              };
            });
            const result = await db.setDiagramGeometry(diagramGuid, inputs, { placeMissing: !!placeMissing });
            if (!result.diagramFound) return errorResult("ea_db_set_diagram_geometry", `Diagram ${diagramGuid} not found.`);
            const count = (a: string) => result.results.filter(r => r.action === a).length;
            const skipped = result.results.filter(r => r.action === "skipped");
            return textResult({
              ok: skipped.length === 0,
              diagramGuid,
              placed: count("placed"),
              moved: count("moved"),
              ...(skipped.length ? { skipped } : {}),
              transactions: result.transactions
            });
          } catch (error) {
            return errorResult("ea_db_set_diagram_geometry", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_draw_diagram_links",
    description:
      "Draws the model's relationships on a diagram without moving anything: every connector whose two ends " +
      "are on the diagram gets a diagram link attached to the facing edges of its shapes. Shapes without a DUID " +
      "get one first. Connectors already drawn are left alone unless redraw=true. Use after placing elements " +
      "with ea_db_set_diagram_geometry; auto_layout_diagram does the same as part of a full layout. Requires the db toolset.",
    toolset: "db",
    isWrite: true,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_draw_diagram_links",
        {
          description: "Draw every model connector between elements on a diagram (no layout change).",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, e.g. dg_{GUID}."),
            redraw: z.boolean().default(false)
              .describe("Also recompute connectors already drawn (discards their hand routing). Default false."),
            excludeTypes: z.array(z.string().min(1)).default([])
              .describe("Connector types not to draw, e.g. ['Aggregation'] when membership is shown by nesting."),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ diagramGuid, redraw, excludeTypes, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_draw_diagram_links", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_draw_diagram_links", "Database not specified.");
          try {
            const r = await db.drawDiagramLinks(diagramGuid, { redraw: !!redraw, excludeTypes: excludeTypes ?? [] });
            if (!r.diagramFound) return errorResult("ea_db_draw_diagram_links", `Diagram ${diagramGuid} not found.`);
            return textResult({
              ok: true, diagramGuid,
              drawn: r.drawn, redrawn: r.redrawn, alreadyDrawn: r.alreadyDrawn, duidsAdded: r.duidsAdded,
              ...(r.skipped.length ? { skipped: r.skipped } : {}),
              transactions: r.transactions
            });
          } catch (error) {
            return errorResult("ea_db_draw_diagram_links", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_set_element_properties",
    description:
      "Sets what OSLC cannot on existing elements, in ONE transaction: a PROFILE stereotype that EA really " +
      "binds (t_object.Stereotype + the t_xref FQName row — OSLC stores a stereotype as text only, so " +
      "BPMN2.0/ArchiMate/EAREQ shapes never appear), the owning element (ParentID: e.g. Lane under Pool, " +
      "activity under its process) and the classifier (Classifier: e.g. a BPMN Lane «represents» a role). " +
      "Requires the db toolset.",
    toolset: "db",
    isWrite: true,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_set_element_properties",
        {
          description: "Profile stereotype (+t_xref), ParentID and Classifier on elements, one transaction.",
          inputSchema: {
            items: z.array(z.object({
              elementGuid: z.string().min(1).describe("Element identifier, e.g. el_{GUID}."),
              stereotype: z.string().min(1).optional()
                .describe("'Profile::Name' (e.g. 'BPMN2.0::StartEvent', 'EAREQ::FunctionalRequirement') or a plain name. Replaces the current stereotype."),
              parentElementGuid: z.string().min(1).nullable().optional()
                .describe("el_{GUID} of the owning element; null detaches it (ParentID = 0)."),
              classifierGuid: z.string().min(1).nullable().optional()
                .describe("el_{GUID} of the classifier; null clears it.")
            })).min(1),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ items, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_set_element_properties", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_set_element_properties", "Database not specified.");
          try {
            const r = await db.setElementProperties(items);
            const failed = r.results.filter(x => !x.applied);
            return textResult({
              ok: failed.length === 0,
              applied: r.results.length - failed.length,
              ...(failed.length ? { notApplied: failed.map(f => ({ ...f, reason: "Element (or the referenced parent/classifier) not found" })) } : {}),
              transactions: r.transactions,
              note: "EA clients show the change after reloading the diagram/package."
            });
          } catch (error) {
            return errorResult("ea_db_set_element_properties", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_set_connector_properties",
    description:
      "Changes what OSLC cannot on existing connectors, in ONE transaction: the type (e.g. Dependency → " +
      "Abstraction, which OSLC refuses to create), SubType (UseCase + 'Includes'/'Extends' renders «include»/" +
      "«extend»; Aggregation + 'Strong' is a composition), the Name label, and a PROFILE stereotype EA really " +
      "binds (t_connector.Stereotype + t_xref FQName, e.g. 'BPMN2.0::SequenceFlow'). Select connectors ONE way: " +
      "connectorGuids, between (source→target pairs) or amongElements (both ends in the set), optionally " +
      "narrowed by matchType / matchName. Requires the db toolset.",
    toolset: "db",
    isWrite: true,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_set_connector_properties",
        {
          description:
            "Connector type / SubType / Name / profile stereotype / end multiplicity, role and aggregation, one " +
            "transaction. The ends take the shape ea_db_get_element_connectors returns; navigability is not written.",
          inputSchema: {
            connectorGuids: z.array(z.string().min(1)).optional().describe("con_{GUID} identifiers."),
            between: z.array(z.object({
              sourceGuid: z.string().min(1).describe("el_{GUID} the connector starts at."),
              targetGuid: z.string().min(1).describe("el_{GUID} the connector ends at.")
            })).optional().describe("Connectors running from source to target."),
            amongElements: z.array(z.string().min(1)).optional()
              .describe("el_{GUID}s — every connector with BOTH ends in this set (max 900)."),
            matchType: z.string().min(1).optional().describe("Only connectors of this current type (between/amongElements)."),
            matchName: z.string().optional().describe("Only connectors with this current Name (between/amongElements)."),
            set: z.object({
              connectorType: z.string().min(1).optional().describe("New EA connector type, e.g. 'Abstraction'."),
              subType: z.string().nullable().optional().describe("New SubType, e.g. 'Includes', 'Extends', 'Strong'; null or empty clears it."),
              stereotype: z.string().min(1).optional().describe("'Profile::Name' or a plain name, e.g. 'BPMN2.0::SequenceFlow', 'trace'."),
              name: z.string().optional().describe("New Name label; empty string clears it."),
              sourceEnd: connectorEndSchema.optional().describe("The source end's multiplicity, role, aggregation."),
              targetEnd: connectorEndSchema.optional().describe("The target end's multiplicity, role, aggregation.")
            }).describe("What to change."),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ connectorGuids, between, amongElements, matchType, matchName, set, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_set_connector_properties", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_set_connector_properties", "Database not specified.");
          try {
            const targets = await db.resolveConnectors({ connectorGuids, between, amongElements, matchType, matchName });
            const r = await db.setConnectorProperties(targets, set ?? {});
            const failed = r.results.filter(x => !x.applied);
            return textResult({
              ok: failed.length === 0,
              matched: targets.length,
              applied: r.results.length - failed.length,
              ...(failed.length ? { notApplied: failed.map(f => f.connectorGuid) } : {}),
              transactions: r.transactions
            });
          } catch (error) {
            return errorResult("ea_db_set_connector_properties", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_set_diagram_properties",
    description:
      "Retypes a diagram and/or nests it under an element as its composite child diagram (how a BPMN " +
      "BusinessProcess element owns its process diagram). Nesting also moves the diagram into that element's " +
      "package. Prefer setting diagramType at ea_create_diagram time; use this when OSLC remapped it. " +
      "Requires the db toolset.",
    toolset: "db",
    isWrite: true,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_set_diagram_properties",
        {
          description: "Diagram type and parent element (composite child diagram), one transaction.",
          inputSchema: {
            diagramGuid: z.string().min(1).describe("Diagram identifier, e.g. dg_{GUID}."),
            diagramType: z.string().min(1).optional()
              .describe("Activity, Analysis, Collaboration, Component, CompositeStructure, Custom, Deployment, InteractionOverview, Logical, Object, Package, Sequence, Statechart, Timing, Use Case."),
            parentElementGuid: z.string().min(1).nullable().optional()
              .describe("el_{GUID} to nest the diagram under; null un-nests it."),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ diagramGuid, diagramType, parentElementGuid, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_set_diagram_properties", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_set_diagram_properties", "Database not specified.");
          try {
            const r = await db.setDiagramProperties(diagramGuid, { diagramType, parentElementGuid });
            const failed = r.results.filter(x => !x.applied);
            return textResult({
              ok: failed.length === 0, diagramGuid, results: r.results,
              ...(failed.length ? { reason: "Diagram (or the parent element) not found" } : {})
            });
          } catch (error) {
            return errorResult("ea_db_set_diagram_properties", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_set_use_case_scenarios",
    description:
      "Writes use-case flows into EA's structured Scenarios (the Scenarios tab, t_objectscenarios) — Basic Path, " +
      "Alternate and Exception paths with actor/system steps — instead of only prose in Notes. REPLACES each " +
      "listed use case's scenarios; an empty list clears them. OSLC has no scenario support. Requires the db toolset.",
    toolset: "db",
    isWrite: true,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_set_use_case_scenarios",
        {
          description: "Replace structured scenarios of use cases, one transaction.",
          inputSchema: {
            items: z.array(z.object({
              elementGuid: z.string().min(1).describe("Use case element identifier, e.g. el_{GUID}."),
              scenarios: z.array(z.object({
                name: z.string().min(1).describe("Scenario name, e.g. 'Basic Path' or the alternate's trigger."),
                type: z.enum(["Basic Path", "Alternate", "Exception"]),
                notes: z.string().optional(),
                steps: z.array(z.object({
                  text: z.string().min(1),
                  actor: z.boolean().describe("true = actor step, false = system step.")
                }))
              })).describe("All scenarios of the use case, in order. Empty = clear.")
            })).min(1),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ items, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_set_use_case_scenarios", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_set_use_case_scenarios", "Database not specified.");
          try {
            const r = await db.setUseCaseScenarios(items);
            const failed = r.results.filter(x => !x.applied);
            return textResult({
              ok: failed.length === 0,
              useCases: r.results.length - failed.length,
              ...(failed.length ? { notFound: failed.map(f => f.elementGuid) } : {}),
              transactions: r.transactions
            });
          } catch (error) {
            return errorResult("ea_db_set_use_case_scenarios", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_get_use_case_scenarios",
    description:
      "Reads use cases' structured Scenarios (the Scenarios tab, t_objectscenarios) — Basic Path, Alternate and " +
      "Exception paths in the order EA lists them, each with its steps in order: text, whether the actor or the " +
      "system takes it, and the alternate/exception paths branching off it (extensions: the branching scenario's " +
      "guid and where it rejoins). Reads back exactly what ea_db_set_use_case_scenarios writes. OSLC has no " +
      "scenario support. Requires the db toolset.",
    toolset: "db",
    isWrite: false,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_get_use_case_scenarios",
        {
          description: "Structured scenarios and their steps of use cases, by GUID.",
          inputSchema: {
            elementGuids: z.array(z.string().min(1)).min(1).describe("Use case identifiers, el_{GUID}."),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ elementGuids, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_get_use_case_scenarios", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_get_use_case_scenarios", "Database not specified.");
          try {
            const useCases = await db.getUseCaseScenarios(elementGuids);
            const found = new Set(useCases.map(u => toEaGuid(u.elementGuid)));
            const missing = (elementGuids as string[]).filter(g => !found.has(toEaGuid(g)));
            return textResult({ count: useCases.length, useCases, ...(missing.length ? { notFound: missing } : {}) });
          } catch (error) {
            return errorResult("ea_db_get_use_case_scenarios", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_get_elements",
    description:
      "Reads elements by GUID straight from the repository: name, type, stereotype, alias, package, the element " +
      "that OWNS it (ParentID — e.g. the Lane owning an activity, the process owning a sub-process), its " +
      "classifier (e.g. the role a Lane represents), whether it owns a child diagram, and created/modified " +
      "(ISO 8601, repository local time), version and status. OSLC exposes none of the ownership fields. " +
      "With includePackagePath, also the full package path from the model root. Requires the db toolset.",
    toolset: "db",
    isWrite: false,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_get_elements",
        {
          description: "Element facts incl. owner (ParentID), classifier, package, child diagram — by GUID.",
          inputSchema: {
            elementGuids: z.array(z.string().min(1)).min(1).describe("el_{GUID} identifiers."),
            includePackagePath: z.boolean().default(false)
              .describe("Also give each element its packagePath: the packages from the model root (mr_) down to its own (pk_). Off by default: it adds about as much as the rest of the element."),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ elementGuids, includePackagePath, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_get_elements", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_get_elements", "Database not specified.");
          try {
            const elements = await db.getElements(elementGuids, { includePackagePath });
            const found = new Set(elements.map(e => toEaGuid(e.elementGuid)));
            const missing = (elementGuids as string[]).filter(g => !found.has(toEaGuid(g)));
            return textResult({ count: elements.length, elements, ...(missing.length ? { notFound: missing } : {}) });
          } catch (error) {
            return errorResult("ea_db_get_elements", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  {
    name: "ea_db_find_elements",
    description:
      "Finds elements by package, type, stereotype and/or name pattern, straight from the repository — e.g. every " +
      "«OC_Role» Class in the packages next to a process package (siblingsOfPackage), or everything under a " +
      "package (packageSubtree), page by page. Returns the same facts as ea_db_get_elements. Requires the db toolset.",
    toolset: "db",
    isWrite: false,
    register(server, { config, client: pcs }) {
      registerTool(
        server,
        "ea_db_find_elements",
        {
          description:
            "Find elements by package / siblings-of-package / package subtree / type / stereotype / name LIKE. " +
            "To read a whole model part, give packageSubtree and walk the pages: pass each answer's nextCursor as " +
            "`after` until it is null. Without packageSubtree or after, the order is by package and name and a long " +
            "result is only `truncated`.",
          inputSchema: {
            packageGuids: z.array(z.string().min(1)).optional().describe("pk_{GUID}s — elements directly in these packages."),
            siblingsOfPackage: z.string().min(1).optional()
              .describe("pk_{GUID} — search every package sharing its parent (itself included)."),
            packageSubtree: z.string().min(1).optional()
              .describe("pk_{GUID} or mr_{GUID} — elements in this package and every package under it, ordered for paging."),
            after: z.number().int().min(0).optional()
              .describe("The previous page's nextCursor. 0 starts paging a filter without packageSubtree."),
            objectType: z.string().min(1).optional().describe("t_object.Object_Type, e.g. 'Class', 'Activity', 'ActivityPartition'."),
            stereotype: z.string().min(1).optional().describe("Short stereotype name, e.g. 'OC_Role', 'Lane'."),
            nameLike: z.string().min(1).optional().describe("SQL LIKE pattern on the name, e.g. '03%Procesy'."),
            limit: z.number().int().min(1).max(5000).default(500),
            includePackagePath: z.boolean().default(false)
              .describe("Also give each element its packagePath: the packages from the model root (mr_) down to its own (pk_). Off by default: it adds about as much as the rest of the element."),
            database: z.string().min(1).optional().describe("Database name. Defaults to the active model."),
            password: z.string().min(1).optional()
          }
        },
        async ({ packageGuids, siblingsOfPackage, packageSubtree, after, objectType, stereotype, nameLike, limit, includePackagePath, database, password }: any) => {
          if (!config.db) return errorResult("ea_db_find_elements", "DB toolset not configured (EA_DB_*).");
          const db = dbClientFor(config, pcs, database, password);
          if (!db) return errorResult("ea_db_find_elements", "Database not specified.");
          try {
            const r = await db.findElements(
              { packageGuids, siblingsOfPackage, packageSubtree, after, objectType, stereotype, nameLike, limit },
              { includePackagePath });
            return textResult({
              count: r.elements.length, truncated: r.truncated,
              ...(r.nextCursor !== undefined ? { nextCursor: r.nextCursor } : {}),
              elements: r.elements,
            });
          } catch (error) {
            return errorResult("ea_db_find_elements", error);
          } finally {
            await db.close();
          }
        }
      );
    }
  },

  // ─── Rules toolset — the modelling knowledge base ─────────────────────────────
  // Rules live outside the image (Mongo, or a JSON directory) so methodology can change
  // without a redeploy. These tools let a methodologist or an agent read and maintain
  // them in place. See src/rules/ for the storage backends.
  {
    // The entry point to the knowledge base, and the one an agent should reach for first.
    //
    // ea_rules_list answers "what rules exist"; this answers "which rules govern the thing
    // I am about to build" — a different question, and the only one that is actionable
    // before modelling starts. On the Neo4j backend it walks (:Rule)-[:APPLIES_TO]->(:Task)
    // plus one :REQUIRES hop, so the agent gets the prerequisite rules too rather than only
    // the obvious ones.
    name: "ea_rules_guidance",
    description:
      "MODELLING GUIDANCE — call this FIRST, before creating any EA artifact (architecture, data model, sequence diagram, requirements, …). Returns the methodology rules that govern the task you are about to perform, plus any rules they depend on. Pass the task in plain words, e.g. 'application architecture' or 'sequence diagram from a use case'. Call with no task to list the task vocabulary the knowledge base knows.",
    toolset: "rules",
    isWrite: false,
    register: (server: McpServer) => {
      registerTool(
        server,
        "ea_rules_guidance",
        {
          description: "Which modelling rules govern the task about to be performed. Call before creating EA content.",
          inputSchema: {
            task: z.string().optional().describe(
              "What you are about to build, in plain words — e.g. 'application architecture', 'data model', 'sequence diagram'. Omit to list the known task vocabulary."
            ),
            includeData: z.boolean().optional().describe(
              "Include each rule's full rule_data payload. Default true — the payload is the actionable part."
            ),
            methodology: z.string().min(1).optional().describe(
              "Key of the methodology the task follows (from the overview), when the user names one — 'by ADM', " +
              "'per TOGAF'. Without it the best-matching step of any methodology is taken."
            ),
            alongside: z.array(z.string().min(1)).optional().describe(
              "Methodologies to apply together with the step's own, by key (from the overview) — e.g. when the user " +
              "asks for an architecture 'by <method> with ArchiMate principles'. Their steps on the same layers come " +
              "back under `alongside`, each with its rules. Omit to get the ones the step's methodology names as its " +
              "defaults; pass [] for none."
            )
          }
        },
        async (args: {
          task?: string | undefined; includeData?: boolean | undefined;
          methodology?: string | undefined; alongside?: string[] | undefined;
        }) => {
          try {
            const store = getRulesProvider();
            if (!store) {
              return textResult({
                configured: false,
                note: "No rules store configured. Set EA_RULES_NEO4J_URI (preferred), EA_RULES_MONGO_URI or EA_RULES_PATH.",
                guidance: "Proceed using the conventions already present in the target model, and tell the user the methodology could not be consulted."
              });
            }

            // No task → the map. Step names and goals only, so the agent can pick the
            // step it is actually on; the bodies come from the next call.
            if (!args.task?.trim()) {
              const overview = await getMethodologyOverview();
              return textResult({
                backend: store.backend,
                ...overview,
                howToUse:
                  "Pick the step you are on and call ea_rules_guidance again with its key (or a phrase containing it). " +
                  "You will get that step's rules, element types, connector types and diagram type — and the key of the next step. " +
                  "Walk the workflow a step at a time instead of pulling the whole methodology in at once."
              });
            }

            const includeData = args.includeData ?? true;
            const result = await getStepGuidance(args.task, args.methodology);

            if (!result.found) {
              return textResult({
                backend: store.backend,
                asked: args.task,
                found: false,
                ...(result.didYouMean ? { didYouMean: result.didYouMean } : {}),
                ...(result.note ? { note: result.note } : {})
              });
            }

            // The steps of the other methodologies on the same layers, each a full answer of its
            // own. The step's own methodology leads: where the two disagree, it decides — the
            // caller says so to the user rather than choosing silently.
            const graph = getGraphStore();
            const pairing = graph && result.step
              ? await graph.alongside(result.step.key, args.alongside ?? null)
              : { methodology: null, steps: [] };
            const others = await Promise.all(pairing.steps.map(other => getStepGuidance(other.step, other.methodology)));
            const given = new Set<string>();
            const own = stepAnswer(result, includeData, given);
            const alongside = pairing.steps.map((other, i) => ({
              methodology: other.methodology,
              sharedLayers: other.sharedLayers,
              ...stepAnswer(others[i]!, includeData, given)
            }));

            // Unindented: this answer is the methodology itself, read whole by a model, and
            // indentation doubled its size.
            return compactTextResult({
              backend: store.backend,
              asked: args.task,
              found: true,
              ...own,
              ...(alongside.length ? {
                leads: pairing.methodology,
                alongside,
                combining: "Apply the step above and the alongside steps together. Where they disagree, the leading " +
                  "methodology decides; tell the user about the disagreement instead of resolving it silently."
              } : {})
            });
          } catch (error) {
            return errorResult("ea_rules_guidance", error);
          }
        }
      );
    }
  },
  {
    name: "ea_rules_list",
    description: "Lists modelling rules from the knowledge base, optionally filtered by category. Call with no arguments first to see which categories exist.",
    toolset: "rules",
    isWrite: false,
    register: (server: McpServer) => {
      registerTool(
        server,
        "ea_rules_list",
        {
          description: "List modelling rules, optionally narrowed to one category",
          inputSchema: {
            category: z.string().optional().describe("Category to filter by, e.g. 'naming_conventions', 'stereotypes', 'layout'. Omit for all."),
            includeData: z.boolean().optional().describe("Include the full rule_data payload. Default false — keeps the listing readable.")
          }
        },
        async (args: { category?: string | undefined; includeData?: boolean | undefined }) => {
          try {
            const store = getRulesProvider();
            if (!store) {
              return textResult({
                configured: false,
                note: "No rules store configured. Set EA_RULES_MONGO_URI or EA_RULES_PATH."
              });
            }
            const rules = await store.list(args.category);
            return textResult({
              backend: store.backend,
              categories: await store.categories(),
              count: rules.length,
              rules: rules.map(r => ({
                rule_code: r.rule_code,
                rule_name: r.rule_name,
                rule_category: r.rule_category,
                ...(r.priority ? { priority: r.priority } : {}),
                ...(r.rule_description ? { rule_description: r.rule_description } : {}),
                ...(args.includeData ? { rule_data: r.rule_data } : {})
              }))
            });
          } catch (error) {
            return errorResult("ea_rules_list", error);
          }
        }
      );
    }
  },
  {
    name: "ea_rules_get",
    description: "Returns one modelling rule in full, including its rule_data payload.",
    toolset: "rules",
    isWrite: false,
    register: (server: McpServer) => {
      registerTool(
        server,
        "ea_rules_get",
        {
          description: "Get a single modelling rule by its rule_code",
          inputSchema: { ruleCode: z.string().describe("Stable rule identifier, e.g. 'STEREOTYPE_001'") }
        },
        async (args: { ruleCode: string }) => {
          try {
            const store = getRulesProvider();
            if (!store) return errorResult("ea_rules_get", "No rules store configured (set EA_RULES_MONGO_URI or EA_RULES_PATH).");
            const rule = await store.get(args.ruleCode);
            if (!rule) return textResult({ found: false, ruleCode: args.ruleCode });
            return textResult({ found: true, backend: store.backend, rule });
          } catch (error) {
            return errorResult("ea_rules_get", error);
          }
        }
      );
    }
  },
  {
    name: "ea_rules_upsert",
    description: "Creates or replaces a modelling rule. Takes effect without restarting the server.",
    toolset: "rules",
    isWrite: true,
    register: (server: McpServer) => {
      registerTool(
        server,
        "ea_rules_upsert",
        {
          description: "Create or replace a modelling rule by rule_code",
          inputSchema: {
            ruleCode: z.string().describe("Stable identifier. An existing rule with this code is replaced."),
            ruleName: z.string().describe("Short human-readable name"),
            ruleCategory: z.string().describe("Grouping key, e.g. 'naming_conventions', 'stereotypes', 'layout'"),
            ruleData: z.unknown().optional().describe("The rule payload. For category 'layout' this must be a LayoutRuleData object (profile, sizes, padding, gap, margin, zOrder)."),
            ruleDescription: z.string().optional(),
            priority: z.string().optional().describe("e.g. CRITICAL / HIGH / MEDIUM"),
            version: z.string().optional(),
            isActive: z.boolean().optional().describe("Inactive rules stay stored but are excluded from reads. Default true.")
          }
        },
        async (args: {
          ruleCode: string; ruleName: string; ruleCategory: string; ruleData?: unknown;
          ruleDescription?: string | undefined; priority?: string | undefined;
          version?: string | undefined; isActive?: boolean | undefined;
        }) => {
          try {
            const store = getRulesProvider();
            if (!store) return errorResult("ea_rules_upsert", "No rules store configured (set EA_RULES_MONGO_URI or EA_RULES_PATH).");
            const stored = await store.upsert({
              rule_code: args.ruleCode,
              rule_name: args.ruleName,
              rule_category: args.ruleCategory,
              ...(args.ruleData !== undefined ? { rule_data: args.ruleData } : {}),
              ...(args.ruleDescription ? { rule_description: args.ruleDescription } : {}),
              ...(args.priority ? { priority: args.priority } : {}),
              ...(args.version ? { version: args.version } : {}),
              ...(args.isActive !== undefined ? { is_active: args.isActive } : {})
            });
            return textResult({ ok: true, backend: store.backend, rule: stored });
          } catch (error) {
            return errorResult("ea_rules_upsert", error);
          }
        }
      );
    }
  },
  {
    name: "ea_rules_delete",
    description: "Removes a modelling rule from the knowledge base. Prefer setting isActive=false via ea_rules_upsert when the rule may be needed again.",
    toolset: "rules",
    isWrite: true,
    register: (server: McpServer) => {
      registerTool(
        server,
        "ea_rules_delete",
        {
          description: "Delete a modelling rule by rule_code",
          inputSchema: { ruleCode: z.string().describe("Stable rule identifier to remove") }
        },
        async (args: { ruleCode: string }) => {
          try {
            const store = getRulesProvider();
            if (!store) return errorResult("ea_rules_delete", "No rules store configured (set EA_RULES_MONGO_URI or EA_RULES_PATH).");
            const removed = await store.remove(args.ruleCode);
            return textResult({ ok: removed, ruleCode: args.ruleCode, backend: store.backend,
              ...(removed ? {} : { note: "No rule with that code existed." }) });
          } catch (error) {
            return errorResult("ea_rules_delete", error);
          }
        }
      );
    }
  }
];

/**
 * The server as one tool definition registers on it: every tool it registers says whether it
 * changes the model (MCP readOnlyHint), from the definition's isWrite. A client that runs read
 * tools without asking — the bundled assistant — checks this rather than trusting its own list.
 *
 * A write tool also runs behind the write scope (write-scope.ts): the request's X-EA-Write-Scope,
 * else EA_WRITE_SCOPE. Checked here, once, so no write tool can forget it.
 */
function annotating(server: McpServer, definition: ToolDefinition, context: ToolRegistrationContext): McpServer {
  return new Proxy(server, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "registerTool") return typeof value === "function" ? value.bind(target) : value;
      return (name: string, config: { annotations?: Record<string, unknown>; inputSchema?: unknown }, callback: unknown) =>
        (target.registerTool as (...args: unknown[]) => unknown)(
          name, { ...config, annotations: { readOnlyHint: !definition.isWrite, ...config.annotations } },
          sessionBound(name, definition.isWrite, definition.toolset,
            definition.isWrite ? scoped(name, config.inputSchema !== undefined, callback as (...args: unknown[]) => unknown, context)
              : callback as (...args: unknown[]) => unknown));
    },
  });
}

/**
 * The tools a request may call before it has a session: signing in and out, the server's own
 * status, and the methodology knowledge base, which holds nothing of any user's model.
 */
export const SESSIONLESS_TOOLS: ReadonlySet<string> = new Set([
  "ea_login", "ea_logout", "ea_status", "ea_get_capabilities",
  "ea_rules_guidance", "ea_rules_list", "ea_rules_get", "cache_stats",
]);

/**
 * Every tool's callback: under EA_REQUIRE_SESSION a request without the user's session is refused
 * before the tool runs (the service account is never its fallback), a read PCS refused with
 * 401/403 is an error saying so, and the call goes to the audit log — who, which tool, outcome.
 */
function sessionBound(name: string, isWrite: boolean, toolset: string, callback: (...args: unknown[]) => unknown) {
  return async (...callArgs: unknown[]) => {
    const ctx = currentRequestContext();
    if (ctx?.requireSession && !ctx.user && !SESSIONLESS_TOOLS.has(name)) {
      ctx.audit?.({ tool: name, write: isWrite, ok: false });
      return errorResult(name, ctx.sessionError ?? NO_SESSION_MESSAGE);
    }
    // sql-gated: OSLC runs through the service account, so it is allowed only within the user's SQL
    // rights on this model. db tools run as the user (SQL enforces), the rules KB holds no model.
    if (ctx?.oslcMode === "sql-gated" && ctx.user && !SESSIONLESS_TOOLS.has(name) && toolset !== "db" && toolset !== "rules") {
      if (isWrite ? !ctx.oslcWrite : !ctx.oslcRead) {
        ctx.audit?.({ tool: name, write: isWrite, ok: false });
        return errorResult(name, `${name}: your SQL login on ${ctx.model ?? "this model"} is ${ctx.oslcRead ? "read-only" : "without access"}, so this ${isWrite ? "write" : "read"} is refused. Ask EA support for the rights you need.`);
      }
    }
    let result = await callback(...callArgs);
    if (!isWrite && ctx?.user) result = refusedByPcs(name, result, 401, [401, 403]);
    ctx?.audit?.({ tool: name, write: isWrite, ok: !(result as { isError?: boolean } | undefined)?.isError });
    return result;
  };
}

/** A write tool's callback that first asks whether the write scope lets this call through. */
function scoped(
  name: string, takesArgs: boolean, callback: (...args: unknown[]) => unknown, { config, client }: ToolRegistrationContext,
) {
  return async (...callArgs: unknown[]) => {
    const scope = currentRequestContext()?.writeScope ?? config.writeScope;
    if (scope) {
      const args = (takesArgs ? callArgs[0] : {}) as { database?: string; password?: string } | undefined;
      const db = dbClientFor(config, client, args?.database, args?.password);
      try {
        const denial = await writeScopeDenial(name, args, scope, db);
        if (denial) return errorResult(name, denial);
      } catch (error) {
        return errorResult(name, `the write scope could not be checked, so nothing was written: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await db?.close();
      }
    }
    return refusedByPcs(name, await callback(...callArgs));
  };
}

/** The message of an OSLC error body (<oslc:message>), if there is one. */
function oslcErrorMessage(raw: unknown): string | null {
  const m = typeof raw === "string" ? /<oslc:message>([^<]*)<\/oslc:message>/i.exec(raw) : null;
  return m?.[1]?.trim().replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&") || null;
}

/**
 * A write PCS refused is a failure, not a success. Write tools hand PCS's answer back as
 * { url, status, … }; with a 4xx/5xx there the call used to look successful — a relationship
 * "deleted" with 400 was still in the model. ea_raw_request is left alone: whatever PCS answers is
 * its result. Without `url` the status is not PCS's answer (e.g. a duplicate the tool tolerated).
 */
export function refusedByPcs(name: string, result: unknown, minStatus = 400, onlyStatuses?: number[]): unknown {
  if (name === "ea_raw_request" || !result || typeof result !== "object") return result;
  const r = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  const text = r.isError ? undefined : r.content?.find(c => c.type === "text")?.text;
  if (!text) return result;
  let answer: { url?: unknown; status?: unknown; raw?: unknown; data?: unknown };
  try { answer = JSON.parse(text); } catch { return result; }
  if (!answer || typeof answer !== "object" || typeof answer.url !== "string" ||
      typeof answer.status !== "number" || answer.status < minStatus ||
      (onlyStatuses && !onlyStatuses.includes(answer.status))) return result;
  const message = oslcErrorMessage(answer.raw ?? answer.data);
  // For a user's own session, say whose problem it is: the account's rights, or a stale sign-in.
  const hint = !currentRequestContext()?.user ? ""
    : answer.status === 403 ? " Your EA account has no permission for this. Ask EA support to grant it."
    : answer.status === 401 ? " Your EA sign-in was refused or has expired. Sign in again with ea_login."
    : "";
  return {
    ...r,
    isError: true,
    content: [
      { type: "text", text: `${name} failed: PCS refused it with HTTP ${answer.status}${message ? `: ${message}` : ""}.${hint}` },
      ...(r.content ?? []),
    ],
  };
}

export function registerEnabledTools(
  server: McpServer,
  context: Omit<ToolRegistrationContext, "runtimeState">
): { enabledTools: string[] } {
  const runtimeState: ToolRuntimeState = {};
  const runtimeContext: ToolRegistrationContext = { ...context, runtimeState };

  const enabledDefinitions = toolDefinitions.filter(definition => {
    if (runtimeContext.config.readOnlyMode && definition.isWrite) {
      return false;
    }
    if (runtimeContext.config.rulesReadOnly && definition.toolset === "rules" && definition.isWrite) {
      return false;
    }

    return runtimeContext.config.toolsets.has(definition.toolset);
  });

  for (const definition of enabledDefinitions) {
    definition.register(annotating(server, definition, runtimeContext), runtimeContext);
  }

  return {
    enabledTools: enabledDefinitions.map(definition => definition.name)
  };
}


















