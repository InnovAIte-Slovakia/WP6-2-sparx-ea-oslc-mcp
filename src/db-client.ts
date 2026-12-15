/**
 * EA MS SQL Database Client
 *
 * Direct connection to the EA MS SQL Server database.
 * Uses Python + pyodbc + FreeTDS for Windows Integrated Auth (NTLM)
 * which works from Linux/Docker containers.
 *
 * EA coordinate system in t_diagramobjects:
 *   RectLeft   = positive x (left edge)
 *   RectRight  = positive x (right edge)
 *   RectTop    = NEGATIVE  -y  (EA inverted Y axis: more negative = lower on canvas)
 *   RectBottom = NEGATIVE  -(y + height)  (RectBottom < RectTop numerically)
 *
 * Example:  element at x=40, y=20, w=200, h=70
 *   RectLeft=40, RectRight=240, RectTop=-20, RectBottom=-90
 *
 * NOTE: t_diagramobjects does NOT have an ea_guid column.
 * The composite primary key is (Diagram_ID, Object_ID).
 * The "diagramObjectId" used in MCP tools is constructed as:
 *   do_{Diagram_ID}_{Object_ID}    e.g.  do_660_9292
 */

import { createHash, randomUUID } from "crypto";
import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import {
  buildBatches, collectCounts, connectorPropertyItems, diagramLinkItems, diagramPropertyItems, elementPropertyItems,
  geometryItems, toEaGuid, useCaseScenarioItems,
  ConnectorChanges, DiagramState, ElementPropertiesInput, GeometryInput, ScenarioInput, WriteItem
} from "./db-writes.js";
import { buildGeometry, buildStyle, edgeTowards } from "./layout/connector-routing.js";
import { currentRequestContext, NO_SESSION_MESSAGE } from "./request-context.js";
import { toUseCaseScenario, type UseCaseScenarios } from "./use-case-scenarios.js";
import type { ScopeRef } from "./write-scope.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Path to Python bridge script — copied next to dist/index.js at build time
const BRIDGE_SCRIPT = path.join(__dirname, "db_bridge.py");

/**
 * Python interpreter and ODBC driver used by the bridge.
 *
 * Defaults target the Linux/Docker deployment (python3 + FreeTDS). On a Windows dev
 * box neither default works: `python3` resolves to the Microsoft Store alias stub,
 * and FreeTDS is not installed — set EA_DB_PYTHON=python and
 * EA_DB_ODBC_DRIVER="SQL Server" there.
 */
const PYTHON_BIN  = process.env.EA_DB_PYTHON ?? "python3";
const ODBC_DRIVER = process.env.EA_DB_ODBC_DRIVER ?? "FreeTDS";

/**
 * Run the Python bridge, passing the request payload on **stdin**.
 *
 * stdin rather than argv on purpose: the payload carries the DB password, and argv is
 * world-readable in the process list (`ps aux`, Task Manager) for the lifetime of the
 * child process.
 */
function runBridge(input: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, [BRIDGE_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      settled = true;
      child.kill();
      reject(new Error(`Python bridge timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });

    child.on("error", err => finish(() => reject(
      err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT"
        ? new Error(`Python interpreter '${PYTHON_BIN}' not found. Set EA_DB_PYTHON to a valid interpreter (on Windows usually 'python').`)
        : err
    )));

    child.on("close", code => finish(() => {
      if (code === 0 || stdout.trim()) resolve({ stdout, stderr });
      else reject(new Error(`Python bridge exited with code ${code}: ${stderr.trim() || "(no output)"}`));
    }));

    // The bridge reads the whole of stdin before connecting.
    child.stdin.on("error", () => { /* child died first — surfaced by 'error'/'close' */ });
    child.stdin.end(input);
  });
}

/**
 * A bridge error with the credentials taken out. The message goes back to the model as the
 * tool result — and from there into the conversation, the LLM gateway and its logs — so it
 * must never carry the password: neither the value itself (a driver or a traceback can echo
 * the request), nor a connection string's PWD=, nor the payload's "password" field.
 */
export function redactDbSecrets(message: string, password: string | undefined): string {
  let text = message;
  if (password) {
    for (const form of new Set([password, JSON.stringify(password).slice(1, -1)])) {
      text = text.split(form).join("***");
    }
  }
  return text
    .replace(/(\bPWD\s*=\s*)(\{[^}]*\}|[^;"'\s]*)/gi, "$1***")
    .replace(/("password"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"***"');
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface DbConfig {
  server: string;
  port: number;
  database: string;
  /** Optional — omit to use Windows Integrated Authentication */
  user?: string;
  /** Optional — omit to use Windows Integrated Authentication */
  password?: string;
  /**
   * Optional — Windows domain for NTLM authentication (e.g. "CORP").
   * Required when connecting to a remote SQL Server with Windows Auth via TCP.
   * Tedious uses NTLM when domain + user + password are all provided.
   */
  domain?: string;
  /** Trust self-signed TLS certificate (default true for on-prem EA) */
  trustServerCertificate: boolean;
  /** Connection timeout in ms */
  connectTimeoutMs: number;
  /** Request timeout in ms */
  requestTimeoutMs: number;
}

/** One row from t_diagramobjects joined with t_object + t_diagram */
export interface DiagramObject {
  /**
   * Composite identifier: do_{Diagram_ID}_{Object_ID}  e.g. do_660_9292
   * Pass this to moveDiagramObject / moveDiagramObjects.
   */
  diagramObjectId: string;
  /** Integer Diagram_ID (FK to t_diagram) */
  diagramIntId: number;
  /** Integer Object_ID (FK to t_object) */
  objectIntId: number;
  /** Instance_ID from t_diagramobjects */
  instanceId: number;
  /** ea_guid of the element → el_{GUID} */
  elementGuid: string;
  /** element name from t_object */
  elementName: string;
  /** element type from t_object */
  elementType: string;
  /** ea_guid of the diagram → dg_{GUID} */
  diagramGuid: string;
  /** diagram name from t_diagram */
  diagramName: string;
  /** Raw values as stored in DB (RectTop/RectBottom are negative in EA) */
  rectLeft: number;
  rectTop: number;
  rectRight: number;
  rectBottom: number;
  /** Logical canvas coordinates (positive Y, top-down) — converted from EA storage */
  logicalLeft: number;
  logicalTop: number;
  logicalWidth: number;
  logicalHeight: number;
  /** DUID 8-char hex extracted from ObjectStyle (may be null) */
  duid: string | null;
  /** full ObjectStyle string */
  objectStyle: string | null;
  /** t_object.Stereotype — e.g. "Lane", "Pool", "domain". Empty when unstereotyped. */
  elementStereotype: string;
  /** t_diagramobjects.Sequence — z-order; EA draws a HIGHER value FURTHER BACK. */
  sequence: number;
  /** t_diagram.Diagram_Type — "Use Case", "Analysis", "Custom", "Logical", … */
  diagramType: string;
  /** el_{GUID} of the element that OWNS this one (t_object.ParentID) — e.g. the Lane owning an activity. Null at package level. */
  parentGuid: string | null;
  /** Object_Type of that owner, e.g. "ActivityPartition". */
  parentType: string | null;
  /** el_{GUID} of t_object.Classifier — e.g. the role a BPMN Lane «represents». */
  classifierGuid: string | null;
  /** Name of that classifier. */
  classifierName: string | null;
}

/** Bounds for move/update */
export interface DiagramObjectBounds {
  left: number;
  top: number;
  width: number;
  height: number;
  /**
   * Optional z-order. Containers need a HIGHER value than their children so EA draws them
   * behind — the only mechanism available, since t_diagramobjects has no ParentID.
   */
  sequence?: number;
}

/** A connector as it is drawn on one diagram (a row of t_diagramlinks). */
export interface DiagramLink {
  diagramId: number;
  /** Integer Connector_ID — the key t_diagramlinks joins on. */
  connectorId: number;
  connectorGuid: string;
  connectorType: string;
  /** t_connector.Name — for a sequence message this is the message text. */
  connectorName: string;
  /** t_connector.Stereotype, when set — «include», «trace», ArchiMate_Serving … */
  stereotype?: string;
  /**
   * t_connector.SubType, when set. It carries meaning the type alone does not: an
   * Aggregation with SubType 'Strong' is a composition, a UseCase connector with
   * 'Includes' / 'Extends' is «include» / «extend».
   */
  subType?: string;
  /**
   * t_connector.SeqNo. The candidate mechanism for sequence-message ordering — read so it
   * can be CHECKED against a hand-drawn diagram rather than assumed. null on connectors
   * that carry no ordering.
   */
  seqNo: number | null;
  sourceGuid: string;
  targetGuid: string;
  /** EA waypoint blob. Empty means "route it yourself", which is a straight line. */
  geometry: string;
  /** Mode, endpoint DUIDs (SOID/EOID), colour, line width. */
  style: string;
  path: string;
  hidden: number;
}

/** One connector placed on a diagram, with directional endpoints. */
export interface DiagramConnector {
  /** Integer Connector_ID — needed to bind a connector to a diagram (t_diagramlinks). */
  connectorId: number;
  /** ea_guid of the connector → con_{GUID} */
  connectorGuid: string;
  /** connector name (may be empty) */
  connectorName: string;
  /** EA connector type (e.g. Dependency, InformationFlow, Sequence) */
  connectorType: string;
  /** ea_guid of the Start_Object → el_{GUID}. This is the authoritative source. */
  sourceGuid: string;
  /** ea_guid of the End_Object → el_{GUID}. This is the authoritative target. */
  targetGuid: string;
  /** t_connector.Stereotype, when read (e.g. «import» on a Package connector). */
  stereotype?: string;
  /** t_connector.SubType, when read — see DiagramLink.subType. */
  subType?: string;
  /** The source end's multiplicity, role, aggregation and navigability, when read. */
  sourceEnd?: ConnectorEnd;
  /** The target end's, likewise. */
  targetEnd?: ConnectorEnd;
  /**
   * t_connector.Direction as EA stores it: "Source -> Destination", "Destination -> Source",
   * "Bi-Directional" or "Unspecified". Not called `direction`: getElementConnectors already
   * returns that name for outgoing/incoming, and callers read it.
   */
  connectorDirection?: string;
}

/** One end of a relationship: the UML end properties EA keeps on t_connector. */
export interface ConnectorEnd {
  /** As typed in EA: "1", "0..1", "1..*", "*". null when none was set. */
  multiplicity: string | null;
  role: string | null;
  /** *IsAggregate: 0 none, 1 shared (hollow diamond), 2 composite (filled diamond). */
  aggregation: "none" | "shared" | "composite";
  /**
   * From the end's style ("Navigable=Non-Navigable;"). A connector created over OSLC has no
   * style, and there the legacy *IsNavigable column decides: 1 navigable, otherwise unspecified.
   */
  navigable: "navigable" | "non-navigable" | "unspecified";
}

/** The t_connector columns describing both ends, for a SELECT over `t_connector c`. */
const CONNECTOR_END_COLUMNS = `
        c.Direction AS con_direction,
        c.SourceCard AS src_card, c.SourceRole AS src_role, c.SourceIsAggregate AS src_aggregate,
        c.SourceIsNavigable AS src_navigable, c.SourceStyle AS src_style,
        c.DestCard AS tgt_card, c.DestRole AS tgt_role, c.DestIsAggregate AS tgt_aggregate,
        c.DestIsNavigable AS tgt_navigable, c.DestStyle AS tgt_style`;

interface ConnectorEndRow {
  con_direction?: string | null;
  src_card?: string | null; src_role?: string | null; src_aggregate?: string | number | null;
  src_navigable?: string | number | boolean | null; src_style?: string | null;
  tgt_card?: string | null; tgt_role?: string | null; tgt_aggregate?: string | number | null;
  tgt_navigable?: string | number | boolean | null; tgt_style?: string | null;
}

const NAVIGABLE: Record<string, ConnectorEnd["navigable"]> = {
  "navigable": "navigable", "non-navigable": "non-navigable", "unspecified": "unspecified",
};

function connectorEnd(
  card: string | null | undefined, role: string | null | undefined,
  aggregate: string | number | null | undefined, navigableColumn: string | number | boolean | null | undefined,
  style: string | null | undefined,
): ConnectorEnd {
  const aggregation = Number(aggregate) === 2 ? "composite" : Number(aggregate) === 1 ? "shared" : "none";
  const fromStyle = /(?:^|;)Navigable=([^;]*)/.exec(style ?? "")?.[1]?.trim().toLowerCase();
  const navigable = (fromStyle ? NAVIGABLE[fromStyle] : undefined)
    ?? (navigableColumn === true || Number(navigableColumn) === 1 ? "navigable" : "unspecified");
  return { multiplicity: card?.trim() || null, role: role?.trim() || null, aggregation, navigable };
}

/** Both ends and the direction of one connector row selected with CONNECTOR_END_COLUMNS. */
export function connectorEnds(r: ConnectorEndRow): Required<Pick<DiagramConnector, "sourceEnd" | "targetEnd" | "connectorDirection">> {
  return {
    sourceEnd: connectorEnd(r.src_card, r.src_role, r.src_aggregate, r.src_navigable, r.src_style),
    targetEnd: connectorEnd(r.tgt_card, r.tgt_role, r.tgt_aggregate, r.tgt_navigable, r.tgt_style),
    connectorDirection: r.con_direction?.trim() || "Unspecified",
  };
}

/**
 * Elements per getElementConnectors query. Each GUID goes in three times and SQL Server takes
 * at most 2,100 parameters, so one query over about 700 elements failed.
 */
export const ELEMENT_CONNECTOR_BATCH = 600;

/** The t_diagram row itself — what a diagram is, independent of what is drawn on it. */
export interface DiagramInfo {
  diagramId: number;
  /** dg_{GUID} */
  diagramGuid: string;
  name: string;
  /** t_diagram.Diagram_Type — "Logical", "Use Case", "Sequence", … */
  diagramType: string;
  /**
   * The profile's view type, from StyleEx MDGDgm= ("ArchiMate3::Application"), when the diagram
   * is one. EA keeps such a view's Diagram_Type at its base ("Logical"), so this is the only place
   * that tells an ArchiMate view from a plain Logical diagram.
   */
  profileType?: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Extract DUID=XXXXXXXX from ObjectStyle string */
function extractDuid(objectStyle: string | null): string | null {
  if (!objectStyle) return null;
  const match = /DUID=([0-9A-Fa-f]{8})/i.exec(objectStyle);
  return match?.[1] ? match[1].toUpperCase() : null;
}

/** Strip braces from a GUID string */
function stripBraces(guid: string): string {
  return guid.replace(/^\{|\}$/g, "");
}

/** Wrap a bare GUID in braces */
function ensureBraces(guid: string): string {
  return `{${stripBraces(guid).toUpperCase()}}`;
}

/**
 * Parse a composite do_{diagramId}_{objectId} identifier.
 * Returns { diagramId, objectId } or throws on invalid format.
 */
function parseDoId(doId: string): { diagramId: number; objectId: number } {
  const stripped = doId.replace(/^do_/, "");
  const parts = stripped.split("_");
  if (parts.length !== 2) {
    throw new Error(
      `Invalid diagramObjectId format: "${doId}". Expected do_{Diagram_ID}_{Object_ID}, e.g. do_660_9292.`
    );
  }
  const diagramId = parseInt(parts[0]!, 10);
  const objectId = parseInt(parts[1]!, 10);
  if (isNaN(diagramId) || isNaN(objectId)) {
    throw new Error(`Invalid diagramObjectId — non-numeric parts: "${doId}".`);
  }
  return { diagramId, objectId };
}

function mapRow(row: {
  Diagram_ID: number;
  Object_ID: number;
  Instance_ID: number;
  el_guid: string;
  el_name: string;
  el_type: string;
  el_stereotype?: string | null;
  dg_guid: string;
  dg_name: string;
  dg_type?: string | null;
  RectLeft: number;
  RectTop: number;
  RectRight: number;
  RectBottom: number;
  Sequence?: number | null;
  ObjectStyle: string | null;
  parent_guid?: string | null;
  parent_type?: string | null;
  cl_guid?: string | null;
  cl_name?: string | null;
}): DiagramObject {
  return {
    diagramObjectId: `do_${row.Diagram_ID}_${row.Object_ID}`,
    diagramIntId: row.Diagram_ID,
    objectIntId: row.Object_ID,
    instanceId: row.Instance_ID,
    elementGuid: `el_${row.el_guid}`,
    elementName: row.el_name,
    elementType: row.el_type,
    diagramGuid: `dg_${row.dg_guid}`,
    diagramName: row.dg_name,
    rectLeft: row.RectLeft,
    rectTop: row.RectTop,
    rectRight: row.RectRight,
    rectBottom: row.RectBottom,
    // EA stores Y as negative (inverted axis): logicalTop = -RectTop
    logicalLeft: row.RectLeft,
    logicalTop: -row.RectTop,
    logicalWidth: row.RectRight - row.RectLeft,
    logicalHeight: Math.abs(row.RectBottom - row.RectTop),
    duid: extractDuid(row.ObjectStyle),
    objectStyle: row.ObjectStyle,
    elementStereotype: row.el_stereotype ?? "",
    sequence: Number(row.Sequence ?? 0),
    diagramType: row.dg_type ?? "",
    parentGuid: row.parent_guid ? `el_${row.parent_guid}` : null,
    parentType: row.parent_type ?? null,
    classifierGuid: row.cl_guid ? `el_${row.cl_guid}` : null,
    classifierName: row.cl_name ?? null
  };
}

// ─── Element reads (E2, E3) ──────────────────────────────────────────────────

export interface ElementInfo {
  elementGuid: string;
  name: string;
  type: string;
  stereotype: string;
  alias: string;
  packageGuid: string | null;
  packageName: string | null;
  parentGuid: string | null;
  parentType: string | null;
  parentName: string | null;
  classifierGuid: string | null;
  classifierName: string | null;
  /** The element owns at least one diagram (composite / child diagram). */
  hasChildDiagram: boolean;
  /**
   * t_object.CreatedDate / ModifiedDate, ISO 8601 without a zone: EA stores the repository's
   * local time and no offset, so none is invented here.
   */
  created: string | null;
  modified: string | null;
  version: string;
  status: string;
  /**
   * The packages from the model root down to the element's own package, only when asked for
   * (includePackagePath). The root is mr_{GUID}, the packages under it pk_{GUID}.
   */
  packagePath?: PackagePathEntry[];
}

export interface PackagePathEntry {
  guid: string;
  name: string;
}

/** "2026-11-10 08:27:36" as the bridge returns a datetime → "2026-11-10T08:27:36". */
export function isoDate(value: string | null | undefined): string | null {
  const v = value?.trim();
  return v ? v.replace(" ", "T") : null;
}

/** What getElements and findElements select per element, over `t_object o` and the joins below. */
const ELEMENT_COLUMNS = `o.ea_guid, o.Name, o.Object_Type, o.Stereotype, o.Alias,
              o.CreatedDate, o.ModifiedDate, o.Version, o.Status,
              p.ea_guid AS pkg_guid, p.Name AS pkg_name,
              par.ea_guid AS parent_guid, par.Object_Type AS parent_type, par.Name AS parent_name,
              cl.ea_guid AS cl_guid, cl.Name AS cl_name,
              (SELECT COUNT(*) FROM t_diagram d WHERE d.ParentID = o.Object_ID) AS child_diagrams`;

const ELEMENT_JOINS = `LEFT JOIN t_package p  ON p.Package_ID  = o.Package_ID
         LEFT JOIN t_object par ON par.Object_ID = o.ParentID   AND o.ParentID <> 0
         LEFT JOIN t_object cl  ON cl.Object_ID  = o.Classifier AND o.Classifier <> 0`;

function toElementInfo(r: Record<string, string | null>): ElementInfo {
  return {
    elementGuid: `el_${r.ea_guid}`,
    name: r.Name ?? "",
    type: r.Object_Type ?? "",
    stereotype: r.Stereotype ?? "",
    alias: r.Alias ?? "",
    packageGuid: r.pkg_guid ? `pk_${r.pkg_guid}` : null,
    packageName: r.pkg_name ?? null,
    parentGuid: r.parent_guid ? `el_${r.parent_guid}` : null,
    parentType: r.parent_type ?? null,
    parentName: r.parent_name ?? null,
    classifierGuid: r.cl_guid ? `el_${r.cl_guid}` : null,
    classifierName: r.cl_name ?? null,
    hasChildDiagram: Number(r.child_diagrams ?? 0) > 0,
    created: isoDate(r.CreatedDate),
    modified: isoDate(r.ModifiedDate),
    version: r.Version ?? "",
    status: r.Status ?? "",
  };
}

export interface AttributeInfo {
  /** at_{GUID} */
  attributeGuid: string;
  name: string;
  type: string;
  /** el_ of the type's element when the type is a model element (a class, an enumeration). */
  classifierGuid: string | null;
  stereotype: string;
  scope: string;
  /** As EA stores them: "0", "1", "*". */
  lowerBound: string | null;
  upperBound: string | null;
  length: number | null;
  precision: number | null;
  scale: number | null;
  default: string | null;
  isStatic: boolean;
  isCollection: boolean;
  isOrdered: boolean;
  /** Raw. On a «column» of a table EA keeps NOT NULL here. */
  allowDuplicates: boolean;
  notes: string | null;
  position: number;
  /** t_attributetag: name → value (a long value stored as "<memo>" comes from its notes). */
  tags: Record<string, string>;
}

export interface OperationInfo {
  /** op_{GUID} */
  operationGuid: string;
  name: string;
  /** On a table, «PK» and «FK» are its keys; their parameters name the columns. */
  stereotype: string;
  returnType: string;
  scope: string;
  isStatic: boolean;
  isAbstract: boolean;
  notes: string | null;
  position: number;
  parameters: Array<{ name: string; type: string; kind: string; position: number; default: string | null }>;
}

export interface ElementFeatures {
  elementGuid: string;
  name: string;
  type: string;
  stereotype: string;
  /** In position order. An Enumeration's values are its attributes. */
  attributes: AttributeInfo[];
  operations: OperationInfo[];
}

const flag = (v: string | null | undefined): boolean => v === "1" || v === "true" || v === "True";
const numberOrNull = (v: string | null | undefined): number | null =>
  v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v);

/** Groups the rows getElementFeatures reads by element, keeping each list in EA's order. */
function groupElementFeatures(
  elements: Array<Record<string, string | null>>,
  attributes: Array<Record<string, string | null>>,
  tags: Array<Record<string, string | null>>,
  operations: Array<Record<string, string | null>>,
  parameters: Array<Record<string, string | null>>,
): ElementFeatures[] {
  const tagsByAttribute = new Map<string, Record<string, string>>();
  for (const t of tags) {
    const bag = tagsByAttribute.get(String(t.ElementID)) ?? {};
    bag[t.Property ?? ""] = (t.VALUE === "<memo>" ? t.NOTES : t.VALUE) ?? "";
    tagsByAttribute.set(String(t.ElementID), bag);
  }
  const paramsByOperation = new Map<string, OperationInfo["parameters"]>();
  for (const p of parameters) {
    const list = paramsByOperation.get(String(p.OperationID)) ?? [];
    list.push({ name: p.Name ?? "", type: p.Type ?? "", kind: p.Kind ?? "", position: Number(p.Pos ?? 0), default: p.Default ?? null });
    paramsByOperation.set(String(p.OperationID), list);
  }
  const byObject = new Map<string, ElementFeatures>();
  const result = elements.map(e => {
    const features: ElementFeatures = {
      elementGuid: `el_${e.ea_guid}`, name: e.Name ?? "", type: e.Object_Type ?? "", stereotype: e.Stereotype ?? "",
      attributes: [], operations: [],
    };
    byObject.set(String(e.Object_ID), features);
    return features;
  });
  for (const a of attributes) {
    byObject.get(String(a.Object_ID))?.attributes.push({
      attributeGuid: `at_${a.ea_guid}`,
      name: a.Name ?? "",
      type: a.Type ?? "",
      classifierGuid: a.cl_guid ? `el_${a.cl_guid}` : null,
      stereotype: a.Stereotype ?? "",
      scope: a.Scope ?? "",
      lowerBound: a.LowerBound ?? null,
      upperBound: a.UpperBound ?? null,
      length: numberOrNull(a.Length),
      precision: numberOrNull(a.Precision),
      scale: numberOrNull(a.Scale),
      default: a.Default ?? null,
      isStatic: flag(a.IsStatic),
      isCollection: flag(a.IsCollection),
      isOrdered: flag(a.IsOrdered),
      allowDuplicates: flag(a.AllowDuplicates),
      notes: a.Notes ?? null,
      position: Number(a.Pos ?? 0),
      tags: tagsByAttribute.get(String(a.ID)) ?? {},
    });
  }
  for (const o of operations) {
    byObject.get(String(o.Object_ID))?.operations.push({
      operationGuid: `op_${o.ea_guid}`,
      name: o.Name ?? "",
      stereotype: o.Stereotype ?? "",
      returnType: o.Type ?? "",
      scope: o.Scope ?? "",
      isStatic: flag(o.IsStatic),
      isAbstract: flag(o.Abstract),
      notes: o.Notes ?? null,
      position: Number(o.Pos ?? 0),
      parameters: paramsByOperation.get(String(o.OperationID)) ?? [],
    });
  }
  return result;
}

// ─── Package subtree (Z3, Z4) ────────────────────────────────────────────────

/**
 * `subtree(Package_ID)`: one package and every package under it, through t_package.Parent_ID.
 * Takes the root's ea_guid as its one parameter. A cycle in Parent_ID stops at SQL Server's
 * recursion limit (100 levels) with an error rather than looping.
 */
export const PACKAGE_SUBTREE_CTE = `subtree AS (
    SELECT Package_ID FROM t_package WHERE ea_guid = ?
    UNION ALL
    SELECT child.Package_ID FROM t_package child JOIN subtree s ON child.Parent_ID = s.Package_ID
  )`;

const IN_SUBTREE = "Package_ID IN (SELECT Package_ID FROM subtree)";

/** Deeper than any real model; a Parent_ID cycle stops here instead of at SQL Server's recursion error. */
const PACKAGE_PATH_MAX_DEPTH = 64;

/**
 * Every ancestor of each given package ({GUID}), itself included, up through t_package.Parent_ID:
 * one row per (start_id, ancestor) with its depth above the start. One query for a whole
 * page of elements — the path is per package, not per element.
 */
export function buildPackagePathQuery(packageGuids: string[]): { query: string; params: string[] } {
  return {
    query: `WITH ancestry AS (
        SELECT p.Package_ID AS start_id, p.Package_ID, p.Parent_ID, p.ea_guid, p.Name, 0 AS depth
          FROM t_package p WHERE p.ea_guid IN (${packageGuids.map(() => "?").join(",")})
        UNION ALL
        SELECT a.start_id, p.Package_ID, p.Parent_ID, p.ea_guid, p.Name, a.depth + 1
          FROM t_package p JOIN ancestry a ON p.Package_ID = a.Parent_ID
         WHERE a.Parent_ID <> 0 AND a.depth < ${PACKAGE_PATH_MAX_DEPTH}
      )
      SELECT start_id, Package_ID, Parent_ID, ea_guid, Name, depth FROM ancestry`,
    params: packageGuids,
  };
}

/**
 * The rows of buildPackagePathQuery → for each start package, by its {GUID}, its path from the
 * root down. The top package (Parent_ID 0) is the model root, mr_; the rest are pk_. A cycle in
 * Parent_ID is cut where a package would come round again.
 */
export function toPackagePaths(rows: Array<Record<string, string | null>>): Map<string, PackagePathEntry[]> {
  const byStart = new Map<number, Array<Record<string, string | null>>>();
  for (const r of rows) {
    const start = Number(r.start_id);
    byStart.set(start, [...(byStart.get(start) ?? []), r]);
  }
  const paths = new Map<string, PackagePathEntry[]>();
  for (const ancestors of byStart.values()) {
    ancestors.sort((a, b) => Number(a.depth) - Number(b.depth));
    const seen = new Set<string>();
    const upwards: PackagePathEntry[] = [];
    for (const a of ancestors) {
      if (seen.has(String(a.Package_ID))) break;
      seen.add(String(a.Package_ID));
      upwards.push({ guid: `${Number(a.Parent_ID) === 0 ? "mr" : "pk"}_${a.ea_guid}`, name: a.Name ?? "" });
    }
    paths.set(ancestors[0]!.ea_guid ?? "", upwards.reverse());
  }
  return paths;
}

/** For each kind of write-scope reference, a scalar subquery giving its Package_ID from one parameter. */
const PACKAGE_OF: Record<ScopeRef["kind"], string> = {
  pk: "SELECT TOP 1 Package_ID FROM t_package WHERE ea_guid = ?",
  mr: "SELECT TOP 1 Package_ID FROM t_package WHERE ea_guid = ?",
  el: "SELECT TOP 1 Package_ID FROM t_object WHERE ea_guid = ?",
  dg: "SELECT TOP 1 Package_ID FROM t_diagram WHERE ea_guid = ?",
  diagramId: "SELECT TOP 1 Package_ID FROM t_diagram WHERE Diagram_ID = ?",
  con: "SELECT TOP 1 o.Package_ID FROM t_connector c JOIN t_object o ON o.Object_ID = c.Start_Object_ID WHERE c.ea_guid = ?",
  at: "SELECT TOP 1 o.Package_ID FROM t_attribute a JOIN t_object o ON o.Object_ID = a.Object_ID WHERE a.ea_guid = ?",
  op: "SELECT TOP 1 o.Package_ID FROM t_operation x JOIN t_object o ON o.Object_ID = x.Object_ID WHERE x.ea_guid = ?",
};
const SUBTREE_OBJECTS = `SELECT o.Object_ID FROM t_object o WHERE o.${IN_SUBTREE}`;

export interface PackageChanges {
  packageGuid: string;
  packageName: string;
  /** Elements in the subtree, packages' own element rows not counted. */
  elementCount: number;
  /** Packages in the subtree, the root included. */
  packageCount: number;
  diagramCount: number;
  /** Connectors with at least one end in the subtree. */
  connectorCount: number;
  attributeCount: number;
  /** Newest ModifiedDate across elements, packages and diagrams; ISO 8601, repository local time. */
  lastModified: string | null;
  /**
   * Changes when anything in the subtree changes, deletions included. t_connector has no
   * modification date, so a changed or deleted relationship shows here and nowhere else.
   */
  checksum: string;
  /** Elements modified after `since`, newest first; at most 1,000. */
  changedSince?: Array<{ elementGuid: string; name: string; type: string; modified: string | null }>;
  changedSinceTruncated?: boolean;
}

/** One row of counts, newest dates and per-table checksums for a package subtree. */
export function buildPackageChangesQuery(packageGuid: string): { query: string; params: unknown[] } {
  const root = toEaGuid(packageGuid);
  return {
    query: `WITH ${PACKAGE_SUBTREE_CTE}
      SELECT
        (SELECT p.Name FROM t_package p WHERE p.ea_guid = ?) AS root_name,
        (SELECT COUNT(*) FROM subtree) AS package_count,
        (SELECT COUNT(*) FROM t_object o WHERE o.${IN_SUBTREE} AND o.Object_Type <> 'Package') AS element_count,
        (SELECT COUNT(*) FROM t_diagram d WHERE d.${IN_SUBTREE}) AS diagram_count,
        (SELECT COUNT(*) FROM t_connector c
          WHERE c.Start_Object_ID IN (${SUBTREE_OBJECTS}) OR c.End_Object_ID IN (${SUBTREE_OBJECTS})) AS connector_count,
        (SELECT COUNT(*) FROM t_attribute a WHERE a.Object_ID IN (${SUBTREE_OBJECTS})) AS attribute_count,
        (SELECT MAX(o.ModifiedDate) FROM t_object o WHERE o.${IN_SUBTREE}) AS objects_modified,
        (SELECT MAX(p.ModifiedDate) FROM t_package p WHERE p.${IN_SUBTREE}) AS packages_modified,
        (SELECT MAX(d.ModifiedDate) FROM t_diagram d WHERE d.${IN_SUBTREE}) AS diagrams_modified,
        (SELECT CHECKSUM_AGG(BINARY_CHECKSUM(o.Object_ID, o.Name, o.Object_Type, o.Stereotype, o.Alias,
                o.Package_ID, o.ParentID, o.Classifier, o.ModifiedDate, o.Status, o.Version))
           FROM t_object o WHERE o.${IN_SUBTREE}) AS objects_sum,
        (SELECT CHECKSUM_AGG(BINARY_CHECKSUM(c.Connector_ID, c.Connector_Type, c.SubType, c.Name, c.Stereotype,
                c.Direction, c.Start_Object_ID, c.End_Object_ID, c.SourceCard, c.DestCard, c.SourceRole,
                c.DestRole, c.SourceIsAggregate, c.DestIsAggregate))
           FROM t_connector c
          WHERE c.Start_Object_ID IN (${SUBTREE_OBJECTS}) OR c.End_Object_ID IN (${SUBTREE_OBJECTS})) AS connectors_sum,
        (SELECT CHECKSUM_AGG(BINARY_CHECKSUM(a.ID, a.Object_ID, a.Name, a.Type, a.Stereotype, a.Scope,
                a.LowerBound, a.UpperBound, a.AllowDuplicates, a.Length, a.Precision, a.Scale, a.Pos))
           FROM t_attribute a WHERE a.Object_ID IN (${SUBTREE_OBJECTS})) AS attributes_sum,
        (SELECT CHECKSUM_AGG(BINARY_CHECKSUM(d.Diagram_ID, d.Name, d.Diagram_Type, d.Package_ID, d.ModifiedDate))
           FROM t_diagram d WHERE d.${IN_SUBTREE}) AS diagrams_sum,
        (SELECT CHECKSUM_AGG(BINARY_CHECKSUM(p.Package_ID, p.Name, p.Parent_ID, p.ModifiedDate))
           FROM t_package p WHERE p.${IN_SUBTREE}) AS packages_sum`,
    params: [root, root],
  };
}

/** Accepts "2026-11-10", "2026-11-10T08:27" or "2026-11-10T08:27:36(.123)" — no zone, as EA stores. */
export function sinceParameter(since: string): string {
  const s = since.trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,7})?)?)?$/.test(s)) {
    throw new Error(`'${since}' is not a date to compare with: give it as lastModified or modified come back, ` +
      "e.g. 2026-11-10T08:27:36 (repository local time, no zone).");
  }
  return s.includes("T") ? s : `${s}T00:00:00`;
}

/** Elements in the subtree modified after the given time, newest first. */
export function buildChangedSinceQuery(packageGuid: string, since: string): { query: string; params: unknown[] } {
  return {
    query: `WITH ${PACKAGE_SUBTREE_CTE}
      SELECT TOP 1001 o.ea_guid, o.Name, o.Object_Type, o.ModifiedDate
        FROM t_object o
       WHERE o.${IN_SUBTREE} AND o.ModifiedDate > CONVERT(datetime2, ?, 126)
       ORDER BY o.ModifiedDate DESC, o.Object_ID`,
    params: [toEaGuid(packageGuid), sinceParameter(since)],
  };
}

/** Reads the row buildPackageChangesQuery selects; null when the package does not exist. */
export function toPackageChanges(packageGuid: string, row: Record<string, string | null> | undefined): PackageChanges | null {
  if (!row || Number(row.package_count ?? 0) === 0) return null;
  const counts = ["element_count", "package_count", "diagram_count", "connector_count", "attribute_count"]
    .map(k => Number(row[k] ?? 0));
  const sums = ["objects_sum", "connectors_sum", "attributes_sum", "diagrams_sum", "packages_sum"].map(k => row[k] ?? "");
  const dates = [row.objects_modified, row.packages_modified, row.diagrams_modified]
    .map(isoDate).filter((d): d is string => d !== null).sort();
  return {
    packageGuid: packageGuid.trim(),
    packageName: row.root_name ?? "",
    elementCount: counts[0]!,
    packageCount: counts[1]!,
    diagramCount: counts[2]!,
    connectorCount: counts[3]!,
    attributeCount: counts[4]!,
    lastModified: dates.at(-1) ?? null,
    checksum: createHash("sha256").update([...counts, ...sums].join("|")).digest("hex").slice(0, 16),
  };
}

export interface FindElementsFilter {
  /** pk_ identifiers — elements directly in these packages. */
  packageGuids?: string[] | undefined;
  /** pk_ identifier — elements in every package sharing its parent (siblings, itself included). */
  siblingsOfPackage?: string | undefined;
  objectType?: string | undefined;
  stereotype?: string | undefined;
  /** SQL LIKE pattern on Name, e.g. '03%Procesy'. */
  nameLike?: string | undefined;
  /** pk_ / mr_ identifier — elements in this package and in every package under it. */
  packageSubtree?: string | undefined;
  /**
   * Cursor: the nextCursor of the previous page (an Object_ID), or 0 for the first page of a
   * filter without packageSubtree. Paging orders by Object_ID, which new elements only extend,
   * so walking the pages reads each element once.
   */
  after?: number | undefined;
  limit?: number | undefined;
}

/**
 * Parameterised SELECT for findElements — pure, so it can be tested. `paged` says the rows are
 * ordered by Object_ID and carry it, so the last one is the next page's cursor.
 */
export function buildFindElementsQuery(filter: FindElementsFilter): { query: string; params: unknown[]; paged: boolean } {
  const where: string[] = [];
  const params: unknown[] = [];
  const pkgModes = [filter.packageGuids?.length ? 1 : 0, filter.siblingsOfPackage ? 1 : 0, filter.packageSubtree ? 1 : 0]
    .reduce((a, b) => a + b, 0);
  if (pkgModes > 1) throw new Error("Give packageGuids OR siblingsOfPackage OR packageSubtree, not more than one.");
  if (pkgModes === 0 && !filter.objectType && !filter.stereotype && !filter.nameLike) {
    throw new Error("Give at least one filter (packages, objectType, stereotype or nameLike).");
  }
  const paged = filter.packageSubtree !== undefined || filter.after !== undefined;
  if (filter.packageSubtree) {
    where.push(`o.${IN_SUBTREE}`);
    params.push(toEaGuid(filter.packageSubtree));
  }
  if (filter.packageGuids?.length) {
    if (filter.packageGuids.length > 500) throw new Error("packageGuids is limited to 500 per call.");
    where.push(`o.Package_ID IN (SELECT Package_ID FROM t_package WHERE ea_guid IN (${filter.packageGuids.map(() => "?").join(",")}))`);
    params.push(...filter.packageGuids.map(toEaGuid));
  }
  if (filter.siblingsOfPackage) {
    where.push("o.Package_ID IN (SELECT s.Package_ID FROM t_package s WHERE s.Parent_ID = (SELECT Parent_ID FROM t_package WHERE ea_guid = ?))");
    params.push(toEaGuid(filter.siblingsOfPackage));
  }
  if (filter.objectType) { where.push("o.Object_Type = ?"); params.push(filter.objectType); }
  if (filter.stereotype) { where.push("o.Stereotype = ?"); params.push(filter.stereotype); }
  if (filter.nameLike) { where.push("o.Name LIKE ?"); params.push(filter.nameLike); }
  if (filter.after !== undefined) {
    if (!Number.isInteger(filter.after) || filter.after < 0) throw new Error("after is a nextCursor value (a whole number ≥ 0).");
    where.push("o.Object_ID > ?");
    params.push(filter.after);
  }
  const limit = Math.min(Math.max(filter.limit ?? 500, 1), 5000);
  const select =
      `SELECT TOP ${limit + 1} ${paged ? "o.Object_ID AS object_id, " : ""}${ELEMENT_COLUMNS}
         FROM t_object o
         ${ELEMENT_JOINS}
        WHERE ${where.join(" AND ")}
        ORDER BY ${paged ? "o.Object_ID" : "p.Name, o.TPos, o.Name"}`;
  // The subtree CTE's one parameter comes first: it is the first placeholder in the text.
  return { query: filter.packageSubtree ? `WITH ${PACKAGE_SUBTREE_CTE}\n      ${select}` : select, params, paged };
}

// ─── Client ──────────────────────────────────────────────────────────────────

export class EaDbClient {
  private readonly cfg: DbConfig;

  constructor(cfg: DbConfig) {
    this.cfg = cfg;
  }

  // ── Python bridge query executor ───────────────────────────────────────────

  private async runQuery<T = Record<string, unknown>>(
    query: string,
    params: unknown[] = []
  ): Promise<{ rows: T[]; columns: string[]; rowsAffected: number }> {
    const input = JSON.stringify({
      server:   this.cfg.server,
      port:     this.cfg.port,
      database: this.cfg.database,
      user:     this.cfg.user,
      password: this.cfg.password,
      driver:   ODBC_DRIVER,
      query,
      params
    });

    try {
      const { stdout, stderr } = await runBridge(input, this.cfg.requestTimeoutMs + 5000);

      if (stderr) {
        const cleanErr = stderr.trim();
        if (cleanErr) throw new Error(`Python bridge stderr: ${cleanErr}`);
      }

      const result = JSON.parse(stdout.trim());
      if (!result.ok) {
        throw new Error(result.error ?? "Unknown DB error");
      }

      return {
        rows: (result.rows ?? []) as T[],
        columns: result.columns ?? [],
        rowsAffected: result.rowsAffected ?? result.rowCount ?? 0
      };
    } catch (err: unknown) {
      if (err instanceof SyntaxError) {
        throw new Error("Python bridge returned invalid JSON");
      }
      // Every error from here becomes a tool result the model reads.
      throw new Error(redactDbSecrets(err instanceof Error ? err.message : String(err), this.cfg.password));
    }
  }

  /**
   * Run write items through the whitelist + transaction wrapper in db-writes.ts.
   *
   * One bridge run per chunk; a chunk is one transaction. Returns rows affected per item
   * key, and how many transactions it took (1 unless the input exceeded the parameter
   * limit — then atomicity holds per chunk, not for the whole call).
   */
  async runWriteItems(items: WriteItem[]): Promise<{ counts: Map<string, number>; transactions: number }> {
    const batches = buildBatches(items);
    const rows: Array<{ k: string; n: string }> = [];
    for (const batch of batches) {
      const result = await this.runQuery<{ k: string; n: string }>(batch.query, batch.params);
      rows.push(...result.rows);
    }
    return { counts: collectCounts(rows), transactions: batches.length };
  }

  /** Read-only helper for the db read tools: one parameterised SELECT, rows as returned. */
  async select<T = Record<string, string | null>>(query: string, params: unknown[] = []): Promise<T[]> {
    if (!/^\s*(SELECT|WITH)\b/i.test(query)) {
      throw new Error("select() accepts a single SELECT statement only.");
    }
    const { rows } = await this.runQuery<T>(query, params);
    return rows;
  }

  /**
   * The diagram's integer id and every object's current ObjectStyle, in ONE query
   * (LEFT JOIN, so an empty diagram still returns its id and a missing one returns null).
   */
  async getDiagramState(diagramGuid: string): Promise<DiagramState> {
    const rows = await this.select<{ Diagram_ID: string; ea_guid: string | null; ObjectStyle: string | null }>(
      `SELECT d.Diagram_ID, o.ea_guid, dobj.ObjectStyle
         FROM t_diagram d
         LEFT JOIN t_diagramobjects dobj ON dobj.Diagram_ID = d.Diagram_ID
         LEFT JOIN t_object o ON o.Object_ID = dobj.Object_ID
        WHERE d.ea_guid = ?`,
      [toEaGuid(diagramGuid)]
    );
    const objects = new Map<string, string | null>();
    for (const r of rows) if (r.ea_guid) objects.set(r.ea_guid.toUpperCase(), r.ObjectStyle);
    return { diagramId: rows[0] ? Number(rows[0].Diagram_ID) : null, objects };
  }

  /**
   * Place / move / restack / restyle elements on a diagram, addressed by element GUID.
   * Two bridge runs: one read (getDiagramState), one transactional write.
   */
  async setDiagramGeometry(
    diagramGuid: string,
    inputs: GeometryInput[],
    options: { placeMissing: boolean }
  ): Promise<{
    diagramFound: boolean;
    results: Array<{ elementGuid: string; action: "moved" | "placed" | "skipped"; reason?: string }>;
    transactions: number;
  }> {
    const state = await this.getDiagramState(diagramGuid);
    if (state.diagramId === null) {
      return { diagramFound: false, results: [], transactions: 0 };
    }
    const { items, skipped, action } = geometryItems(diagramGuid, inputs, state, options);
    const { counts, transactions } = await this.runWriteItems(items);
    const results: Array<{ elementGuid: string; action: "moved" | "placed" | "skipped"; reason?: string }> = [];
    for (const item of items) {
      const done = (counts.get(item.key) ?? 0) > 0;
      const act = action.get(item.key);
      results.push(done
        ? { elementGuid: item.key, action: act === "place" ? "placed" : "moved" }
        : { elementGuid: item.key, action: "skipped", reason: act === "place" ? "Element not found in t_object" : "No row updated" });
    }
    for (const s of skipped) results.push({ elementGuid: s.elementGuid, action: "skipped", reason: s.reason });
    return { diagramFound: true, results, transactions };
  }

  /**
   * The connector a just-finished OSLC create produced. PCS returns no identifier for it,
   * but Connector_ID grows in creation order (verified live: 4135, 4136, 4137), so the
   * highest id between the two ends, of the requested type, is the one just created.
   * Falls back to ignoring the type when EA stored it under a different name.
   */
  async findNewestConnector(
    sourceGuid: string, targetGuid: string, connectorType?: string
  ): Promise<{ connectorGuid: string; connectorId: number; connectorType: string } | null> {
    const base = `SELECT TOP 1 c.ea_guid, c.Connector_ID, c.Connector_Type
                    FROM t_connector c
                    JOIN t_object s ON s.Object_ID = c.Start_Object_ID
                    JOIN t_object e ON e.Object_ID = c.End_Object_ID
                   WHERE s.ea_guid = ? AND e.ea_guid = ?`;
    const ends = [toEaGuid(sourceGuid), toEaGuid(targetGuid)];
    const attempts: Array<[string, unknown[]]> = connectorType
      ? [[`${base} AND c.Connector_Type = ? ORDER BY c.Connector_ID DESC`, [...ends, connectorType]],
         [`${base} ORDER BY c.Connector_ID DESC`, ends]]
      : [[`${base} ORDER BY c.Connector_ID DESC`, ends]];
    for (const [query, params] of attempts) {
      const rows = await this.select<{ ea_guid: string; Connector_ID: string; Connector_Type: string }>(query, params);
      const r = rows[0];
      if (r) return { connectorGuid: `con_${r.ea_guid}`, connectorId: Number(r.Connector_ID), connectorType: r.Connector_Type };
    }
    return null;
  }

  /**
   * Draw the model's connectors on a diagram (C5): every connector whose two ends are on
   * it gets a t_diagramlinks row, attached to the facing edges of the two shapes. Objects
   * without a DUID get one first. Already-drawn connectors are kept unless `redraw`.
   * No layout — positions are whatever the diagram has now.
   */
  async drawDiagramLinks(
    diagramGuid: string,
    options: { redraw: boolean; excludeTypes: string[] }
  ): Promise<{ diagramFound: boolean; drawn: number; redrawn: number; alreadyDrawn: number;
               duidsAdded: number; skipped: Array<{ connectorGuid: string; reason: string }>; transactions: number }> {
    const objects = await this.getDiagramObjects(diagramGuid);
    const diagramId = objects[0]?.diagramIntId ?? await this.getDiagramId(diagramGuid);
    const empty = { drawn: 0, redrawn: 0, alreadyDrawn: 0, duidsAdded: 0, skipped: [], transactions: 0 };
    if (diagramId === null || diagramId === undefined) return { diagramFound: false, ...empty };
    if (objects.length < 2) return { diagramFound: true, ...empty };

    const connectors = await this.getModelConnectorsAmong(objects.map(o => o.elementGuid));
    const drawnIds = new Set((await this.getDiagramLinks(diagramGuid)).map(l => l.connectorId));
    const box = (o: { left: number; top: number; width: number; height: number }) =>
      ({ x: o.left, y: o.top, width: o.width, height: o.height });

    const { items, duidsAdded, skipped } = diagramLinkItems(
      diagramId,
      objects.map(o => ({
        elementGuid: o.elementGuid, left: o.logicalLeft, top: o.logicalTop,
        width: o.logicalWidth, height: o.logicalHeight, duid: o.duid, objectStyle: o.objectStyle
      })),
      connectors,
      drawnIds,
      (from, to, srcDuid, tgtDuid) => ({
        geometry: buildGeometry(edgeTowards(box(from), box(to))),
        style: buildStyle(srcDuid, tgtDuid)
      }),
      options
    );
    const { counts, transactions } = await this.runWriteItems(items);
    let drawn = 0, redrawn = 0;
    for (const item of items) {
      if (!item.key.startsWith("link:")) continue;
      const n = counts.get(item.key) ?? 0;
      const guid = item.key.slice(5);
      const wasDrawn = connectors.some(c => c.connectorGuid === guid && drawnIds.has(c.connectorId));
      if (n > 0) wasDrawn ? redrawn++ : drawn++;
    }
    const inScope = connectors.filter(c => drawnIds.has(c.connectorId)).length;
    return { diagramFound: true, drawn, redrawn, alreadyDrawn: options.redraw ? 0 : inScope,
             duidsAdded, skipped, transactions };
  }

  /** NOT NULL, no-default, non-identity t_xref columns beyond the ones we always write — per database. */
  private static readonly xrefExtrasCache = new Map<string, Record<string, string | number>>();

  /**
   * Columns t_xref needs on THIS schema that a stereotype row does not naturally carry,
   * each with a neutral seed (0 for numbers, '' for text). EA schema versions differ here,
   * so it is read, not hard-coded — once per server+database.
   */
  async xrefRequiredExtras(): Promise<Record<string, string | number>> {
    const cacheKey = `${this.cfg.server}/${this.cfg.database}`;
    const cached = EaDbClient.xrefExtrasCache.get(cacheKey);
    if (cached) return cached;
    const rows = await this.select<{ COLUMN_NAME: string; DATA_TYPE: string }>(
      `SELECT c.COLUMN_NAME, c.DATA_TYPE
         FROM INFORMATION_SCHEMA.COLUMNS c
        WHERE c.TABLE_NAME = 't_xref' AND c.IS_NULLABLE = 'NO' AND c.COLUMN_DEFAULT IS NULL
          AND COLUMNPROPERTY(OBJECT_ID('t_xref'), c.COLUMN_NAME, 'IsIdentity') = 0`
    );
    const always = new Set(["XrefID", "Name", "Type", "Visibility", "Client", "Supplier", "Description"]);
    const numeric = new Set(["int", "bigint", "smallint", "tinyint", "bit", "numeric", "decimal", "float", "real"]);
    const extras: Record<string, string | number> = {};
    for (const r of rows) {
      if (always.has(r.COLUMN_NAME)) continue;
      extras[r.COLUMN_NAME] = numeric.has(r.DATA_TYPE.toLowerCase()) ? 0 : "";
    }
    EaDbClient.xrefExtrasCache.set(cacheKey, extras);
    return extras;
  }

  /** Stereotype (+ t_xref), ParentID, Classifier on elements — one transaction (C1). */
  async setElementProperties(inputs: ElementPropertiesInput[]): Promise<{
    results: Array<{ elementGuid: string; property: string; applied: boolean }>;
    transactions: number;
  }> {
    const needsXref = inputs.some(i => i.stereotype !== undefined);
    const extras = needsXref ? await this.xrefRequiredExtras() : {};
    const items = elementPropertyItems(inputs, extras, () => `{${randomUUID().toUpperCase()}}`);
    const { counts, transactions } = await this.runWriteItems(items);
    return {
      results: items.map(item => {
        const at = item.key.lastIndexOf(":");
        return { elementGuid: item.key.slice(0, at), property: item.key.slice(at + 1), applied: (counts.get(item.key) ?? 0) > 0 };
      }),
      transactions
    };
  }

  /**
   * Resolve a connector selection to con_ identifiers. Exactly one mode:
   *   - connectorGuids: as given (existence is checked by the write itself)
   *   - between: [{sourceGuid, targetGuid}] — connectors from source to target
   *   - amongElements: connectors with BOTH ends in the set
   * `matchType` / `matchName` narrow the between/among modes.
   */
  async resolveConnectors(selection: {
    connectorGuids?: string[] | undefined;
    between?: Array<{ sourceGuid: string; targetGuid: string }> | undefined;
    amongElements?: string[] | undefined;
    matchType?: string | undefined;
    matchName?: string | undefined;
  }): Promise<string[]> {
    const modes = [selection.connectorGuids, selection.between, selection.amongElements].filter(m => m && m.length > 0);
    if (modes.length !== 1) throw new Error("Select connectors ONE way: connectorGuids, between or amongElements.");
    if (selection.connectorGuids?.length) return selection.connectorGuids.map(g => `con_${toEaGuid(g)}`);

    const filters: string[] = [];
    const filterParams: unknown[] = [];
    if (selection.matchType) { filters.push("c.Connector_Type = ?"); filterParams.push(selection.matchType); }
    if (selection.matchName !== undefined) { filters.push("ISNULL(c.Name, '') = ?"); filterParams.push(selection.matchName); }
    const where = filters.length ? ` AND ${filters.join(" AND ")}` : "";

    const found = new Set<string>();
    if (selection.between?.length) {
      for (const pair of selection.between) {
        const rows = await this.select<{ ea_guid: string }>(
          `SELECT c.ea_guid FROM t_connector c
             JOIN t_object s ON s.Object_ID = c.Start_Object_ID
             JOIN t_object e ON e.Object_ID = c.End_Object_ID
            WHERE s.ea_guid = ? AND e.ea_guid = ?${where}`,
          [toEaGuid(pair.sourceGuid), toEaGuid(pair.targetGuid), ...filterParams]);
        rows.forEach(r => found.add(`con_${r.ea_guid}`));
      }
    } else {
      const guids = [...new Set(selection.amongElements!.map(toEaGuid))];
      if (guids.length > 900) throw new Error("amongElements is limited to 900 elements per call.");
      const ph = guids.map(() => "?").join(",");
      const rows = await this.select<{ ea_guid: string }>(
        `SELECT c.ea_guid FROM t_connector c
          WHERE c.Start_Object_ID IN (SELECT Object_ID FROM t_object WHERE ea_guid IN (${ph}))
            AND c.End_Object_ID   IN (SELECT Object_ID FROM t_object WHERE ea_guid IN (${ph}))${where}`,
        [...guids, ...guids, ...filterParams]);
      rows.forEach(r => found.add(`con_${r.ea_guid}`));
    }
    return [...found];
  }

  /** Type, SubType, Name and profile stereotype (+ t_xref) on connectors — one transaction (C2). */
  async setConnectorProperties(connectorGuids: string[], changes: ConnectorChanges): Promise<{
    results: Array<{ connectorGuid: string; applied: boolean }>;
    transactions: number;
  }> {
    if (connectorGuids.length === 0) return { results: [], transactions: 0 };
    const extras = changes.stereotype !== undefined ? await this.xrefRequiredExtras() : {};
    const items = connectorPropertyItems(connectorGuids, changes, extras, () => `{${randomUUID().toUpperCase()}}`);
    const { counts, transactions } = await this.runWriteItems(items);
    return { results: items.map(i => ({ connectorGuid: i.key, applied: (counts.get(i.key) ?? 0) > 0 })), transactions };
  }

  /** Diagram_Type and/or nesting under an element — one transaction (C3). */
  async setDiagramProperties(
    diagramGuid: string,
    changes: { diagramType?: string | undefined; parentElementGuid?: string | null | undefined }
  ): Promise<{ results: Array<{ property: string; applied: boolean }> }> {
    const items = diagramPropertyItems(diagramGuid, changes);
    const { counts } = await this.runWriteItems(items);
    return { results: items.map(i => ({ property: i.key, applied: (counts.get(i.key) ?? 0) > 0 })) };
  }

  /** Replace the structured scenarios of use cases — one transaction (C6). */
  async setUseCaseScenarios(inputs: Array<{ elementGuid: string; scenarios: ScenarioInput[] }>): Promise<{
    results: Array<{ elementGuid: string; applied: boolean }>;
    transactions: number;
  }> {
    const items = useCaseScenarioItems(inputs, () => `{${randomUUID().toUpperCase()}}`);
    const { counts, transactions } = await this.runWriteItems(items);
    return { results: items.map(i => ({ elementGuid: i.key, applied: (counts.get(i.key) ?? 0) > 0 })), transactions };
  }

  /**
   * Everything the browser tree knows about elements, by GUID (E2): type, stereotype,
   * package, the owning element (ParentID) and the classifier, plus whether the element owns
   * a child diagram. Unknown GUIDs are simply absent from the result.
   */
  async getElements(elementGuids: string[], options: { includePackagePath?: boolean | undefined } = {}): Promise<ElementInfo[]> {
    const guids = [...new Set(elementGuids.map(toEaGuid))];
    const out: ElementInfo[] = [];
    for (let i = 0; i < guids.length; i += 900) {
      const chunk = guids.slice(i, i + 900);
      const rows = await this.select<Record<string, string | null>>(
        `SELECT ${ELEMENT_COLUMNS}
           FROM t_object o
           ${ELEMENT_JOINS}
          WHERE o.ea_guid IN (${chunk.map(() => "?").join(",")})`,
        chunk);
      out.push(...await this.toElements(rows, options.includePackagePath));
    }
    return out;
  }

  /** Rows of ELEMENT_COLUMNS → elements, with each one's package path when asked for. */
  private async toElements(rows: Array<Record<string, string | null>>, includePackagePath?: boolean): Promise<ElementInfo[]> {
    const elements = rows.map(toElementInfo);
    if (!includePackagePath) return elements;
    const paths = await this.packagePaths(rows.flatMap(r => (r.pkg_guid ? [r.pkg_guid] : [])));
    return elements.map((e, n) => ({ ...e, packagePath: paths.get(rows[n]!.pkg_guid ?? "") ?? [] }));
  }

  /**
   * The path from the model root down to each package ({GUID}), the package itself last.
   * One recursive query per 900 distinct packages, however many elements share them.
   */
  async packagePaths(packageGuids: string[]): Promise<Map<string, PackagePathEntry[]>> {
    const ids = [...new Set(packageGuids)];
    const paths = new Map<string, PackagePathEntry[]>();
    for (let i = 0; i < ids.length; i += 900) {
      const { query, params } = buildPackagePathQuery(ids.slice(i, i + 900));
      const rows = await this.select<Record<string, string | null>>(query, params);
      for (const [guid, path] of toPackagePaths(rows)) paths.set(guid, path);
    }
    return paths;
  }

  /**
   * The structured scenarios of use cases (the Scenarios tab, t_objectscenarios), in the order
   * EA lists them, each with its steps parsed from XMLContent. OSLC has no scenario support.
   * Elements without scenarios come back with an empty list; unknown GUIDs are absent.
   */
  async getUseCaseScenarios(elementGuids: string[]): Promise<UseCaseScenarios[]> {
    const guids = [...new Set(elementGuids.map(toEaGuid))];
    const out: UseCaseScenarios[] = [];
    for (let i = 0; i < guids.length; i += 900) {
      const chunk = guids.slice(i, i + 900);
      const elements = await this.select<Record<string, string | null>>(
        `SELECT o.Object_ID, o.ea_guid, o.Name, o.Object_Type
           FROM t_object o WHERE o.ea_guid IN (${chunk.map(() => "?").join(",")})`,
        chunk);
      if (elements.length === 0) continue;
      const ids = elements.map(e => Number(e.Object_ID));
      // EA lists by EValue; rows written before it kept the order all share 0, so the basic path
      // goes first among equals, then alternates, then exceptions.
      const rows = await this.select<Record<string, string | null>>(
        `SELECT s.Object_ID, s.ea_guid, s.Scenario, s.ScenarioType, s.EValue, s.Notes, s.XMLContent
           FROM t_objectscenarios s
          WHERE s.Object_ID IN (${ids.map(() => "?").join(",")})
          ORDER BY s.Object_ID, s.EValue,
                   CASE s.ScenarioType WHEN 'Basic Path' THEN 0 WHEN 'Alternate' THEN 1 ELSE 2 END, s.Scenario`,
        ids);
      const byObject = new Map<string, UseCaseScenarios>();
      for (const e of elements) {
        const entry: UseCaseScenarios = { elementGuid: `el_${e.ea_guid}`, name: e.Name ?? "", type: e.Object_Type ?? "", scenarios: [] };
        byObject.set(String(e.Object_ID), entry);
        out.push(entry);
      }
      for (const r of rows) byObject.get(String(r.Object_ID))?.scenarios.push(toUseCaseScenario(r));
    }
    return out;
  }

  /**
   * Attributes, operations and enumeration values of many elements at once, from t_attribute,
   * t_attributetag, t_operation and t_operationparams. OSLC gives an attribute's name, type,
   * visibility and default only; a data model read back from EA needs bounds, length, keys and
   * the values of an enumeration, which are attributes of the Enumeration element.
   *
   * Values come as EA stores them, without reading a convention into them: on a table, EA keeps
   * a column's NOT NULL in AllowDuplicates and its keys as «PK»/«FK» operations whose parameters
   * name the columns, and it is the caller who decides to read them that way.
   */
  async getElementFeatures(elementGuids: string[]): Promise<ElementFeatures[]> {
    const guids = [...new Set(elementGuids.map(toEaGuid))];
    const out: ElementFeatures[] = [];
    for (let i = 0; i < guids.length; i += 900) {
      const chunk = guids.slice(i, i + 900);
      const elements = await this.select<Record<string, string | null>>(
        `SELECT o.Object_ID, o.ea_guid, o.Name, o.Object_Type, o.Stereotype
           FROM t_object o WHERE o.ea_guid IN (${chunk.map(() => "?").join(",")})`,
        chunk);
      if (elements.length === 0) continue;
      const ids = elements.map(e => Number(e.Object_ID));
      const idList = ids.map(() => "?").join(",");

      const attributes = await this.select<Record<string, string | null>>(
        `SELECT a.Object_ID, a.ID, a.ea_guid, a.Name, a.Type, a.Stereotype, a.Scope,
                a.LowerBound, a.UpperBound, a.Length, a.Precision, a.Scale, a.[Default],
                a.IsStatic, a.IsCollection, a.IsOrdered, a.AllowDuplicates, a.Notes, a.Pos,
                cl.ea_guid AS cl_guid
           FROM t_attribute a
           LEFT JOIN t_object cl ON cl.Object_ID = TRY_CAST(a.Classifier AS int) AND a.Classifier <> '0'
          WHERE a.Object_ID IN (${idList})
          ORDER BY a.Object_ID, a.Pos, a.ID`, ids);
      const tags = await this.select<Record<string, string | null>>(
        `SELECT t.ElementID, t.Property, t.VALUE, t.NOTES
           FROM t_attributetag t
          WHERE t.ElementID IN (SELECT a.ID FROM t_attribute a WHERE a.Object_ID IN (${idList}))
          ORDER BY t.ElementID, t.PropertyID`, ids);
      const operations = await this.select<Record<string, string | null>>(
        `SELECT op.Object_ID, op.OperationID, op.ea_guid, op.Name, op.Stereotype, op.Type, op.Scope,
                op.IsStatic, op.Abstract, op.Notes, op.Pos
           FROM t_operation op
          WHERE op.Object_ID IN (${idList})
          ORDER BY op.Object_ID, op.Pos, op.OperationID`, ids);
      const parameters = await this.select<Record<string, string | null>>(
        `SELECT p.OperationID, p.Name, p.Type, p.Kind, p.Pos, p.[Default]
           FROM t_operationparams p
          WHERE p.OperationID IN (SELECT op.OperationID FROM t_operation op WHERE op.Object_ID IN (${idList}))
          ORDER BY p.OperationID, p.Pos`, ids);
      out.push(...groupElementFeatures(elements, attributes, tags, operations, parameters));
    }
    return out;
  }

  /**
   * The package each reference lies in, for the write scope: a package is its own; an element,
   * diagram, attribute or operation lies in its element's or diagram's package; a connector in
   * its source element's. null where the repository does not know the reference.
   */
  async packagesOf(refs: ScopeRef[]): Promise<Array<{ packageId: number; packageName: string } | null>> {
    const out: Array<{ packageId: number; packageName: string } | null> = [];
    for (let i = 0; i < refs.length; i += 900) {
      const batch = refs.slice(i, i + 900);
      const params: unknown[] = [];
      const parts = batch.map((ref, n) => {
        params.push(ref.kind === "diagramId" ? ref.id : ref.guid);
        return `SELECT ${n} AS idx, (${PACKAGE_OF[ref.kind]}) AS pid`;
      });
      const rows = await this.select<{ idx: string; pid: string | null; name: string | null }>(
        `SELECT x.idx, x.pid, p.Name AS name
           FROM (${parts.join("\n UNION ALL ")}) AS x
           LEFT JOIN t_package p ON p.Package_ID = x.pid`, params);
      const byIdx = new Map(rows.map(r => [Number(r.idx), r]));
      out.push(...batch.map((_, n) => {
        const r = byIdx.get(n);
        return r && r.pid !== null ? { packageId: Number(r.pid), packageName: r.name ?? "" } : null;
      }));
    }
    return out;
  }

  /** Of the given packages, those in the subtree of one of the roots ({GUID}s). */
  async packagesWithin(packageIds: number[], roots: string[]): Promise<Set<number>> {
    if (!packageIds.length || !roots.length) return new Set();
    const rows = await this.select<{ Package_ID: string }>(
      `WITH scope AS (
         SELECT Package_ID FROM t_package WHERE ea_guid IN (${roots.map(() => "?").join(",")})
         UNION ALL
         SELECT child.Package_ID FROM t_package child JOIN scope s ON child.Parent_ID = s.Package_ID
       )
       SELECT DISTINCT Package_ID FROM scope WHERE Package_ID IN (${packageIds.map(() => "?").join(",")})`,
      [...roots, ...packageIds]);
    return new Set(rows.map(r => Number(r.Package_ID)));
  }

  /**
   * Whether a package subtree changed, cheaply enough to ask before every read: counts, the
   * newest modification date and a checksum over its packages, elements, attributes, diagrams
   * and the connectors touching it. With `since`, also the elements modified after it.
   * null when the package does not exist.
   */
  async getPackageChanges(packageGuid: string, since?: string): Promise<PackageChanges | null> {
    const { query, params } = buildPackageChangesQuery(packageGuid);
    const [row] = await this.select<Record<string, string | null>>(query, params);
    const changes = toPackageChanges(packageGuid, row);
    if (!changes || since === undefined) return changes;
    const changedQuery = buildChangedSinceQuery(packageGuid, since);
    const changed = await this.select<Record<string, string | null>>(changedQuery.query, changedQuery.params);
    return {
      ...changes,
      changedSince: changed.slice(0, 1000).map(r => ({
        elementGuid: `el_${r.ea_guid}`, name: r.Name ?? "", type: r.Object_Type ?? "", modified: isoDate(r.ModifiedDate),
      })),
      ...(changed.length > 1000 ? { changedSinceTruncated: true } : {}),
    };
  }

  /**
   * Elements by package and/or type/stereotype (E3). `siblingsOfPackage` searches every
   * package that shares that package's parent (e.g. the org-structure and job-catalogue
   * packages next to the process package). At most `limit` rows.
   */
  async findElements(
    filter: FindElementsFilter,
    options: { includePackagePath?: boolean | undefined } = {},
  ): Promise<{ elements: ElementInfo[]; truncated: boolean; nextCursor?: number | null }> {
    const { query, params, paged } = buildFindElementsQuery(filter);
    const rows = await this.select<Record<string, string | null>>(query, params);
    const limit = filter.limit ?? 500;
    const page = rows.slice(0, limit);
    const truncated = rows.length > limit;
    const elements = await this.toElements(page, options.includePackagePath);
    if (!paged) return { elements, truncated };
    return {
      elements,
      truncated,
      nextCursor: truncated ? Number(page[page.length - 1]!.object_id) : null,
    };
  }

  /** No-op: Python bridge opens/closes per query */
  async close(): Promise<void> {}

  /** Test the connection — returns server version string. */
  async testConnection(): Promise<string> {
    const { rows } = await this.runQuery<{ version: string; db: string; login: string }>(
      "SELECT @@VERSION AS version, DB_NAME() AS db, SYSTEM_USER AS login"
    );
    const row = rows[0];
    return `login=${row?.login} db=${row?.db} version=${row?.version?.split("\n")[0]}`;
  }

  /**
   * Who SQL Server took this connection as, and whether that login may read and write this model's
   * database — the entitlement the "sql-gated" OSLC mode leans on. db_owner implies both.
   */
  async probeAccess(): Promise<{ login: string; canRead: boolean; canWrite: boolean }> {
    const { rows } = await this.runQuery<{ login: string; r: string; w: string; o: string }>(
      "SELECT SYSTEM_USER AS login, ISNULL(IS_ROLEMEMBER('db_datareader'),0) AS r, " +
      "ISNULL(IS_ROLEMEMBER('db_datawriter'),0) AS w, ISNULL(IS_ROLEMEMBER('db_owner'),0) AS o"
    );
    const row = rows[0];
    const owner = Number(row?.o) === 1;
    return { login: String(row?.login ?? ""), canRead: owner || Number(row?.r) === 1, canWrite: owner || Number(row?.w) === 1 };
  }

  /**
   * The display name EA keeps for a user ("Jan NOVÁK"), from t_secuser by any of the given
   * logins. PCS checks the person fields of what OSLC writes (a test's Run By) against these names.
   */
  async eaUserFullName(logins: string[]): Promise<string | null> {
    const names = logins.filter(Boolean);
    if (!names.length) return null;
    const { rows } = await this.runQuery<{ FirstName: string | null; Surname: string | null }>(
      `SELECT TOP 1 FirstName, Surname FROM t_secuser WHERE UserLogin IN (${names.map(() => "?").join(",")})`, names);
    const row = rows[0];
    const full = [row?.FirstName, row?.Surname].filter(v => v && v.trim()).join(" ").trim();
    return full || null;
  }

  /** Return column names for a given table (for diagnostics). */
  async getTableColumns(tableName: string): Promise<string[]> {
    const { rows } = await this.runQuery<{ COLUMN_NAME: string }>(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
      [tableName]
    );
    return rows.map(r => r.COLUMN_NAME);
  }

  // ── t_diagramobjects queries ───────────────────────────────────────────────

  async getDiagramObjects(diagramGuid: string): Promise<DiagramObject[]> {
    const rawGuid = ensureBraces(diagramGuid.replace(/^dg_/, ""));
    const { rows } = await this.runQuery<{
      Diagram_ID: string; Object_ID: string; Instance_ID: string;
      el_guid: string; el_name: string; el_type: string; el_stereotype: string | null;
      dg_guid: string; dg_name: string; dg_type: string | null;
      RectLeft: string; RectTop: string; RectRight: string; RectBottom: string;
      Sequence: string | null; ObjectStyle: string | null;
      parent_guid: string | null; parent_type: string | null; cl_guid: string | null; cl_name: string | null;
    }>(`
      SELECT
        dobj.Diagram_ID, dobj.Object_ID, dobj.Instance_ID,
        obj.ea_guid AS el_guid, obj.Name AS el_name, obj.Object_Type AS el_type,
        obj.Stereotype AS el_stereotype,
        dg.ea_guid  AS dg_guid, dg.Name  AS dg_name, dg.Diagram_Type AS dg_type,
        dobj.RectLeft, dobj.RectTop, dobj.RectRight, dobj.RectBottom,
        dobj.Sequence, dobj.ObjectStyle,
        par.ea_guid AS parent_guid, par.Object_Type AS parent_type,
        cl.ea_guid  AS cl_guid, cl.Name AS cl_name
      FROM t_diagramobjects dobj
      JOIN t_object  obj ON dobj.Object_ID  = obj.Object_ID
      JOIN t_diagram dg  ON dobj.Diagram_ID = dg.Diagram_ID
      LEFT JOIN t_object par ON par.Object_ID = obj.ParentID AND obj.ParentID <> 0
      LEFT JOIN t_object cl  ON cl.Object_ID  = obj.Classifier AND obj.Classifier <> 0
      WHERE dg.ea_guid = ?
      ORDER BY dobj.RectTop ASC, dobj.RectLeft ASC
    `, [rawGuid]);

    return rows.map(r => mapRow({
      Diagram_ID: Number(r.Diagram_ID), Object_ID: Number(r.Object_ID),
      Instance_ID: Number(r.Instance_ID),
      el_guid: r.el_guid, el_name: r.el_name, el_type: r.el_type,
      el_stereotype: r.el_stereotype, dg_type: r.dg_type,
      dg_guid: r.dg_guid, dg_name: r.dg_name,
      RectLeft: Number(r.RectLeft), RectTop: Number(r.RectTop),
      RectRight: Number(r.RectRight), RectBottom: Number(r.RectBottom),
      Sequence: r.Sequence === null ? null : Number(r.Sequence),
      ObjectStyle: r.ObjectStyle ?? null,
      parent_guid: r.parent_guid, parent_type: r.parent_type, cl_guid: r.cl_guid, cl_name: r.cl_name
    }));
  }

  async getDiagramObject(diagramObjectId: string): Promise<DiagramObject | null> {
    const { diagramId, objectId } = parseDoId(diagramObjectId);
    const { rows } = await this.runQuery<{
      Diagram_ID: string; Object_ID: string; Instance_ID: string;
      el_guid: string; el_name: string; el_type: string; el_stereotype: string | null;
      dg_guid: string; dg_name: string; dg_type: string | null;
      RectLeft: string; RectTop: string; RectRight: string; RectBottom: string;
      Sequence: string | null; ObjectStyle: string | null;
    }>(`
      SELECT
        dobj.Diagram_ID, dobj.Object_ID, dobj.Instance_ID,
        obj.ea_guid AS el_guid, obj.Name AS el_name, obj.Object_Type AS el_type,
        obj.Stereotype AS el_stereotype,
        dg.ea_guid  AS dg_guid, dg.Name  AS dg_name, dg.Diagram_Type AS dg_type,
        dobj.RectLeft, dobj.RectTop, dobj.RectRight, dobj.RectBottom,
        dobj.Sequence, dobj.ObjectStyle
      FROM t_diagramobjects dobj
      JOIN t_object  obj ON dobj.Object_ID  = obj.Object_ID
      JOIN t_diagram dg  ON dobj.Diagram_ID = dg.Diagram_ID
      WHERE dobj.Diagram_ID = ? AND dobj.Object_ID = ?
    `, [diagramId, objectId]);

    const r = rows[0];
    if (!r) return null;
    return mapRow({
      Diagram_ID: Number(r.Diagram_ID), Object_ID: Number(r.Object_ID),
      Instance_ID: Number(r.Instance_ID),
      el_guid: r.el_guid, el_name: r.el_name, el_type: r.el_type,
      el_stereotype: r.el_stereotype, dg_type: r.dg_type,
      dg_guid: r.dg_guid, dg_name: r.dg_name,
      RectLeft: Number(r.RectLeft), RectTop: Number(r.RectTop),
      RectRight: Number(r.RectRight), RectBottom: Number(r.RectBottom),
      Sequence: r.Sequence === null ? null : Number(r.Sequence),
      ObjectStyle: r.ObjectStyle ?? null
    });
  }

  /** Convert logical (positive-Y, top-down) bounds to EA's inverted-Y Rect* columns. */
  private static toRect(bounds: DiagramObjectBounds) {
    return {
      left:   bounds.left,
      right:  bounds.left + bounds.width,
      top:   -bounds.top,
      bottom: -(bounds.top + bounds.height)
    };
  }

  async moveDiagramObject(
    diagramObjectId: string,
    bounds: DiagramObjectBounds
  ): Promise<number> {
    const { diagramId, objectId } = parseDoId(diagramObjectId);
    const rect = EaDbClient.toRect(bounds);

    const setSequence = bounds.sequence !== undefined;
    const { rowsAffected } = await this.runQuery(
      `UPDATE t_diagramobjects
       SET RectLeft=?, RectTop=?, RectRight=?, RectBottom=?${setSequence ? ", Sequence=?" : ""}
       WHERE Diagram_ID=? AND Object_ID=?`,
      setSequence
        ? [rect.left, rect.top, rect.right, rect.bottom, bounds.sequence, diagramId, objectId]
        : [rect.left, rect.top, rect.right, rect.bottom, diagramId, objectId]
    );

    return rowsAffected;
  }

  /**
   * Move many objects in ONE transaction.
   *
   * Previously a per-row loop, which contradicted the tool description and — more to the
   * point — left a diagram half-laid-out on failure. With containers that is worse than
   * useless: a parent moved without its children looks like a corrupted diagram, and the
   * user cannot tell whether to re-run or undo. All-or-nothing is the only sane contract.
   */
  async moveDiagramObjects(
    moves: Array<{ diagramObjectId: string; bounds: DiagramObjectBounds }>
  ): Promise<number> {
    if (moves.length === 0) return 0;

    const statements: string[] = ["SET XACT_ABORT ON;", "BEGIN TRANSACTION;"];
    const params: unknown[] = [];

    for (const move of moves) {
      const { diagramId, objectId } = parseDoId(move.diagramObjectId);
      const rect = EaDbClient.toRect(move.bounds);
      const setSequence = move.bounds.sequence !== undefined;

      statements.push(
        `UPDATE t_diagramobjects SET RectLeft=?, RectTop=?, RectRight=?, RectBottom=?` +
        `${setSequence ? ", Sequence=?" : ""} WHERE Diagram_ID=? AND Object_ID=?;`
      );
      params.push(rect.left, rect.top, rect.right, rect.bottom);
      if (setSequence) params.push(move.bounds.sequence);
      params.push(diagramId, objectId);
    }

    statements.push("COMMIT TRANSACTION;");
    // Report the intended count: a batched UPDATE gives no reliable per-row tally, and
    // XACT_ABORT + COMMIT means we either applied every row or threw.
    await this.runQuery(statements.join("\n"), params);
    return moves.length;
  }

  /**
   * Returns all connectors placed on the given diagram with their authoritative
   * source/target direction from t_connector (Start_Object_ID → End_Object_ID).
   *
   * Why this exists: PCS `linkedresources/{elementId}/` is symmetric — A's
   * response lists B and B's response lists A, with no direction marker. That
   * forces the caller to guess (element index, processing order, etc.), which
   * silently reverses edges and flips the resulting tree/DAG layout. Pulling
   * directly from `t_connector` avoids the guess.
   */
  async getDiagramConnectors(diagramGuid: string): Promise<DiagramConnector[]> {
    const rawGuid = ensureBraces(diagramGuid.replace(/^dg_/, ""));
    const { rows } = await this.runQuery<ConnectorEndRow & {
      con_id: string;
      con_guid: string;
      con_name: string | null;
      con_type: string | null;
      src_guid: string;
      tgt_guid: string;
    }>(`
      SELECT
        c.Connector_ID   AS con_id,
        c.ea_guid        AS con_guid,
        c.Name           AS con_name,
        c.Connector_Type AS con_type,
        src.ea_guid      AS src_guid,
        tgt.ea_guid      AS tgt_guid,${CONNECTOR_END_COLUMNS}
      FROM t_diagramlinks dl
      JOIN t_connector c ON dl.ConnectorID = c.Connector_ID
      JOIN t_object    src ON c.Start_Object_ID = src.Object_ID
      JOIN t_object    tgt ON c.End_Object_ID   = tgt.Object_ID
      JOIN t_diagram   dg  ON dl.DiagramID      = dg.Diagram_ID
      WHERE dg.ea_guid = ?
      -- Same reason as getModelConnectorsAmong: this order is the message order.
      ORDER BY c.SeqNo, c.Connector_ID
    `, [rawGuid]);

    return rows.map(r => ({
      connectorId: Number(r.con_id),
      connectorGuid: `con_${r.con_guid}`,
      connectorName: r.con_name ?? "",
      connectorType: r.con_type ?? "",
      sourceGuid: `el_${r.src_guid}`,
      targetGuid: `el_${r.tgt_guid}`,
      ...connectorEnds(r),
    }));
  }

  /**
   * Every connector touching the given elements, whether or not it is drawn anywhere.
   *
   * The distinction from getModelConnectorsAmong is the point: that one returns edges
   * BETWEEN the elements you passed, which is what layout grouping needs. This one returns
   * every edge that TOUCHES them, including the ones leading outside the set — which is
   * what reading an existing model needs, because the interesting relationships are
   * usually the ones pointing somewhere you have not looked yet.
   *
   * Direction is authoritative: t_connector.Start_Object_ID is the source and
   * End_Object_ID the target. The OSLC linkedresources/ endpoint is symmetric — A's answer
   * lists B and B's answer lists A, with no marker saying which way the arrow points — so
   * anything built on it has to guess, and a wrong guess silently reverses the edge.
   *
   * SeqNo comes along because on a sequence diagram it is the message order, and nothing
   * else exposes it. So do the ends — multiplicity, role, aggregation, navigability — because
   * a data model read back from EA is those, not just the lines.
   *
   * Queried in batches of ELEMENT_CONNECTOR_BATCH elements. A connector between two batches
   * comes back from both, incoming from one and outgoing from the other; it is kept once, and
   * outgoing wins, as a single query over the whole set would have said.
   */
  async getElementConnectors(
    elementGuids: string[]
  ): Promise<Array<DiagramConnector & {
    direction: "outgoing" | "incoming";
    seqNo: number | null;
    sourceName: string;
    targetName: string;
    stereotype: string;
  }>> {
    if (elementGuids.length === 0) return [];
    const raw = [...new Set(elementGuids.map(g => ensureBraces(g.replace(/^el_/, ""))))];
    type Row = ConnectorEndRow & {
      con_id: string; con_guid: string; con_name: string | null; con_type: string | null;
      con_stereo: string | null; seq_no: string | null;
      src_guid: string; src_name: string | null;
      tgt_guid: string; tgt_name: string | null;
      matched: string;
    };
    const byGuid = new Map<string, Awaited<ReturnType<EaDbClient["getElementConnectors"]>>[number]>();

    for (let i = 0; i < raw.length; i += ELEMENT_CONNECTOR_BATCH) {
      const batch = raw.slice(i, i + ELEMENT_CONNECTOR_BATCH);
      const placeholders = batch.map(() => "?").join(",");
      const { rows } = await this.runQuery<Row>(`
        SELECT
          c.Connector_ID AS con_id, c.ea_guid AS con_guid, c.Name AS con_name,
          c.Connector_Type AS con_type, c.Stereotype AS con_stereo, c.SeqNo AS seq_no,
          src.ea_guid AS src_guid, src.Name AS src_name,
          tgt.ea_guid AS tgt_guid, tgt.Name AS tgt_name,
          CASE WHEN src.ea_guid IN (${placeholders}) THEN 'outgoing' ELSE 'incoming' END AS matched,${CONNECTOR_END_COLUMNS}
        FROM t_connector c
        JOIN t_object src ON c.Start_Object_ID = src.Object_ID
        JOIN t_object tgt ON c.End_Object_ID   = tgt.Object_ID
        WHERE src.ea_guid IN (${placeholders}) OR tgt.ea_guid IN (${placeholders})
        ORDER BY c.SeqNo, c.Connector_ID
      `, [...batch, ...batch, ...batch]);

      for (const r of rows) {
        const connectorGuid = `con_${r.con_guid}`;
        const direction = r.matched === "outgoing" ? "outgoing" : "incoming";
        const seen = byGuid.get(connectorGuid);
        if (seen) {
          if (direction === "outgoing") seen.direction = "outgoing";
          continue;
        }
        byGuid.set(connectorGuid, {
          connectorId: Number(r.con_id),
          connectorGuid,
          connectorName: r.con_name ?? "",
          connectorType: r.con_type ?? "",
          stereotype: r.con_stereo ?? "",
          seqNo: r.seq_no === null ? null : Number(r.seq_no),
          direction,
          sourceGuid: `el_${r.src_guid}`,
          sourceName: r.src_name ?? "",
          targetGuid: `el_${r.tgt_guid}`,
          targetName: r.tgt_name ?? "",
          ...connectorEnds(r),
        });
      }
    }
    // The order one query gave: SeqNo (NULL first, as SQL Server sorts it), then Connector_ID.
    return [...byGuid.values()].sort((a, b) =>
      (a.seqNo ?? -Infinity) - (b.seqNo ?? -Infinity) || a.connectorId - b.connectorId);
  }

  /**
   * Connectors between the given elements that exist in the MODEL, whether or not they are
   * drawn on any diagram.
   *
   * getDiagramConnectors() joins t_diagramlinks and therefore only sees connectors that
   * were placed on the diagram. A diagram assembled over OSLC has none — EA adds the
   * diagram link when a user drops connected elements onto a canvas, and the OSLC
   * cf/diagramobject/ endpoint does not do that. The relationships still exist in
   * t_connector, and they are what tells us which elements belong together, so grouping
   * must read them from there.
   */
  async getModelConnectorsAmong(elementGuids: string[]): Promise<DiagramConnector[]> {
    if (elementGuids.length === 0) return [];
    const raw = elementGuids.map(g => ensureBraces(g.replace(/^el_/, "")));
    const placeholders = raw.map(() => "?").join(",");

    const { rows } = await this.runQuery<ConnectorEndRow & {
      con_id: string; con_guid: string; con_name: string | null; con_type: string | null;
      con_stereo: string | null; con_subtype: string | null; src_guid: string; tgt_guid: string;
    }>(`
      SELECT
        c.Connector_ID AS con_id,
        c.ea_guid AS con_guid, c.Name AS con_name, c.Connector_Type AS con_type,
        c.Stereotype AS con_stereo, c.SubType AS con_subtype,
        src.ea_guid AS src_guid, tgt.ea_guid AS tgt_guid,${CONNECTOR_END_COLUMNS}
      FROM t_connector c
      JOIN t_object src ON c.Start_Object_ID = src.Object_ID
      JOIN t_object tgt ON c.End_Object_ID   = tgt.Object_ID
      WHERE src.ea_guid IN (${placeholders}) AND tgt.ea_guid IN (${placeholders})
      -- The order is the message order on a sequence diagram, so it must be stated: without
      -- ORDER BY SQL Server returned these in whatever order the join produced, and an OSD
      -- whose first message runs UI → Controller came out with the UI lifeline rightmost.
      -- SeqNo is what EA fills in for messages drawn in the desktop client; a connector
      -- created over OSLC has SeqNo 0, and there Connector_ID — creation order — is the
      -- scenario order the agent created the messages in.
      ORDER BY c.SeqNo, c.Connector_ID
    `, [...raw, ...raw]);

    return rows.map(r => ({
      connectorId: Number(r.con_id),
      connectorGuid: `con_${r.con_guid}`,
      connectorName: r.con_name ?? "",
      connectorType: r.con_type ?? "",
      ...(r.con_stereo ? { stereotype: r.con_stereo } : {}),
      ...(r.con_subtype ? { subType: r.con_subtype } : {}),
      sourceGuid: `el_${r.src_guid}`,
      targetGuid: `el_${r.tgt_guid}`,
      ...connectorEnds(r),
    }));
  }

  /**
   * Connector instances drawn on a diagram, with their routing.
   *
   * `t_diagramlinks` is where a connector's appearance ON A DIAGRAM lives — waypoints in
   * `Geometry`/`Path`, endpoints and colour in `Style`. A row is absent until something
   * creates it; EA then falls back to drawing a straight line, which is why connectors on
   * a generated diagram cut across boxes.
   */
  async getDiagramLinks(diagramGuid: string): Promise<DiagramLink[]> {
    const rawGuid = ensureBraces(diagramGuid.replace(/^dg_/, ""));
    const { rows } = await this.runQuery<{
      DiagramID: string; ConnectorID: string; con_guid: string; con_type: string | null;
      con_name: string | null; con_stereo: string | null; con_subtype: string | null; SeqNo: string | null;
      Geometry: string | null; Style: string | null; Path: string | null; Hidden: string | null;
      src_guid: string; tgt_guid: string;
    }>(`
      SELECT dl.DiagramID, dl.ConnectorID, c.ea_guid AS con_guid, c.Connector_Type AS con_type,
             c.Name AS con_name, c.Stereotype AS con_stereo, c.SubType AS con_subtype, c.SeqNo,
             dl.Geometry, dl.Style, dl.Path, dl.Hidden,
             src.ea_guid AS src_guid, tgt.ea_guid AS tgt_guid
      FROM t_diagramlinks dl
      JOIN t_connector c   ON dl.ConnectorID = c.Connector_ID
      JOIN t_object   src  ON c.Start_Object_ID = src.Object_ID
      JOIN t_object   tgt  ON c.End_Object_ID   = tgt.Object_ID
      JOIN t_diagram  dg   ON dl.DiagramID      = dg.Diagram_ID
      WHERE dg.ea_guid = ?
    `, [rawGuid]);

    return rows.map(r => ({
      diagramId: Number(r.DiagramID),
      connectorId: Number(r.ConnectorID),
      connectorGuid: `con_${r.con_guid}`,
      connectorType: r.con_type ?? "",
      connectorName: r.con_name ?? "",
      ...(r.con_stereo ? { stereotype: r.con_stereo } : {}),
      ...(r.con_subtype ? { subType: r.con_subtype } : {}),
      // t_connector.SeqNo — the candidate mechanism for sequence-message ordering.
      // Read so it can be CHECKED against a hand-drawn diagram rather than assumed.
      seqNo: r.SeqNo === null ? null : Number(r.SeqNo),
      sourceGuid: `el_${r.src_guid}`,
      targetGuid: `el_${r.tgt_guid}`,
      geometry: r.Geometry ?? "",
      style: r.Style ?? "",
      path: r.Path ?? "",
      hidden: Number(r.Hidden ?? 0),
    }));
  }

  /**
   * Draw connectors on a diagram that currently has none.
   *
   * Without a t_diagramlinks row EA still renders the relationship, but with default
   * routing — a straight line from centre to centre that cuts across whatever lies
   * between. Creating the row lets us say which edge of each shape the line leaves from.
   *
   * Existing rows are UPDATED, not skipped. Auto-layout already rewrites every element's
   * position wholesale, so a bend point recorded against the old positions no longer routes
   * around anything — it just leaves the line kinked in empty space. Re-routing is the
   * consistent choice: whoever runs auto-layout is asking for the whole drawing to be
   * redone, connectors included.
   */
  /**
   * Place elements on a diagram by inserting t_diagramobjects rows.
   *
   * Exists because OSLC cannot do it. `cf/diagramobject/` refuses any element that
   * already has a diagram object ANYWHERE — "Enterprise Architect currently supports only
   * one instance of a Resource on a Diagram" — even when the target diagram is empty
   * (verified live on PCS 6.1.168). That makes the methodology's catalogue principle
   * impossible over OSLC: an element modelled once and shown in both an application view
   * and a sequence view cannot reach the second one. Desktop EA has no such limit.
   *
   * Every row gets a DUID. t_diagramlinks binds each connector end to a shape by DUID and
   * nothing else, so a diagram object without one silently orphans every line that should
   * attach to it.
   *
   * Idempotent per diagram: an element already on THIS diagram is skipped rather than
   * duplicated — that conflict is the real one PCS means to prevent, and we keep it. It comes
   * back created: false, so a caller never reports a placement (or the bounds it asked for)
   * that did not happen.
   */
  async createDiagramObjects(
    diagramGuid: string,
    placements: Array<{ elementGuid: string; bounds: DiagramObjectBounds }>
  ): Promise<Array<{ elementGuid: string; created: boolean; reason?: string }>> {
    if (placements.length === 0) return [];

    const diagramId = await this.getDiagramId(diagramGuid);
    if (diagramId === null) {
      return placements.map(p => ({ elementGuid: p.elementGuid, created: false, reason: "Diagram not found" }));
    }

    // Resolve element GUID → Object_ID in one round trip rather than one per element.
    const guids = placements.map(p => ensureBraces(p.elementGuid.replace(/^el_/, "")));
    const placeholders = guids.map(() => "?").join(",");
    const { rows } = await this.runQuery<{ ea_guid: string; Object_ID: string }>(
      `SELECT ea_guid, Object_ID FROM t_object WHERE ea_guid IN (${placeholders})`,
      guids
    );
    const objectIdByGuid = new Map(rows.map(r => [r.ea_guid.toUpperCase(), Number(r.Object_ID)]));

    // What is on this diagram already: those elements are skipped, and new DUIDs must not
    // collide with theirs.
    const { rows: taken } = await this.runQuery<{ Object_ID: string; ObjectStyle: string | null }>(
      "SELECT Object_ID, ObjectStyle FROM t_diagramobjects WHERE Diagram_ID = ?", [diagramId]
    );
    const onDiagram = new Set(taken.map(t => Number(t.Object_ID)));
    const usedDuids = new Set<string>();
    for (const t of taken) {
      const m = /DUID=([0-9A-F]+)/i.exec(t.ObjectStyle ?? "");
      if (m?.[1]) usedDuids.add(m[1].toUpperCase());
    }
    const nextDuid = (): string => {
      for (;;) {
        const candidate = Array.from({ length: 8 }, () =>
          "0123456789ABCDEF"[Math.floor(Math.random() * 16)]).join("");
        if (!usedDuids.has(candidate)) { usedDuids.add(candidate); return candidate; }
      }
    };

    const results: Array<{ elementGuid: string; created: boolean; reason?: string }> = [];
    const statements: string[] = ["SET XACT_ABORT ON;", "BEGIN TRANSACTION;"];
    const params: unknown[] = [];

    for (const p of placements) {
      const guid = ensureBraces(p.elementGuid.replace(/^el_/, "")).toUpperCase();
      const objectId = objectIdByGuid.get(guid);
      if (objectId === undefined) {
        results.push({ elementGuid: p.elementGuid, created: false, reason: "Element not found in t_object" });
        continue;
      }
      if (onDiagram.has(objectId)) {
        results.push({ elementGuid: p.elementGuid, created: false, reason: "Already on this diagram" });
        continue;
      }
      onDiagram.add(objectId);
      const rect = EaDbClient.toRect(p.bounds);
      statements.push(
        `INSERT INTO t_diagramobjects
           (Diagram_ID, Object_ID, RectLeft, RectTop, RectRight, RectBottom, Sequence, ObjectStyle)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM t_diagramobjects WHERE Diagram_ID = ? AND Object_ID = ?
         );`
      );
      params.push(
        diagramId, objectId, rect.left, rect.top, rect.right, rect.bottom,
        p.bounds.sequence ?? 0, `DUID=${nextDuid()};`,
        diagramId, objectId
      );
      results.push({ elementGuid: p.elementGuid, created: true });
    }

    if (params.length > 0) {
      statements.push("COMMIT TRANSACTION;");
      await this.runQuery(statements.join("\n"), params);
    }
    return results;
  }

  async createDiagramLinks(
    diagramId: number,
    links: Array<{ connectorId: number; style: string; geometry: string; path?: string }>
  ): Promise<number> {
    if (links.length === 0) return 0;

    const statements: string[] = ["SET XACT_ABORT ON;", "BEGIN TRANSACTION;"];
    const params: unknown[] = [];
    for (const link of links) {
      statements.push(
        `UPDATE t_diagramlinks SET Geometry = ?, Style = ?, Path = ?
         WHERE DiagramID = ? AND ConnectorID = ?;
         INSERT INTO t_diagramlinks (DiagramID, ConnectorID, Geometry, Style, Path, Hidden)
         SELECT ?, ?, ?, ?, ?, 0
         WHERE NOT EXISTS (SELECT 1 FROM t_diagramlinks WHERE DiagramID = ? AND ConnectorID = ?);`
      );
      params.push(link.geometry, link.style, link.path ?? "", diagramId, link.connectorId,
                  diagramId, link.connectorId, link.geometry, link.style, link.path ?? "",
                  diagramId, link.connectorId);
    }
    statements.push("COMMIT TRANSACTION;");

    await this.runQuery(statements.join("\n"), params);
    return links.length;
  }

  /** The diagram's own row, or null when no diagram has this GUID. */
  async getDiagramInfo(diagramGuid: string): Promise<DiagramInfo | null> {
    const rawGuid = ensureBraces(diagramGuid.replace(/^dg_/, ""));
    const { rows } = await this.runQuery<{
      Diagram_ID: string; ea_guid: string; Name: string | null; Diagram_Type: string | null; StyleEx: string | null;
    }>(
      "SELECT Diagram_ID, ea_guid, Name, Diagram_Type, StyleEx FROM t_diagram WHERE ea_guid = ?", [rawGuid]
    );
    const row = rows[0];
    if (!row) return null;
    const profileType = /(?:^|;)MDGDgm=([^;]+)/.exec(row.StyleEx ?? "")?.[1];
    return {
      diagramId: Number(row.Diagram_ID),
      diagramGuid: `dg_${row.ea_guid}`,
      name: row.Name ?? "",
      diagramType: row.Diagram_Type ?? "",
      ...(profileType ? { profileType } : {}),
    };
  }

  async getDiagramId(diagramGuid: string): Promise<number | null> {
    const rawGuid = ensureBraces(diagramGuid.replace(/^dg_/, ""));
    const { rows } = await this.runQuery<{ Diagram_ID: string }>(
      "SELECT Diagram_ID FROM t_diagram WHERE ea_guid = ?", [rawGuid]
    );
    return rows[0] ? Number(rows[0].Diagram_ID) : null;
  }

  async getDiagramStats(diagramGuid: string): Promise<{
    diagramId: number | null; diagramName: string | null;
    objectCount: number; linkCount: number;
  }> {
    const rawGuid = ensureBraces(diagramGuid.replace(/^dg_/, ""));
    const { rows: dgRows } = await this.runQuery<{ Diagram_ID: string; Name: string }>(
      "SELECT Diagram_ID, Name FROM t_diagram WHERE ea_guid = ?", [rawGuid]
    );
    const dg = dgRows[0];
    if (!dg) return { diagramId: null, diagramName: null, objectCount: 0, linkCount: 0 };

    const dgId = Number(dg.Diagram_ID);
    const [{ rows: objRows }, { rows: linkRows }] = await Promise.all([
      this.runQuery<{ cnt: string }>(
        "SELECT COUNT(*) AS cnt FROM t_diagramobjects WHERE Diagram_ID = ?", [dgId]
      ),
      this.runQuery<{ cnt: string }>(
        "SELECT COUNT(*) AS cnt FROM t_diagramlinks WHERE DiagramID = ?", [dgId]
      )
    ]);

    return {
      diagramId: dgId,
      diagramName: dg.Name,
      objectCount: Number(objRows[0]?.cnt ?? 0),
      linkCount: Number(linkRows[0]?.cnt ?? 0)
    };
  }

  async createModelRoot(
    name: string, guid?: string, notes?: string
  ): Promise<{ packageId: number; eaGuid: string; mrIdentifier: string }> {
    const eaGuid = guid ? ensureBraces(guid) : ensureBraces(randomUUID());

    const { rows: tposRows } = await this.runQuery<{ maxTPos: string }>(
      "SELECT ISNULL(MAX(TPos), 0) + 10 AS maxTPos FROM t_package WHERE Parent_ID = 0"
    );
    const tPos = Number(tposRows[0]?.maxTPos ?? 10);

    const { rows } = await this.runQuery<{ Package_ID: string }>(`
      INSERT INTO t_package
        (Name, Parent_ID, ea_guid, PackageFlags, Notes, CreatedDate, ModifiedDate, TPos,
         IsControlled, Protected, UseDTD, LogXML, BatchSave, BatchLoad)
      VALUES
        (?, 0, ?, 'isModel=1;', ?, GETDATE(), GETDATE(), ?, 0, 0, 0, 0, 0, 0);
      SELECT SCOPE_IDENTITY() AS Package_ID;
    `, [name, eaGuid, notes ?? null, tPos]);

    const packageId = Number(rows[0]?.Package_ID);
    if (!packageId) throw new Error("INSERT into t_package did not return Package_ID.");

    const mrIdentifier = `mr_{${stripBraces(eaGuid).toUpperCase()}}`;
    return { packageId, eaGuid, mrIdentifier };
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Build an EaDbClient from a DbConfig.
 * Returns null if required fields (server, database) are missing.
 * user/password are optional — omit for Windows Integrated Authentication.
 */
/**
 * The SQL client every db tool uses. Whose login it carries:
 * - a request with a user session: that user's own (DOMAIN\user and password from ea_login),
 *   whatever the call passes, so neither a caller nor the model can swap identities;
 * - a request that must carry a session but has none: none at all — it throws rather than fall
 *   back to the configured account or Windows integrated authentication;
 * - otherwise (STDIO, or EA_REQUIRE_SESSION off): the configured account, or the password the
 *   call passes, as before.
 */
export function createEaDbClient(cfg: Partial<DbConfig>, overrideDatabase?: string, overridePassword?: string): EaDbClient | null {
  const database = overrideDatabase || cfg.database;
  if (!cfg.server || !database) {
    return null;
  }
  const ctx = currentRequestContext();
  if (ctx?.requireSession && !(ctx.dbUser && ctx.dbPassword)) {
    throw new Error(ctx.sessionError ?? NO_SESSION_MESSAGE);
  }
  const user = ctx?.dbUser ?? cfg.user;
  const password = ctx?.dbUser ? ctx.dbPassword : (overridePassword || cfg.password);

  return new EaDbClient({
    server: cfg.server,
    port: cfg.port ?? 1433,
    database: database,
    ...(user         ? { user }                   : {}),
    ...(password     ? { password: password }     : {}),
    ...(cfg.domain   ? { domain: cfg.domain }     : {}),
    trustServerCertificate: cfg.trustServerCertificate ?? true,
    connectTimeoutMs: cfg.connectTimeoutMs ?? 15_000,
    requestTimeoutMs: cfg.requestTimeoutMs ?? 30_000
  });
}
