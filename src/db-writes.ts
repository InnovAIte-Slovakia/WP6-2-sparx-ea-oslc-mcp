/**
 * SQL building blocks for the db toolset's WRITE tools.
 *
 * Every write the server makes to the EA repository goes through here, and the rules are
 * enforced here rather than trusted to each tool:
 *
 *   - Only the tables in WRITABLE_TABLES may be written. A statement that INSERTs,
 *     UPDATEs or DELETEs anything else is refused before it reaches the database.
 *   - Only parameterised statements. Values never get spliced into SQL text; the only
 *     text that varies is the fixed statement templates below.
 *   - One tool call = one transaction (SET XACT_ABORT ON + BEGIN/COMMIT): a diagram is
 *     either fully updated or left as it was. The only exception is a batch too large
 *     for one request (SQL Server caps a request at 2100 parameters) — that is split into
 *     chunks at ITEM boundaries, each chunk its own transaction, and the result says so.
 *   - One Python bridge run per chunk. Per-item outcomes come back from a table variable
 *     filled with @@ROWCOUNT, so a tool can report "3 of 4 applied" without a round trip
 *     per item.
 *
 * Everything in this module is pure (no I/O) so the SQL can be tested without a database.
 */

/** The only tables a db write tool may touch. */
export const WRITABLE_TABLES: ReadonlySet<string> = new Set([
  "t_object",
  "t_xref",
  "t_connector",
  "t_diagram",
  "t_diagramobjects",
  "t_diagramlinks",
  "t_objectscenarios",
]);

/** SQL Server's hard limit is 2100 parameters per request; stay clear of it. */
export const MAX_PARAMS_PER_REQUEST = 2000;

/**
 * An EA GUID as stored in `ea_guid` columns: braced, upper-case, no el_/dg_/… prefix.
 * Accepts `el_{…}`, `dg_{…}`, `con_{…}`, `pk_{…}`, `mr_{…}`, a braced or a bare GUID.
 */
export function toEaGuid(identifier: string): string {
  const bare = identifier
    .trim()
    .replace(/^(el|dg|con|pk|mr)_/i, "")
    .replace(/^\{|\}$/g, "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bare)) {
    throw new Error(`'${identifier}' is not an EA identifier (expected el_/dg_/con_/pk_{GUID}).`);
  }
  return `{${bare.toUpperCase()}}`;
}

/** Scalar subqueries that resolve a GUID parameter to the integer key, inside the batch. */
export const OBJECT_ID = "(SELECT Object_ID FROM t_object WHERE ea_guid = ?)";
export const DIAGRAM_ID = "(SELECT Diagram_ID FROM t_diagram WHERE ea_guid = ?)";
export const CONNECTOR_ID = "(SELECT Connector_ID FROM t_connector WHERE ea_guid = ?)";

/**
 * One logical unit of work — typically one input item. Its statements run in order and
 * its outcome is reported under `key`: the @@ROWCOUNT of the statement marked `counted`
 * (or of the last statement when none is marked).
 */
export interface WriteItem {
  key: string;
  statements: Array<{ sql: string; params: unknown[]; counted?: boolean }>;
}

export interface BuiltBatch {
  query: string;
  params: unknown[];
  /** Keys of the items in this chunk, in order. */
  keys: string[];
}

/** Table names a statement writes to (INSERT INTO / UPDATE / DELETE FROM / MERGE INTO). */
export function writtenTables(sql: string): string[] {
  const found: string[] = [];
  const re = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO)\s+(\[?[@#]?\w+\]?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    found.push(m[1]!.replace(/^\[|\]$/g, ""));
  }
  return found;
}

/** Throws when a statement writes to a table outside the whitelist (table variables are fine). */
export function assertWritable(sql: string): void {
  if (/;\s*\S/.test(sql.trim().replace(/;\s*$/, ""))) {
    throw new Error("A write statement must be a single statement (no ';' inside a template).");
  }
  for (const table of writtenTables(sql)) {
    if (table.startsWith("@")) continue;
    if (!WRITABLE_TABLES.has(table.toLowerCase())) {
      throw new Error(`Refusing to write table '${table}': not in the db toolset whitelist.`);
    }
  }
}

function countPlaceholders(sql: string): number {
  // Templates never carry string literals containing '?', so a plain count is exact.
  return (sql.match(/\?/g) ?? []).length;
}

/**
 * Turn write items into one or more transactional requests. Each request:
 *
 *   SET NOCOUNT ON; SET XACT_ABORT ON;
 *   DECLARE @r TABLE (k NVARCHAR(200), n INT);
 *   BEGIN TRANSACTION;
 *     <item statements>; INSERT INTO @r VALUES (?, @@ROWCOUNT);
 *     …
 *   COMMIT TRANSACTION;
 *   SELECT k, n FROM @r;
 */
export function buildBatches(
  items: WriteItem[],
  options: { maxParams?: number } = {}
): BuiltBatch[] {
  const maxParams = options.maxParams ?? MAX_PARAMS_PER_REQUEST;
  const batches: BuiltBatch[] = [];
  let body: string[] = [];
  let params: unknown[] = [];
  let keys: string[] = [];

  const flush = () => {
    if (keys.length === 0) return;
    batches.push({
      query: [
        "SET NOCOUNT ON;",
        "SET XACT_ABORT ON;",
        "DECLARE @r TABLE (k NVARCHAR(200), n INT);",
        "BEGIN TRANSACTION;",
        ...body,
        "COMMIT TRANSACTION;",
        "SELECT k, n FROM @r;",
      ].join("\n"),
      params,
      keys,
    });
    body = [];
    params = [];
    keys = [];
  };

  for (const item of items) {
    if (item.statements.length === 0) continue;
    const itemBody: string[] = [];
    const itemParams: unknown[] = [];
    const countedIndex = item.statements.findIndex(s => s.counted);
    const reportAfter = countedIndex >= 0 ? countedIndex : item.statements.length - 1;

    item.statements.forEach((stmt, i) => {
      assertWritable(stmt.sql);
      const expected = countPlaceholders(stmt.sql);
      if (expected !== stmt.params.length) {
        throw new Error(
          `Statement for '${item.key}' has ${expected} placeholder(s) but ${stmt.params.length} parameter(s).`
        );
      }
      itemBody.push(stmt.sql.trim().replace(/;?$/, ";"));
      itemParams.push(...stmt.params);
      if (i === reportAfter) {
        // Capture @@ROWCOUNT immediately — any later statement would overwrite it.
        itemBody.push("INSERT INTO @r (k, n) VALUES (?, @@ROWCOUNT);");
        itemParams.push(item.key);
      }
    });

    if (itemParams.length > maxParams) {
      throw new Error(`Item '${item.key}' alone needs ${itemParams.length} parameters (limit ${maxParams}).`);
    }
    if (params.length + itemParams.length > maxParams) flush();
    body.push(...itemBody);
    params.push(...itemParams);
    keys.push(item.key);
  }
  flush();
  return batches;
}

/** Merge the `SELECT k, n FROM @r` rows of every chunk into key → rows affected. */
export function collectCounts(rows: Array<{ k: string; n: string | number }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) out.set(String(r.k), (out.get(String(r.k)) ?? 0) + Number(r.n));
  return out;
}

// ─── ObjectStyle ─────────────────────────────────────────────────────────────

/**
 * Merge key=value pairs into an EA ObjectStyle string. Existing keys keep their position,
 * new ones are appended, DUID is never dropped (connector ends bind to shapes by DUID).
 */
export function mergeObjectStyle(current: string | null | undefined, updates: Record<string, string | number>): string {
  const pairs: Array<[string, string]> = [];
  for (const chunk of (current ?? "").split(";")) {
    const eq = chunk.indexOf("=");
    if (eq > 0) pairs.push([chunk.slice(0, eq), chunk.slice(eq + 1)]);
  }
  for (const [k, v] of Object.entries(updates)) {
    const at = pairs.findIndex(([pk]) => pk === k);
    if (at >= 0) pairs[at] = [k, String(v)];
    else pairs.push([k, String(v)]);
  }
  return pairs.map(([k, v]) => `${k}=${v};`).join("");
}

/** #RRGGBB → EA COLORREF (red + green·256 + blue·65536). Integers pass through unchanged. */
export function toColorRef(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return value;
  const m = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  if (!m) throw new Error(`Colour '${value}' is neither #RRGGBB nor an EA colour integer.`);
  const n = parseInt(m[1]!, 16);
  return ((n >> 16) & 0xff) + ((n >> 8) & 0xff) * 256 + (n & 0xff) * 65536;
}

/** A fresh 8-hex DUID that does not collide with `taken`. */
export function newDuid(taken: Set<string>): string {
  for (;;) {
    const candidate = Array.from({ length: 8 }, () =>
      "0123456789ABCDEF"[Math.floor(Math.random() * 16)]).join("");
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

// ─── Diagram geometry (C4, A2) ───────────────────────────────────────────────

export interface Bounds { left: number; top: number; width: number; height: number }

export interface GeometryInput {
  elementGuid: string;
  /** Logical coordinates: positive Y, top-down. Required to PLACE a missing element. */
  bounds?: Bounds | undefined;
  /** z-order — EA draws a HIGHER Sequence FURTHER BACK. */
  sequence?: number | undefined;
  /** ObjectStyle keys to merge (BCol, LCol, FCol, NSL, BFol, …). DUID is never touched. */
  style?: Record<string, string | number> | undefined;
}

/** What the database holds for a diagram before the write: its id and each object's style. */
export interface DiagramState {
  diagramId: number | null;
  /** braced upper-case element GUID → current ObjectStyle */
  objects: Map<string, string | null>;
}

/** EA stores Y inverted: RectTop = -top, RectBottom = -(top + height). */
export function toEaRect(b: Bounds): [number, number, number, number] {
  return [Math.round(b.left), -Math.round(b.top), Math.round(b.left + b.width), -Math.round(b.top + b.height)];
}

/**
 * Build the write items that bring each element on `diagramGuid` to the requested
 * geometry/z-order/style. Elements already on the diagram are UPDATEd; missing ones are
 * INSERTed with a fresh DUID when `placeMissing` (and bounds) are given, otherwise
 * reported as skipped. An element that does not exist in t_object inserts 0 rows (the
 * INSERT…SELECT finds nothing) instead of aborting the whole transaction.
 */
export function geometryItems(
  diagramGuid: string,
  inputs: GeometryInput[],
  state: DiagramState,
  options: { placeMissing: boolean }
): { items: WriteItem[]; skipped: Array<{ elementGuid: string; reason: string }>; action: Map<string, "move" | "place"> } {
  const dg = toEaGuid(diagramGuid);
  const items: WriteItem[] = [];
  const skipped: Array<{ elementGuid: string; reason: string }> = [];
  const action = new Map<string, "move" | "place">();
  const taken = new Set<string>();
  for (const style of state.objects.values()) {
    const m = /DUID=([0-9A-F]+)/i.exec(style ?? "");
    if (m?.[1]) taken.add(m[1].toUpperCase());
  }
  const seen = new Set<string>();

  for (const input of inputs) {
    const el = toEaGuid(input.elementGuid);
    if (seen.has(el)) {
      skipped.push({ elementGuid: input.elementGuid, reason: "Listed more than once" });
      continue;
    }
    seen.add(el);

    if (state.objects.has(el)) {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (input.bounds) {
        sets.push("RectLeft=?", "RectTop=?", "RectRight=?", "RectBottom=?");
        params.push(...toEaRect(input.bounds));
      }
      if (input.sequence !== undefined) {
        sets.push("Sequence=?");
        params.push(input.sequence);
      }
      if (input.style && Object.keys(input.style).length > 0) {
        sets.push("ObjectStyle=?");
        params.push(mergeObjectStyle(state.objects.get(el), withoutDuid(input.style)));
      }
      if (sets.length === 0) {
        skipped.push({ elementGuid: input.elementGuid, reason: "Nothing to change (no bounds, sequence or style)" });
        continue;
      }
      items.push({
        key: input.elementGuid,
        statements: [{
          sql: `UPDATE t_diagramobjects SET ${sets.join(", ")} WHERE Diagram_ID = ${DIAGRAM_ID} AND Object_ID = ${OBJECT_ID}`,
          params: [...params, dg, el],
        }],
      });
      action.set(input.elementGuid, "move");
      continue;
    }

    if (!options.placeMissing) {
      skipped.push({ elementGuid: input.elementGuid, reason: "Not on the diagram (pass placeMissing=true to place it)" });
      continue;
    }
    if (!input.bounds) {
      skipped.push({ elementGuid: input.elementGuid, reason: "Not on the diagram and no bounds given to place it" });
      continue;
    }
    const style = mergeObjectStyle(`DUID=${newDuid(taken)};`, withoutDuid(input.style ?? {}));
    items.push({
      key: input.elementGuid,
      statements: [{
        sql:
          "INSERT INTO t_diagramobjects (Diagram_ID, Object_ID, RectLeft, RectTop, RectRight, RectBottom, Sequence, ObjectStyle) " +
          "SELECT d.Diagram_ID, o.Object_ID, ?, ?, ?, ?, ?, ? FROM t_diagram d, t_object o " +
          "WHERE d.ea_guid = ? AND o.ea_guid = ? AND NOT EXISTS " +
          "(SELECT 1 FROM t_diagramobjects x WHERE x.Diagram_ID = d.Diagram_ID AND x.Object_ID = o.Object_ID)",
        params: [...toEaRect(input.bounds), input.sequence ?? 1, style, dg, el],
      }],
    });
    action.set(input.elementGuid, "place");
  }
  return { items, skipped, action };
}

function withoutDuid(style: Record<string, string | number>): Record<string, string | number> {
  const { DUID: _ignored, ...rest } = style;
  return rest;
}

// ─── Diagram links (C5) ──────────────────────────────────────────────────────

export interface LinkObject {
  elementGuid: string;
  /** Logical bounds (positive Y, top-down). */
  left: number; top: number; width: number; height: number;
  duid: string | null;
  objectStyle: string | null;
}

export interface LinkConnector {
  connectorId: number;
  connectorGuid: string;
  connectorType: string;
  sourceGuid: string;
  targetGuid: string;
}

/**
 * Write items that draw every model connector whose BOTH ends sit on the diagram.
 *
 *   - Objects without a DUID get one first (t_diagramlinks binds each end to a shape by
 *     DUID and nothing else — a shape without one can never carry a line).
 *   - Connectors already drawn are left alone unless `redraw` (a person may have routed
 *     them by hand); with `redraw` their Geometry/Style are recomputed and Path cleared.
 *   - Self-loops and `excludeTypes` are skipped.
 *
 * `route` picks the attachment: (from, to) → { geometry, style } — injected so this module
 * stays free of the layout code.
 */
export function diagramLinkItems(
  diagramId: number,
  objects: LinkObject[],
  connectors: LinkConnector[],
  alreadyDrawn: Set<number>,
  route: (from: LinkObject, to: LinkObject, srcDuid: string, tgtDuid: string) => { geometry: string; style: string },
  options: { redraw: boolean; excludeTypes: string[] }
): { items: WriteItem[]; duidsAdded: number; skipped: Array<{ connectorGuid: string; reason: string }> } {
  const items: WriteItem[] = [];
  const skipped: Array<{ connectorGuid: string; reason: string }> = [];
  const byGuid = new Map<string, LinkObject & { duid: string }>();
  const taken = new Set(objects.map(o => o.duid?.toUpperCase()).filter((d): d is string => !!d));
  let duidsAdded = 0;

  for (const o of objects) {
    const key = toEaGuid(o.elementGuid);
    if (o.duid) {
      byGuid.set(key, { ...o, duid: o.duid.toUpperCase() });
      continue;
    }
    const duid = newDuid(taken);
    byGuid.set(key, { ...o, duid });
    duidsAdded += 1;
    items.push({
      key: `duid:${o.elementGuid}`,
      statements: [{
        sql: `UPDATE t_diagramobjects SET ObjectStyle = ? WHERE Diagram_ID = ? AND Object_ID = ${OBJECT_ID}`,
        params: [mergeObjectStyle(`DUID=${duid};`, styleWithoutDuid(o.objectStyle)), diagramId, key],
      }],
    });
  }

  const excluded = new Set(options.excludeTypes.map(t => t.toLowerCase()));
  for (const c of connectors) {
    const from = byGuid.get(toEaGuid(c.sourceGuid));
    const to = byGuid.get(toEaGuid(c.targetGuid));
    if (!from || !to) { skipped.push({ connectorGuid: c.connectorGuid, reason: "An end is not on the diagram" }); continue; }
    if (from === to) { skipped.push({ connectorGuid: c.connectorGuid, reason: "Self-loop" }); continue; }
    if (excluded.has(c.connectorType.toLowerCase())) { skipped.push({ connectorGuid: c.connectorGuid, reason: `Type ${c.connectorType} excluded` }); continue; }
    const drawn = alreadyDrawn.has(c.connectorId);
    if (drawn && !options.redraw) continue;

    const { geometry, style } = route(from, to, from.duid, to.duid);
    items.push({
      key: `link:${c.connectorGuid}`,
      statements: [drawn
        ? {
            sql: "UPDATE t_diagramlinks SET Geometry = ?, Style = ?, Path = '' WHERE DiagramID = ? AND ConnectorID = ?",
            params: [geometry, style, diagramId, c.connectorId],
          }
        : {
            sql: "INSERT INTO t_diagramlinks (DiagramID, ConnectorID, Geometry, Style, Path, Hidden) " +
                 "SELECT ?, ?, ?, ?, '', 0 WHERE NOT EXISTS " +
                 "(SELECT 1 FROM t_diagramlinks WHERE DiagramID = ? AND ConnectorID = ?)",
            params: [diagramId, c.connectorId, geometry, style, diagramId, c.connectorId],
          }],
    });
  }
  return { items, duidsAdded, skipped };
}

/** The existing ObjectStyle minus any DUID entry (a new DUID is being put in front). */
function styleWithoutDuid(style: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const chunk of (style ?? "").split(";")) {
    const eq = chunk.indexOf("=");
    if (eq > 0 && chunk.slice(0, eq) !== "DUID") out[chunk.slice(0, eq)] = chunk.slice(eq + 1);
  }
  return out;
}

// ─── Stereotypes (C1, C2) ────────────────────────────────────────────────────

/**
 * Split "Profile::Name" into its parts. A bare name has no profile — EA then stores it as
 * a plain (non-MDG) stereotype.
 */
export function parseStereotype(value: string): { short: string; fqName: string | null } {
  const v = value.trim();
  if (!v) throw new Error("Empty stereotype.");
  const at = v.lastIndexOf("::");
  if (at < 0) return { short: v, fqName: null };
  const short = v.slice(at + 2);
  if (!short || at === 0) throw new Error(`Stereotype '${value}' is not Profile::Name.`);
  return { short, fqName: v };
}

/** The t_xref "Stereotypes" Description EA writes for an applied stereotype. */
export function stereotypeXrefDescription(short: string, fqName: string | null): string {
  return fqName
    ? `@STEREO;Name=${short};FQName=${fqName};@ENDSTEREO;`
    : `@STEREO;Name=${short};@ENDSTEREO;`;
}

/**
 * The two statements that make a stereotype REAL in EA, for an element or a connector:
 *   1. the short name in t_object.Stereotype / t_connector.Stereotype (what lists show),
 *   2. the t_xref "Stereotypes" row carrying the FQName (what binds it to its MDG profile —
 *      without it EA shows text, not the profile's shape or toolbox). Upserted: updated
 *      when the row exists, inserted otherwise.
 *
 * `xrefExtras` seeds the t_xref columns that are NOT NULL without a default on this EA
 * schema version (read from INFORMATION_SCHEMA by the caller).
 */
export function stereotypeStatements(
  kind: "element" | "connector",
  guid: string,
  stereotype: string,
  xrefExtras: Record<string, string | number>,
  newXrefId: string
): Array<{ sql: string; params: unknown[]; counted?: boolean }> {
  const { short, fqName } = parseStereotype(stereotype);
  const g = toEaGuid(guid);
  const desc = stereotypeXrefDescription(short, fqName);
  const table = kind === "element" ? "t_object" : "t_connector";
  const extraCols = Object.keys(xrefExtras);
  for (const c of extraCols) {
    if (!/^\w+$/.test(c)) throw new Error(`Unexpected t_xref column name '${c}'.`);
  }
  return [
    { sql: `UPDATE ${table} SET Stereotype = ? WHERE ea_guid = ?`, params: [short, g], counted: true },
    { sql: "UPDATE t_xref SET Description = ? WHERE Client = ? AND Name = 'Stereotypes'", params: [desc, g] },
    {
      sql:
        `INSERT INTO t_xref (XrefID, Name, Type, Visibility, Client, Supplier, Description${extraCols.map(c => ", " + c).join("")}) ` +
        `SELECT ?, 'Stereotypes', ?, 'Public', ?, '<none>', ?${extraCols.map(() => ", ?").join("")} ` +
        `WHERE EXISTS (SELECT 1 FROM ${table} WHERE ea_guid = ?) ` +
        "AND NOT EXISTS (SELECT 1 FROM t_xref WHERE Client = ? AND Name = 'Stereotypes')",
      params: [newXrefId, `${kind} property`, g, desc, ...extraCols.map(c => xrefExtras[c]), g, g],
    },
  ];
}

// ─── Element properties (C1) ─────────────────────────────────────────────────

export interface ElementPropertiesInput {
  elementGuid: string;
  stereotype?: string | undefined;
  /** el_ of the owning element; null detaches (ParentID = 0). */
  parentElementGuid?: string | null | undefined;
  /** el_ of the classifier (BPMN «Represents», instance-of); null clears it. */
  classifierGuid?: string | null | undefined;
}

/**
 * One write item per property per element, keyed `<el>:stereotype|parent|classifier`, so
 * the result can say exactly which change landed. A parent or classifier that does not
 * exist changes nothing (guarded by EXISTS) rather than writing a NULL key.
 */
export function elementPropertyItems(
  inputs: ElementPropertiesInput[],
  xrefExtras: Record<string, string | number>,
  newId: () => string
): WriteItem[] {
  const items: WriteItem[] = [];
  for (const input of inputs) {
    const el = toEaGuid(input.elementGuid);
    if (input.stereotype !== undefined) {
      items.push({
        key: `${input.elementGuid}:stereotype`,
        statements: stereotypeStatements("element", el, input.stereotype, xrefExtras, newId()),
      });
    }
    for (const [prop, column, target] of [
      ["parent", "ParentID", input.parentElementGuid],
      ["classifier", "Classifier", input.classifierGuid],
    ] as const) {
      if (target === undefined) continue;
      if (target === null) {
        items.push({ key: `${input.elementGuid}:${prop}`,
          statements: [{ sql: `UPDATE t_object SET ${column} = 0 WHERE ea_guid = ?`, params: [el] }] });
        continue;
      }
      const t = toEaGuid(target);
      if (t === el) throw new Error(`${input.elementGuid}: an element cannot be its own ${prop}.`);
      items.push({
        key: `${input.elementGuid}:${prop}`,
        statements: [{
          sql: `UPDATE t_object SET ${column} = ${OBJECT_ID} WHERE ea_guid = ? AND EXISTS (SELECT 1 FROM t_object WHERE ea_guid = ?)`,
          params: [t, el, t],
        }],
      });
    }
  }
  return items;
}

// ─── Connector properties (C2) ───────────────────────────────────────────────

/**
 * Connector types EA stores in t_connector.Connector_Type. Deliberately a closed list:
 * a typo would otherwise become a connector EA cannot draw. Composition is an Aggregation
 * with SubType 'Strong'; include/extend are UseCase with SubType 'Includes'/'Extends'.
 */
export const EA_CONNECTOR_TYPES: ReadonlySet<string> = new Set([
  "Abstraction", "Aggregation", "Assembly", "Association", "Collaboration", "CommunicationPath",
  "Connector", "ControlFlow", "Delegate", "Dependency", "Deployment", "ERLink", "Extension",
  "Generalization", "InformationFlow", "Instantiation", "InterruptFlow", "Manifest", "Nesting",
  "NoteLink", "ObjectFlow", "Package", "ProtocolConformance", "ProtocolTransition", "Realisation",
  "Sequence", "StateFlow", "Substitution", "TemplateBinding", "Usage", "UseCase",
]);

export interface ConnectorChanges {
  connectorType?: string | undefined;
  /** '' or null clears it. */
  subType?: string | null | undefined;
  stereotype?: string | undefined;
  /** '' clears the label (EA shows Name next to «stereotype»). */
  name?: string | undefined;
  /** The source end, as ea_db_get_element_connectors reads it; navigability is not written. */
  sourceEnd?: ConnectorEndChanges | undefined;
  targetEnd?: ConnectorEndChanges | undefined;
}

export interface ConnectorEndChanges {
  /** "1", "0..1", "0..*", "*"; '' or null clears it. */
  multiplicity?: string | null | undefined;
  /** '' or null clears it. */
  role?: string | null | undefined;
  aggregation?: "none" | "shared" | "composite" | undefined;
}

const AGGREGATION_CODE = { none: 0, shared: 1, composite: 2 } as const;

/** SET clauses for one end: column prefix "Source" or "Dest". */
function endSets(prefix: "Source" | "Dest", end: ConnectorEndChanges | undefined, sets: string[], params: unknown[]): void {
  if (!end) return;
  const text = (column: string, value: string | null | undefined, max: number) => {
    if (value === undefined) return;
    if (value === null || value.trim() === "") { sets.push(`${column} = NULL`); return; }
    if (value.trim().length > max) throw new Error(`${column} takes at most ${max} characters.`);
    sets.push(`${column} = ?`);
    params.push(value.trim());
  };
  text(`${prefix}Card`, end.multiplicity, 50);
  text(`${prefix}Role`, end.role, 255);
  if (end.aggregation !== undefined) {
    if (!(end.aggregation in AGGREGATION_CODE)) throw new Error(`aggregation is none, shared or composite, not '${end.aggregation}'.`);
    sets.push(`${prefix}IsAggregate = ?`);
    params.push(AGGREGATION_CODE[end.aggregation]);
  }
}

/** One item per connector, keyed by its con_ identifier. */
export function connectorPropertyItems(
  connectorGuids: string[],
  changes: ConnectorChanges,
  xrefExtras: Record<string, string | number>,
  newId: () => string
): WriteItem[] {
  if (changes.connectorType !== undefined && !EA_CONNECTOR_TYPES.has(changes.connectorType)) {
    throw new Error(`'${changes.connectorType}' is not an EA connector type (${[...EA_CONNECTOR_TYPES].join(", ")}).`);
  }
  const sets: string[] = [];
  const setParams: unknown[] = [];
  if (changes.connectorType !== undefined) { sets.push("Connector_Type = ?"); setParams.push(changes.connectorType); }
  if (changes.subType !== undefined) {
    if (changes.subType === null || changes.subType === "") sets.push("SubType = NULL");
    else { sets.push("SubType = ?"); setParams.push(changes.subType); }
  }
  if (changes.name !== undefined) { sets.push("Name = ?"); setParams.push(changes.name); }
  endSets("Source", changes.sourceEnd, sets, setParams);
  endSets("Dest", changes.targetEnd, sets, setParams);
  if (sets.length === 0 && changes.stereotype === undefined) {
    throw new Error("Nothing to change: give connectorType, subType, stereotype, name, sourceEnd or targetEnd.");
  }

  const seen = new Set<string>();
  const items: WriteItem[] = [];
  for (const id of connectorGuids) {
    const g = toEaGuid(id);
    if (seen.has(g)) continue;
    seen.add(g);
    const statements: WriteItem["statements"] = [];
    if (sets.length > 0) {
      statements.push({ sql: `UPDATE t_connector SET ${sets.join(", ")} WHERE ea_guid = ?`, params: [...setParams, g], counted: true });
    }
    if (changes.stereotype !== undefined) {
      const st = stereotypeStatements("connector", g, changes.stereotype, xrefExtras, newId());
      if (statements.length > 0) st.forEach(s => { delete s.counted; });
      statements.push(...st);
    }
    items.push({ key: `con_${g}`, statements });
  }
  return items;
}

// ─── Diagram properties (C3) ─────────────────────────────────────────────────

/** t_diagram.Diagram_Type values, as OSLC declares them (a CLASS diagram is 'Logical'). */
export const EA_DIAGRAM_TYPES: ReadonlySet<string> = new Set([
  "Activity", "Analysis", "Collaboration", "Component", "CompositeStructure", "Custom", "Deployment",
  "InteractionOverview", "Logical", "Object", "Package", "Sequence", "Statechart", "Timing", "Use Case",
]);

/**
 * Items that retype a diagram and/or nest it under an element (composite child diagram).
 * Nesting also moves the diagram into the element's package — that is what EA itself
 * does for a child diagram; a ParentID pointing into another package shows the diagram in
 * two places in the browser. `parentElementGuid: null` un-nests it (ParentID = 0).
 */
export function diagramPropertyItems(
  diagramGuid: string,
  changes: { diagramType?: string | undefined; parentElementGuid?: string | null | undefined }
): WriteItem[] {
  const dg = toEaGuid(diagramGuid);
  const items: WriteItem[] = [];
  if (changes.diagramType !== undefined) {
    if (!EA_DIAGRAM_TYPES.has(changes.diagramType)) {
      throw new Error(`'${changes.diagramType}' is not an EA diagram type (${[...EA_DIAGRAM_TYPES].join(", ")}).`);
    }
    items.push({ key: "diagramType", statements: [{ sql: "UPDATE t_diagram SET Diagram_Type = ? WHERE ea_guid = ?", params: [changes.diagramType, dg] }] });
  }
  if (changes.parentElementGuid === null) {
    items.push({ key: "parent", statements: [{ sql: "UPDATE t_diagram SET ParentID = 0 WHERE ea_guid = ?", params: [dg] }] });
  } else if (changes.parentElementGuid !== undefined) {
    const el = toEaGuid(changes.parentElementGuid);
    items.push({
      key: "parent",
      statements: [{
        sql: "UPDATE t_diagram SET ParentID = (SELECT Object_ID FROM t_object WHERE ea_guid = ?), " +
             "Package_ID = (SELECT Package_ID FROM t_object WHERE ea_guid = ?) " +
             "WHERE ea_guid = ? AND EXISTS (SELECT 1 FROM t_object WHERE ea_guid = ?)",
        params: [el, el, dg, el],
      }],
    });
  }
  if (items.length === 0) throw new Error("Nothing to change: give diagramType and/or parentElementGuid.");
  return items;
}

// ─── Use-case scenarios (C6) ─────────────────────────────────────────────────

export const SCENARIO_TYPES: ReadonlySet<string> = new Set(["Basic Path", "Alternate", "Exception"]);

export interface ScenarioInput {
  name: string;
  type: string;
  notes?: string | undefined;
  /** In order. `actor: true` = a step the actor takes (EA trigger=1), false = the system's. */
  steps: Array<{ text: string; actor: boolean }>;
}

/** An attribute value; line breaks and tabs as character references, which XML would otherwise turn into spaces. */
function xmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    .replace(/\r/g, "&#xD;").replace(/\n/g, "&#xA;").replace(/\t/g, "&#x9;");
}

/** EA lists a use case's scenarios by t_objectscenarios.EValue: 0 for the first, then a million apart. */
export const SCENARIO_ORDER_STEP = 1_000_000;

/** EA's structured-scenario XML (t_objectscenarios.XMLContent): one <step> per row, level 1..N. */
export function scenarioXml(steps: ScenarioInput["steps"], newGuid: () => string): string {
  const rows = steps
    .filter(s => s.text.trim())
    .map((s, i) =>
      `\t<step name="${xmlAttr(s.text.trim())}" guid="${newGuid()}" level="${i + 1}" uses="" useslist="" ` +
      `result="" state="" trigger="${s.actor ? 1 : 0}" link=""/>`);
  return ["<path>", ...rows, "</path>"].join("\n");
}

/**
 * Replace each use case's scenarios: delete what it has, insert the given ones. One item
 * per element; `applied` means the element exists (its first INSERT, or — for an empty list =
 * "clear the scenarios" — a no-op touch of its t_object row: the DELETE alone affects 0 rows
 * when there was nothing to clear, which used to report an existing use case as not found).
 */
export function useCaseScenarioItems(
  inputs: Array<{ elementGuid: string; scenarios: ScenarioInput[] }>,
  newGuid: () => string
): WriteItem[] {
  return inputs.map(input => {
    const el = toEaGuid(input.elementGuid);
    const statements: WriteItem["statements"] = [
      { sql: `DELETE FROM t_objectscenarios WHERE Object_ID = ${OBJECT_ID}`, params: [el] },
    ];
    input.scenarios.forEach((sc, i) => {
      if (!SCENARIO_TYPES.has(sc.type)) {
        throw new Error(`${input.elementGuid}: scenario type '${sc.type}' is not one of ${[...SCENARIO_TYPES].join(", ")}.`);
      }
      statements.push({
        sql: "INSERT INTO t_objectscenarios (Object_ID, Scenario, ScenarioType, EValue, Notes, XMLContent, ea_guid) " +
             "SELECT o.Object_ID, ?, ?, ?, ?, ?, ? FROM t_object o WHERE o.ea_guid = ?",
        params: [sc.name, sc.type, i * SCENARIO_ORDER_STEP, sc.notes ?? "", scenarioXml(sc.steps, newGuid), newGuid(), el],
        ...(i === 0 ? { counted: true } : {}),
      });
    });
    if (input.scenarios.length === 0) {
      statements.push({ sql: "UPDATE t_object SET ea_guid = ea_guid WHERE ea_guid = ?", params: [el], counted: true });
    }
    return { key: input.elementGuid, statements };
  });
}
