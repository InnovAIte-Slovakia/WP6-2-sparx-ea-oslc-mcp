/**
 * EaDbClient with the Python bridge stubbed out: every runQuery call is recorded and
 * answered from a script, so the whole path — input → SQL → result mapping — is exercised
 * without a database.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EaDbClient, buildFindElementsQuery, redactDbSecrets } from "../db-client.js";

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
