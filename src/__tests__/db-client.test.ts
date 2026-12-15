/**
 * EaDbClient with the Python bridge stubbed out: every runQuery call is recorded and
 * answered from a script, so the whole path — input → SQL → result mapping — is exercised
 * without a database.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EaDbClient, buildFindElementsQuery, buildPackagePathQuery, redactDbSecrets, sinceParameter, toPackagePaths } from "../db-client.js";

type Call = { query: string; params: unknown[] };
type Answer = (call: Call) => { rows?: unknown[] };

function stubbed(answer: Answer): { db: EaDbClient; calls: Call[] } {
  const db = new EaDbClient({
    server: "sql", port: 1433, database: "EA_TEST", trustServerCertificate: true,
    connectTimeoutMs: 1000, requestTimeoutMs: 1000,
  });
  const calls: Call[] = [];
  (db as any).runQuery = async (query: string, params: unknown[] = []) => {
    const call = { query, params };
    calls.push(call);
    const { rows = [] } = answer(call);
    return { rows, columns: [], rowsAffected: 0 };
  };
  return { db, calls };
}

const DG = "dg_{11111111-1111-1111-1111-111111111111}";
const A = "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
const B = "el_{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}";

describe("EaDbClient.select", () => {
  it("runs a SELECT and refuses anything else", async () => {
    const { db } = stubbed(() => ({ rows: [{ x: "1" }] }));
    assert.deepEqual(await db.select("SELECT 1 AS x"), [{ x: "1" }]);
    assert.deepEqual(await db.select("  with t as (select 1 x) select * from t"), [{ x: "1" }]);
    await assert.rejects(db.select("UPDATE t_object SET Name='x'"), /SELECT/);
    await assert.rejects(db.select("SELECTED"), /SELECT/);
  });
});

describe("EaDbClient.setDiagramGeometry", () => {
  it("reads the diagram once, writes once in a transaction, maps outcomes", async () => {
    const { db, calls } = stubbed(call => {
      if (!call.query.includes("BEGIN TRANSACTION")) {
        return { rows: [{ Diagram_ID: "7", ea_guid: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", ObjectStyle: "DUID=1234ABCD;" }] };
      }
      return { rows: [{ k: A, n: "1" }, { k: B, n: "0" }] };
    });
    const r = await db.setDiagramGeometry(DG, [
      { elementGuid: A, bounds: { left: 1, top: 2, width: 3, height: 4 } },
      { elementGuid: B, bounds: { left: 1, top: 2, width: 3, height: 4 } },
    ], { placeMissing: true });
    assert.equal(calls.length, 2);
    assert.match(calls[1]!.query, /BEGIN TRANSACTION[\s\S]*UPDATE t_diagramobjects[\s\S]*INSERT INTO t_diagramobjects[\s\S]*COMMIT/);
    assert.deepEqual(r.results.map(x => x.action), ["moved", "skipped"]);
    assert.match(r.results[1]!.reason!, /not found in t_object/);
  });

  it("reports a missing diagram without writing", async () => {
    const { db, calls } = stubbed(() => ({ rows: [] }));
    const r = await db.setDiagramGeometry(DG, [{ elementGuid: A, sequence: 1 }], { placeMissing: false });
    assert.equal(r.diagramFound, false);
    assert.equal(calls.length, 1);
  });
});

describe("EaDbClient.createDiagramObjects", () => {
  it("does not report an element already on the diagram as placed", async () => {
    const { db, calls } = stubbed(call => {
      if (call.query.includes("FROM t_diagram ")) return { rows: [{ Diagram_ID: "7" }] };
      if (call.query.includes("FROM t_object")) {
        return { rows: [{ ea_guid: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", Object_ID: "11" },
                        { ea_guid: "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", Object_ID: "12" }] };
      }
      if (call.query.includes("FROM t_diagramobjects")) return { rows: [{ Object_ID: "11", ObjectStyle: "DUID=1234ABCD;" }] };
      return {};
    });
    const bounds = { left: 10, top: 20, width: 100, height: 50 };
    const r = await db.createDiagramObjects(DG, [{ elementGuid: A, bounds }, { elementGuid: B, bounds }, { elementGuid: B, bounds }]);
    assert.deepEqual(r, [
      { elementGuid: A, created: false, reason: "Already on this diagram" },
      { elementGuid: B, created: true },
      { elementGuid: B, created: false, reason: "Already on this diagram" },
    ]);
    const insert = calls.at(-1)!;
    assert.equal(insert.query.match(/INSERT INTO t_diagramobjects/g)?.length, 1);
    assert.deepEqual(insert.params.slice(0, 2), [7, 12]);
    assert.notEqual(insert.params[7], "DUID=1234ABCD;");
  });
});

describe("EaDbClient.findNewestConnector", () => {
  it("falls back to any type when the typed lookup finds nothing", async () => {
    const { db, calls } = stubbed(call =>
      call.query.includes("Connector_Type = ?") ? { rows: [] }
        : { rows: [{ ea_guid: "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}", Connector_ID: "4137", Connector_Type: "Dependency" }] });
    const c = await db.findNewestConnector(A, B, "Realisation");
    assert.equal(calls.length, 2);
    assert.deepEqual(c, { connectorGuid: "con_{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}", connectorId: 4137, connectorType: "Dependency" });
    assert.match(calls[0]!.query, /ORDER BY c\.Connector_ID DESC/);
  });
});

describe("EaDbClient.drawDiagramLinks", () => {
  it("adds a DUID where missing and draws only undrawn connectors", async () => {
    const { db, calls } = stubbed(call => {
      if (call.query.includes("FROM t_diagramobjects dobj")) {
        return { rows: [
          { Diagram_ID: "7", Object_ID: "1", Instance_ID: "1", el_guid: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", el_name: "a", el_type: "Activity",
            dg_guid: "{X}", dg_name: "d", RectLeft: "0", RectTop: "0", RectRight: "100", RectBottom: "-50", Sequence: "1", ObjectStyle: "DUID=0000000A;" },
          { Diagram_ID: "7", Object_ID: "2", Instance_ID: "2", el_guid: "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", el_name: "b", el_type: "Activity",
            dg_guid: "{X}", dg_name: "d", RectLeft: "300", RectTop: "0", RectRight: "400", RectBottom: "-50", Sequence: "1", ObjectStyle: "" },
        ] };
      }
      if (call.query.includes("FROM t_connector c") && call.query.includes("AND tgt.ea_guid IN")) {
        return { rows: [
          { con_id: "10", con_guid: "{C1}", con_name: "", con_type: "ControlFlow", src_guid: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", tgt_guid: "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}" },
          { con_id: "11", con_guid: "{C2}", con_name: "", con_type: "ControlFlow", src_guid: "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", tgt_guid: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}" },
        ] };
      }
      if (call.query.includes("FROM t_diagramlinks dl")) {
        return { rows: [{ DiagramID: "7", ConnectorID: "11", con_guid: "{C2}", con_type: "ControlFlow", con_name: "", SeqNo: null,
                          Geometry: "", Style: "", Path: "", Hidden: "0", src_guid: "{B}", tgt_guid: "{A}" }] };
      }
      if (call.query.includes("BEGIN TRANSACTION")) {
        return { rows: [{ k: `duid:${B}`, n: "1" }, { k: "link:con_{C1}", n: "1" }] };
      }
      return { rows: [] };
    });
    const r = await db.drawDiagramLinks(DG, { redraw: false, excludeTypes: [] });
    assert.equal(r.duidsAdded, 1);
    assert.equal(r.drawn, 1);
    assert.equal(r.alreadyDrawn, 1);
    const write = calls.find(c => c.query.includes("BEGIN TRANSACTION"))!;
    assert.equal((write.query.match(/INSERT INTO t_diagramlinks/g) ?? []).length, 1, "the drawn connector is left alone");
    assert.match(write.query, /UPDATE t_diagramobjects SET ObjectStyle/);
    // the new link's Style binds to A's DUID and B's new DUID, attached on A's right edge
    const linkParams = write.params.slice(write.params.indexOf(10) - 1);
    assert.ok(String(linkParams.find(p => String(p).startsWith("Mode=3"))).startsWith("Mode=3;Color=-1;LWidth=0;SOID=0000000A;EOID="));
    assert.ok(linkParams.some(p => String(p).includes("EDGE=2;")));
  });
});

describe("EaDbClient reads", () => {
  it("getElements maps ownership, classifier and child diagrams", async () => {
    const { db, calls } = stubbed(() => ({ rows: [{
      ea_guid: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", Name: "Lane 1", Object_Type: "ActivityPartition", Stereotype: "Lane", Alias: null,
      pkg_guid: "{P}", pkg_name: "03. Procesy", parent_guid: "{POOL}", parent_type: "ActivityPartition", parent_name: "Pool",
      cl_guid: "{ROLE}", cl_name: "Referent", child_diagrams: "0",
    }] }));
    const [e] = await db.getElements([A, A]);
    assert.equal(calls[0]!.params.length, 1, "duplicates collapse");
    assert.deepEqual(e, {
      elementGuid: "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", name: "Lane 1", type: "ActivityPartition", stereotype: "Lane", alias: "",
      packageGuid: "pk_{P}", packageName: "03. Procesy", parentGuid: "el_{POOL}", parentType: "ActivityPartition", parentName: "Pool",
      classifierGuid: "el_{ROLE}", classifierName: "Referent", hasChildDiagram: false,
      created: null, modified: null, version: "", status: "",
    });
  });

  it("getDiagramInfo maps the t_diagram row and returns null for an unknown GUID", async () => {
    const { db, calls } = stubbed(() => ({ rows: [{
      Diagram_ID: "42", ea_guid: "{11111111-1111-1111-1111-111111111111}", Name: "Overview", Diagram_Type: "Use Case",
    }] }));
    assert.deepEqual(await db.getDiagramInfo(DG), { diagramId: 42, diagramGuid: DG, name: "Overview", diagramType: "Use Case" });
    assert.match(calls[0]!.query, /^SELECT .* FROM t_diagram WHERE ea_guid = \?$/);
    assert.deepEqual(calls[0]!.params, ["{11111111-1111-1111-1111-111111111111}"]);

    const { db: empty } = stubbed(() => ({ rows: [] }));
    assert.equal(await empty.getDiagramInfo(DG), null);
  });

  it("getDiagramInfo reads a profile view's type from StyleEx: its Diagram_Type is the base", async () => {
    // P2 ArchiMate, 2026-11-05: views created as ArchiMate3::Application read back as "Logical",
    // and the scorer counted every one of them as not an ArchiMate view.
    const { db } = stubbed(() => ({ rows: [{
      Diagram_ID: "984", ea_guid: "{11111111-1111-1111-1111-111111111111}", Name: "Application cooperation",
      Diagram_Type: "Logical", StyleEx: "ExcludeRTF=0;MDGDgm=ArchiMate3::Application;HideConnStereotypes=1;",
    }] }));
    assert.equal((await db.getDiagramInfo(DG))!.profileType, "ArchiMate3::Application");

    const { db: plain } = stubbed(() => ({ rows: [{
      Diagram_ID: "42", ea_guid: "{11111111-1111-1111-1111-111111111111}", Name: "Overview", Diagram_Type: "Logical", StyleEx: "ExcludeRTF=0;",
    }] }));
    assert.equal("profileType" in (await plain.getDiagramInfo(DG))!, false);
  });

  it("getDiagramLinks carries stereotype and SubType only when set", async () => {
    const base = { DiagramID: "1", ConnectorID: "7", con_guid: "{C}", con_type: "UseCase", con_name: null, SeqNo: null,
      Geometry: null, Style: null, Path: "10:-20;", Hidden: "0", src_guid: "{S}", tgt_guid: "{T}" };
    const { db, calls } = stubbed(() => ({ rows: [
      { ...base, con_stereo: "include", con_subtype: "Includes" },
      { ...base, con_stereo: null, con_subtype: null },
    ] }));
    const [withBoth, plain] = await db.getDiagramLinks(DG);
    assert.match(calls[0]!.query, /c\.Stereotype AS con_stereo, c\.SubType AS con_subtype/);
    assert.equal(withBoth!.stereotype, "include");
    assert.equal(withBoth!.subType, "Includes");
    assert.ok(!("stereotype" in plain!) && !("subType" in plain!));
    assert.equal(plain!.path, "10:-20;");
  });

  it("getElementConnectors reads both ends: multiplicity, role, aggregation, navigability, direction", async () => {
    const row = (guid: string, ends: Record<string, unknown>) => ({
      con_id: "1", con_guid: guid, con_name: "", con_type: "Association", con_stereo: null, seq_no: "0",
      src_guid: "{A}", src_name: "Objednávka", tgt_guid: "{B}", tgt_name: "Položka", matched: "outgoing", ...ends });
    const { db, calls } = stubbed(() => ({ rows: [
      row("{C1}", { con_direction: "Source -> Destination", src_card: "1", tgt_card: "0..*", src_role: "order",
        tgt_role: " items ", src_aggregate: "2", tgt_aggregate: "0",
        src_style: "Union=0;Owned=0;Navigable=Non-Navigable;", tgt_style: "Union=0;Owned=0;Navigable=Navigable;" }),
      row("{C2}", { con_direction: null, src_card: "", tgt_card: "*", src_aggregate: "1", tgt_aggregate: 0,
        src_navigable: "0", tgt_navigable: "1", src_style: null, tgt_style: null }),
      row("{C3}", { con_direction: "Bi-Directional", src_card: " 1..* ", tgt_card: null,
        src_style: "Navigable=Unspecified;", tgt_style: "Union=0;" }),
    ] }));
    const [c1, c2, c3] = await db.getElementConnectors([A]);
    assert.match(calls[0]!.query, /c\.SourceCard AS src_card.*c\.DestCard AS tgt_card/s);
    assert.match(calls[0]!.query, /c\.SourceIsAggregate AS src_aggregate.*c\.DestStyle AS tgt_style/s);
    assert.deepEqual(c1!.sourceEnd, { multiplicity: "1", role: "order", aggregation: "composite", navigable: "non-navigable" });
    assert.deepEqual(c1!.targetEnd, { multiplicity: "0..*", role: "items", aggregation: "none", navigable: "navigable" });
    assert.equal(c1!.connectorDirection, "Source -> Destination");
    assert.equal(c1!.direction, "outgoing");
    // Created over OSLC: no end style, so the legacy column decides; no Direction is Unspecified.
    assert.deepEqual(c2!.sourceEnd, { multiplicity: null, role: null, aggregation: "shared", navigable: "unspecified" });
    assert.deepEqual(c2!.targetEnd, { multiplicity: "*", role: null, aggregation: "none", navigable: "navigable" });
    assert.equal(c2!.connectorDirection, "Unspecified");
    assert.equal(c3!.sourceEnd!.multiplicity, "1..*");
    assert.equal(c3!.sourceEnd!.navigable, "unspecified");
    assert.equal(c3!.targetEnd!.multiplicity, null);
    assert.equal(c3!.connectorDirection, "Bi-Directional");
  });

  it("getElementConnectors splits 1,500 elements into batches under the parameter limit", async () => {
    const guid = (n: number) => `{${String(n).padStart(8, "0")}-0000-0000-0000-000000000000}`;
    const elements = Array.from({ length: 1500 }, (_, n) => `el_${guid(n)}`);
    // The same connector runs from element 0 (first batch) to element 1499 (third batch).
    const { db, calls } = stubbed(call => {
      const inBatch = (g: string) => call.params.includes(g);
      const rows = [];
      if (inBatch(guid(0)) || inBatch(guid(1499))) {
        rows.push({ con_id: "9", con_guid: "{SHARED}", con_name: "", con_type: "Association", con_stereo: null,
          seq_no: null, src_guid: guid(0), src_name: "", tgt_guid: guid(1499), tgt_name: "",
          matched: inBatch(guid(0)) ? "outgoing" : "incoming" });
      }
      if (inBatch(guid(700))) {
        rows.push({ con_id: "3", con_guid: "{OWN}", con_name: "", con_type: "Dependency", con_stereo: null,
          seq_no: "2", src_guid: guid(700), src_name: "", tgt_guid: guid(701), tgt_name: "", matched: "outgoing" });
      }
      return { rows };
    });
    const connectors = await db.getElementConnectors(elements);
    assert.equal(calls.length, 3);
    for (const call of calls) assert.ok(call.params.length <= 2100, `${call.params.length} parameters`);
    assert.deepEqual(connectors.map(c => c.connectorGuid), ["con_{SHARED}", "con_{OWN}"]);
    // Incoming in the third batch, outgoing in the first: outgoing, as one query would say.
    assert.equal(connectors[0]!.direction, "outgoing");
  });

  it("getElementFeatures groups attributes, tags, operations and parameters by element", async () => {
    const { db, calls } = stubbed(call => {
      if (/FROM t_object o WHERE/.test(call.query)) return { rows: [
        { Object_ID: "10", ea_guid: "{T}", Name: "Objednavka", Object_Type: "Class", Stereotype: "table" },
        { Object_ID: "11", ea_guid: "{E}", Name: "Stav", Object_Type: "Enumeration", Stereotype: null },
        { Object_ID: "12", ea_guid: "{X}", Name: "Prazdny", Object_Type: "Class", Stereotype: null },
      ] };
      if (/FROM t_attributetag/.test(call.query)) return { rows: [
        { ElementID: "100", Property: "type", VALUE: "NVARCHAR", NOTES: null },
        { ElementID: "100", Property: "description", VALUE: "<memo>", NOTES: "long text" },
      ] };
      if (/FROM t_attribute a/.test(call.query)) return { rows: [
        { Object_ID: "10", ID: "100", ea_guid: "{A1}", Name: "id", Type: "int", Stereotype: "column", Scope: "Public",
          LowerBound: "1", UpperBound: "1", Length: "0", Precision: "10", Scale: "0", Default: null, IsStatic: "0",
          IsCollection: "0", IsOrdered: "1", AllowDuplicates: "1", Notes: null, Pos: "0", cl_guid: null },
        { Object_ID: "10", ID: "101", ea_guid: "{A2}", Name: "stav", Type: "Stav", Stereotype: "column", Scope: "Public",
          LowerBound: "0", UpperBound: "1", Length: "20", Precision: null, Scale: null, Default: "NEW", IsStatic: "0",
          IsCollection: "0", IsOrdered: "0", AllowDuplicates: "0", Notes: "n", Pos: "1", cl_guid: "{E}" },
        { Object_ID: "11", ID: "110", ea_guid: "{V1}", Name: "NEW", Type: null, Stereotype: "enum", Scope: "Public",
          LowerBound: "1", UpperBound: "1", Length: null, Precision: null, Scale: null, Default: null, IsStatic: "0",
          IsCollection: "0", IsOrdered: "0", AllowDuplicates: "0", Notes: null, Pos: "0", cl_guid: null },
      ] };
      if (/FROM t_operationparams/.test(call.query)) return { rows: [
        { OperationID: "50", Name: "id", Type: "int", Kind: "in", Pos: "0", Default: null },
      ] };
      if (/FROM t_operation op/.test(call.query)) return { rows: [
        { Object_ID: "10", OperationID: "50", ea_guid: "{O1}", Name: "PK_Objednavka", Stereotype: "PK", Type: null,
          Scope: "Public", IsStatic: "0", Abstract: "0", Notes: null, Pos: "0" },
      ] };
      return { rows: [] };
    });
    const [table, enumeration, empty] = await db.getElementFeatures(["el_{00000000-0000-0000-0000-00000000000A}"]);
    assert.equal(calls.length, 5);
    assert.equal(table!.attributes.length, 2);
    assert.deepEqual(table!.attributes.map(a => a.name), ["id", "stav"]);
    assert.deepEqual(table!.attributes[0]!.tags, { type: "NVARCHAR", description: "long text" });
    assert.equal(table!.attributes[0]!.allowDuplicates, true);
    assert.equal(table!.attributes[0]!.precision, 10);
    assert.equal(table!.attributes[1]!.classifierGuid, "el_{E}");
    assert.equal(table!.attributes[1]!.length, 20);
    assert.equal(table!.attributes[1]!.default, "NEW");
    assert.equal(table!.operations[0]!.stereotype, "PK");
    assert.deepEqual(table!.operations[0]!.parameters, [{ name: "id", type: "int", kind: "in", position: 0, default: null }]);
    assert.deepEqual(enumeration!.attributes.map(a => a.name), ["NEW"]);
    assert.equal(enumeration!.type, "Enumeration");
    assert.deepEqual([empty!.attributes, empty!.operations], [[], []]);
  });

  it("getElementFeatures reads in batches of 900 and skips the rest when nothing is found", async () => {
    const guid = (n: number) => `el_{${String(n).padStart(8, "0")}-0000-0000-0000-000000000000}`;
    const { db, calls } = stubbed(() => ({ rows: [] }));
    assert.deepEqual(await db.getElementFeatures(Array.from({ length: 1000 }, (_, n) => guid(n))), []);
    // Two element queries (900 + 100); nothing found, so no attribute or operation query.
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(c => c.params.length), [900, 100]);
  });

  it("getElements carries created, modified, version and status, dates as ISO 8601", async () => {
    const { db } = stubbed(() => ({ rows: [{ ea_guid: "{A}", Name: "A", Object_Type: "Class", Stereotype: null,
      Alias: null, CreatedDate: "2026-11-10 08:27:32", ModifiedDate: "2026-11-12 16:01:05.123", Version: "1.0",
      Status: "Proposed", child_diagrams: "0" }] }));
    const [a] = await db.getElements([A]);
    assert.deepEqual([a!.created, a!.modified, a!.version, a!.status],
      ["2026-11-10T08:27:32", "2026-11-12T16:01:05.123", "1.0", "Proposed"]);
  });

  it("getPackageChanges walks the subtree recursively and filters changes since a time", async () => {
    const PK = "pk_{22222222-2222-2222-2222-222222222222}";
    const summary = (connectorsSum: string) => ({
      root_name: "AS-IS", package_count: "3", element_count: "10", diagram_count: "2", connector_count: "7",
      attribute_count: "4", objects_modified: "2026-11-12 10:00:00", packages_modified: "2026-11-12 11:30:00",
      diagrams_modified: null, objects_sum: "11", connectors_sum: connectorsSum, attributes_sum: "33",
      diagrams_sum: "44", packages_sum: "55" });
    let connectorsSum = "22";
    const { db, calls } = stubbed(call => /TOP 1001/.test(call.query)
      ? { rows: [{ ea_guid: "{A}", Name: "Objednávka", Object_Type: "Class", ModifiedDate: "2026-11-12 10:00:00" }] }
      : { rows: [summary(connectorsSum)] });

    const before = await db.getPackageChanges(PK, "2026-11-12");
    assert.match(calls[0]!.query, /WITH subtree AS \(\s*SELECT Package_ID FROM t_package WHERE ea_guid = \?\s*UNION ALL\s*SELECT child\.Package_ID FROM t_package child JOIN subtree s ON child\.Parent_ID = s\.Package_ID/);
    assert.match(calls[0]!.query, /CHECKSUM_AGG\(BINARY_CHECKSUM\(c\.Connector_ID/);
    assert.match(calls[1]!.query, /o\.ModifiedDate > CONVERT\(datetime2, \?, 126\)/);
    assert.deepEqual(calls[1]!.params, ["{22222222-2222-2222-2222-222222222222}", "2026-11-12T00:00:00"]);
    assert.equal(before!.lastModified, "2026-11-12T11:30:00");
    assert.deepEqual([before!.elementCount, before!.packageCount, before!.connectorCount], [10, 3, 7]);
    assert.deepEqual(before!.changedSince, [{ elementGuid: "el_{A}", name: "Objednávka", type: "Class", modified: "2026-11-12T10:00:00" }]);

    // A deleted relationship: no date changes anywhere, only the connectors' checksum.
    connectorsSum = "-5";
    const after = await db.getPackageChanges(PK);
    assert.equal(after!.lastModified, before!.lastModified);
    assert.notEqual(after!.checksum, before!.checksum);
    assert.ok(!("changedSince" in after!));
  });

  it("getPackageChanges returns null for an unknown package and refuses a since with a zone", async () => {
    const { db } = stubbed(() => ({ rows: [{ package_count: "0" }] }));
    assert.equal(await db.getPackageChanges("pk_{22222222-2222-2222-2222-222222222222}"), null);
    assert.throws(() => sinceParameter("2026-11-12T10:00:00Z"), /no zone/);
    assert.equal(sinceParameter("2026-11-12 10:00"), "2026-11-12T10:00");
  });

  it("buildFindElementsQuery without packageSubtree or after is the query it was", () => {
    const q = buildFindElementsQuery({ objectType: "Class", limit: 10 });
    assert.equal(q.query,
      "SELECT TOP 11 o.ea_guid, o.Name, o.Object_Type, o.Stereotype, o.Alias,\n" +
      "              o.CreatedDate, o.ModifiedDate, o.Version, o.Status,\n" +
      "              p.ea_guid AS pkg_guid, p.Name AS pkg_name,\n" +
      "              par.ea_guid AS parent_guid, par.Object_Type AS parent_type, par.Name AS parent_name,\n" +
      "              cl.ea_guid AS cl_guid, cl.Name AS cl_name,\n" +
      "              (SELECT COUNT(*) FROM t_diagram d WHERE d.ParentID = o.Object_ID) AS child_diagrams\n" +
      "         FROM t_object o\n" +
      "         LEFT JOIN t_package p  ON p.Package_ID  = o.Package_ID\n" +
      "         LEFT JOIN t_object par ON par.Object_ID = o.ParentID   AND o.ParentID <> 0\n" +
      "         LEFT JOIN t_object cl  ON cl.Object_ID  = o.Classifier AND o.Classifier <> 0\n" +
      "        WHERE o.Object_Type = ?\n" +
      "        ORDER BY p.Name, o.TPos, o.Name");
    assert.deepEqual(q.params, ["Class"]);
    assert.equal(q.paged, false);
  });

  it("buildFindElementsQuery reads a package subtree and pages by Object_ID", () => {
    const PK = "pk_{33333333-3333-3333-3333-333333333333}";
    const q = buildFindElementsQuery({ packageSubtree: PK, objectType: "Class", after: 1200, limit: 50 });
    assert.match(q.query, /^WITH subtree AS \(/);
    assert.match(q.query, /SELECT TOP 51 o\.Object_ID AS object_id, /);
    assert.match(q.query, /WHERE o\.Package_ID IN \(SELECT Package_ID FROM subtree\) AND o\.Object_Type = \? AND o\.Object_ID > \?/);
    assert.match(q.query, /ORDER BY o\.Object_ID$/);
    // The CTE's placeholder is the first in the text, so its parameter comes first.
    assert.deepEqual(q.params, ["{33333333-3333-3333-3333-333333333333}", "Class", 1200]);
    assert.equal(q.paged, true);
    assert.throws(() => buildFindElementsQuery({ packageSubtree: PK, packageGuids: [PK] }), /not more than one/);
    assert.throws(() => buildFindElementsQuery({ packageSubtree: PK, siblingsOfPackage: PK }), /not more than one/);
    assert.throws(() => buildFindElementsQuery({ objectType: "Class", after: -1 }), /nextCursor/);
    assert.match(buildFindElementsQuery({ objectType: "Class", after: 0 }).query, /o\.Object_ID > \?[\s\S]*ORDER BY o\.Object_ID$/);
  });

  it("findElements returns the last Object_ID as nextCursor while there is more", async () => {
    const PK = "pk_{33333333-3333-3333-3333-333333333333}";
    const row = (id: number) => ({ object_id: String(id), ea_guid: `{${id}}`, Name: `E${id}`, Object_Type: "Class" });
    const { db } = stubbed(call => ({ rows: Number(call.params.at(-1)) === 20 ? [row(30)] : [row(10), row(20), row(25)] }));
    const first = await db.findElements({ packageSubtree: PK, limit: 2 });
    assert.deepEqual([first.elements.length, first.truncated, first.nextCursor], [2, true, 20]);
    const last = await db.findElements({ packageSubtree: PK, after: 20, limit: 2 });
    assert.deepEqual([last.elements.length, last.truncated, last.nextCursor], [1, false, null]);
    const { db: plain } = stubbed(() => ({ rows: [row(1)] }));
    assert.ok(!("nextCursor" in await plain.findElements({ objectType: "Class" })));
  });

  it("packagesOf looks each reference up by its kind and keeps the order; packagesWithin walks the roots' subtrees", async () => {
    const { db, calls } = stubbed(call => /WITH scope AS/.test(call.query)
      ? { rows: [{ Package_ID: "10" }] }
      : { rows: [{ idx: "0", pid: "10", name: "TO-BE" }, { idx: "1", pid: null, name: null }, { idx: "2", pid: "20", name: "AS-IS" }] });
    const found = await db.packagesOf([{ kind: "con", guid: "{C}" }, { kind: "el", guid: "{X}" }, { kind: "diagramId", id: 22 }]);
    assert.deepEqual(found, [{ packageId: 10, packageName: "TO-BE" }, null, { packageId: 20, packageName: "AS-IS" }]);
    assert.match(calls[0]!.query, /SELECT 0 AS idx, \(SELECT TOP 1 o\.Package_ID FROM t_connector c JOIN t_object o ON o\.Object_ID = c\.Start_Object_ID WHERE c\.ea_guid = \?\)/);
    assert.match(calls[0]!.query, /SELECT 2 AS idx, \(SELECT TOP 1 Package_ID FROM t_diagram WHERE Diagram_ID = \?\)/);
    assert.deepEqual(calls[0]!.params, ["{C}", "{X}", 22]);
    assert.deepEqual([...await db.packagesWithin([10, 20], ["{R}"])], [10]);
    assert.match(calls[1]!.query, /UNION ALL\s+SELECT child\.Package_ID FROM t_package child JOIN scope s/);
    assert.deepEqual(calls[1]!.params, ["{R}", 10, 20]);
  });

  // A model root (Parent_ID 0) → Moduly → Objednávky → Detail; and a package straight under the root.
  const tree: Record<number, [number, string, string]> = {
    1: [0, "{ROOT}", "Sandbox"], 2: [1, "{MOD}", "Moduly"], 3: [2, "{OBJ}", "Objednávky"], 4: [3, "{DET}", "Detail"],
    5: [1, "{ERD}", "ERD"],
  };
  const ancestry = (call: Call) => (call.params as string[]).flatMap(guid => {
    const start = Number(Object.keys(tree).find(id => tree[Number(id)]![1] === guid));
    const rows = [];
    for (let id = start, depth = 0; id !== 0; id = tree[id]![0], depth++) {
      const [parent, ea_guid, Name] = tree[id]!;
      rows.push({ start_id: String(start), Package_ID: String(id), Parent_ID: String(parent), ea_guid, Name, depth: String(depth) });
    }
    return rows;
  });
  const el = (n: number) => `{${String(n).padStart(8, "0")}-0000-0000-0000-000000000000}`;
  const elementRow = (n: number, pkg: string) => ({ ea_guid: el(n), Name: `E${n}`, Object_Type: "Class", pkg_guid: pkg });

  it("toPackagePaths orders each path from the model root down, the root as mr_", () => {
    const paths = toPackagePaths(ancestry({ query: "", params: ["{DET}", "{ERD}", "{ROOT}"] }) as any);
    assert.deepEqual(paths.get("{DET}"), [
      { guid: "mr_{ROOT}", name: "Sandbox" }, { guid: "pk_{MOD}", name: "Moduly" },
      { guid: "pk_{OBJ}", name: "Objednávky" }, { guid: "pk_{DET}", name: "Detail" },
    ]);
    assert.deepEqual(paths.get("{ERD}"), [{ guid: "mr_{ROOT}", name: "Sandbox" }, { guid: "pk_{ERD}", name: "ERD" }]);
    assert.deepEqual(paths.get("{ROOT}"), [{ guid: "mr_{ROOT}", name: "Sandbox" }]);
  });

  it("toPackagePaths cuts a Parent_ID cycle where a package comes round again", () => {
    // 7 → 8 → 7 → … as the depth-capped CTE returns it.
    const rows = [0, 1, 2, 3].map(depth => ({
      start_id: "7", Package_ID: depth % 2 ? "8" : "7", Parent_ID: depth % 2 ? "7" : "8",
      ea_guid: depth % 2 ? "{B}" : "{A}", Name: depth % 2 ? "B" : "A", depth: String(depth),
    }));
    assert.deepEqual(toPackagePaths(rows), new Map([["{A}", [{ guid: "pk_{B}", name: "B" }, { guid: "pk_{A}", name: "A" }]]]));
    assert.match(buildPackagePathQuery(["{A}"]).query, /a\.Parent_ID <> 0 AND a\.depth < 64/);
  });

  it("getElements and findElements add packagePath only when asked, one path query per distinct package", async () => {
    const { db, calls } = stubbed(call => /WITH ancestry/.test(call.query)
      ? { rows: ancestry(call) }
      : { rows: [elementRow(1, "{DET}"), elementRow(2, "{DET}"), elementRow(3, "{ERD}")] });
    const plain = await db.getElements([`el_${el(1)}`]);
    assert.equal(calls.length, 1);
    assert.ok(!("packagePath" in plain[0]!));

    const found = await db.findElements({ packageSubtree: "mr_{11111111-1111-1111-1111-111111111111}" }, { includePackagePath: true });
    const pathQueries = calls.filter(c => /WITH ancestry/.test(c.query));
    assert.equal(pathQueries.length, 1);
    assert.deepEqual(pathQueries[0]!.params, ["{DET}", "{ERD}"]);
    assert.deepEqual(found.elements.map(e => e.packagePath!.map(p => p.name).join("/")),
      ["Sandbox/Moduly/Objednávky/Detail", "Sandbox/Moduly/Objednávky/Detail", "Sandbox/ERD"]);

    const withPath = await db.getElements([`el_${el(3)}`], { includePackagePath: true });
    assert.deepEqual(withPath.find(e => e.elementGuid === `el_${el(3)}`)!.packagePath,
      [{ guid: "mr_{ROOT}", name: "Sandbox" }, { guid: "pk_{ERD}", name: "ERD" }]);
  });

  it("buildFindElementsQuery composes only the given filters", () => {
    const q = buildFindElementsQuery({ siblingsOfPackage: "pk_{11111111-1111-1111-1111-111111111111}", objectType: "Class", stereotype: "OC_Role", limit: 10 });
    assert.match(q.query, /SELECT TOP 11 /);
    assert.match(q.query, /s\.Parent_ID = \(SELECT Parent_ID FROM t_package WHERE ea_guid = \?\)\) AND o\.Object_Type = \? AND o\.Stereotype = \?/);
    assert.deepEqual(q.params, ["{11111111-1111-1111-1111-111111111111}", "Class", "OC_Role"]);
    assert.throws(() => buildFindElementsQuery({}), /at least one filter/);
    assert.throws(() => buildFindElementsQuery({ packageGuids: ["pk_{11111111-1111-1111-1111-111111111111}"], siblingsOfPackage: "pk_{11111111-1111-1111-1111-111111111111}" }), /OR/);
  });
});

describe("redactDbSecrets", () => {
  // A bridge error reaches the model as the tool result, so a canary password must not survive
  // any of the ways an error can echo it.
  const canary = 'Kan$ar"ik;1';
  const escaped = JSON.stringify(canary).slice(1, -1);

  it("takes the password out of a driver message, a connection string and an echoed payload", () => {
    const messages = [
      `[08001] Login failed for user 'ea'. (18456) password was ${canary}`,
      `DRIVER={FreeTDS};SERVER=sql;PORT=1433;DATABASE=EA;UID=ea;PWD=${canary};`,
      `DRIVER={SQL Server};UID=ea;PWD={${canary}};`,
      `Command failed: python3 db_bridge.py {"server":"sql","user":"ea","password":"${escaped}","query":"SELECT 1"}`,
    ];
    for (const message of messages) {
      const redacted = redactDbSecrets(message, canary);
      assert.ok(!redacted.includes(canary) && !redacted.includes(escaped), redacted);
      assert.ok(!/Kan\$ar/.test(redacted), redacted);
    }
  });

  it("hides a connection string's or payload's password even when it is not the configured one", () => {
    assert.equal(redactDbSecrets("UID=ea;PWD=other;SERVER=sql", undefined), "UID=ea;PWD=***;SERVER=sql");
    assert.equal(redactDbSecrets('{"password":"other","query":"x"}', undefined), '{"password":"***","query":"x"}');
  });

  it("leaves the rest of the message for the model to act on", () => {
    assert.equal(redactDbSecrets("Invalid object name 't_objectx'. (208)", canary), "Invalid object name 't_objectx'. (208)");
  });
});
