import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertWritable, buildBatches, collectCounts, mergeObjectStyle, newDuid,
  toColorRef, toEaGuid, writtenTables, OBJECT_ID, geometryItems, toEaRect, diagramLinkItems,
  parseStereotype, stereotypeStatements, elementPropertyItems, connectorPropertyItems,
  diagramPropertyItems, scenarioXml, useCaseScenarioItems,
} from "../db-writes.js";

const G = "C2D90A50-F995-4CBE-A844-62836DE5EFCA";

describe("toEaGuid", () => {
  it("normalises every identifier form to a braced upper-case GUID", () => {
    for (const id of [`el_{${G}}`, `dg_{${G.toLowerCase()}}`, `con_{${G}}`, `{${G}}`, G, `pk_${G}`]) {
      assert.equal(toEaGuid(id), `{${G}}`);
    }
  });
  it("rejects anything that is not a GUID", () => {
    assert.throws(() => toEaGuid("el_{nope}"));
    assert.throws(() => toEaGuid("do_660_9292"));
    assert.throws(() => toEaGuid("x'; DROP TABLE t_object; --"));
  });
});

describe("write whitelist", () => {
  it("finds the written tables", () => {
    assert.deepEqual(writtenTables("UPDATE t_object SET Name=? WHERE ea_guid=?"), ["t_object"]);
    assert.deepEqual(writtenTables("INSERT INTO t_xref (a) VALUES (?)"), ["t_xref"]);
    assert.deepEqual(writtenTables("DELETE FROM [t_objectscenarios] WHERE Object_ID=?"), ["t_objectscenarios"]);
  });
  it("accepts whitelisted tables and table variables", () => {
    assertWritable("UPDATE t_diagramobjects SET RectLeft=? WHERE Diagram_ID=?");
    assertWritable("INSERT INTO @r (k, n) VALUES (?, @@ROWCOUNT)");
  });
  it("refuses tables outside the whitelist", () => {
    assert.throws(() => assertWritable("UPDATE t_package SET Name=? WHERE Package_ID=?"), /t_package/);
    assert.throws(() => assertWritable("DELETE FROM t_secpolicies"), /t_secpolicies/);
  });
  it("refuses stacked statements inside one template", () => {
    assert.throws(() => assertWritable("UPDATE t_object SET Name=?; DROP TABLE t_object"), /single statement/);
  });
});

describe("buildBatches", () => {
  it("wraps items in one transaction and records a row count per item", () => {
    const [batch, ...rest] = buildBatches([
      { key: "a", statements: [{ sql: `UPDATE t_object SET ParentID=${OBJECT_ID} WHERE ea_guid=?`, params: ["{P}", "{A}"] }] },
      { key: "b", statements: [{ sql: `UPDATE t_object SET ParentID=${OBJECT_ID} WHERE ea_guid=?`, params: ["{P}", "{B}"] }] },
    ]);
    assert.equal(rest.length, 0);
    assert.match(batch!.query, /SET XACT_ABORT ON;[\s\S]*BEGIN TRANSACTION;[\s\S]*COMMIT TRANSACTION;\nSELECT k, n FROM @r;$/);
    assert.equal((batch!.query.match(/INSERT INTO @r/g) ?? []).length, 2);
    assert.deepEqual(batch!.params, ["{P}", "{A}", "a", "{P}", "{B}", "b"]);
    assert.deepEqual(batch!.keys, ["a", "b"]);
  });

  it("reports the row count of the statement marked counted", () => {
    const [batch] = buildBatches([{
      key: "x",
      statements: [
        { sql: "UPDATE t_object SET Stereotype=? WHERE ea_guid=?", params: ["Lane", "{X}"], counted: true },
        { sql: "UPDATE t_xref SET Description=? WHERE Client=?", params: ["d", "{X}"] },
      ],
    }]);
    const lines = batch!.query.split("\n");
    const counter = lines.findIndex(l => l.startsWith("INSERT INTO @r"));
    assert.match(lines[counter - 1]!, /UPDATE t_object/);
  });

  it("splits at item boundaries when the parameter limit would be exceeded", () => {
    const items = Array.from({ length: 5 }, (_, i) => ({
      key: `k${i}`,
      statements: [{ sql: "UPDATE t_object SET Name=? WHERE ea_guid=?", params: ["n", `{${i}}`] }],
    }));
    const batches = buildBatches(items, { maxParams: 7 });   // 3 params per item → 2 items per chunk
    assert.deepEqual(batches.map(b => b.keys), [["k0", "k1"], ["k2", "k3"], ["k4"]]);
    for (const b of batches) assert.match(b.query, /BEGIN TRANSACTION[\s\S]*COMMIT TRANSACTION/);
  });

  it("rejects a placeholder/parameter mismatch", () => {
    assert.throws(() => buildBatches([{ key: "a", statements: [{ sql: "UPDATE t_object SET Name=? WHERE ea_guid=?", params: ["n"] }] }]), /placeholder/);
  });

  it("refuses a non-whitelisted table anywhere in the batch", () => {
    assert.throws(() => buildBatches([{ key: "a", statements: [{ sql: "UPDATE t_package SET Name=?", params: ["n"] }] }]), /t_package/);
  });

  it("returns nothing for no work", () => {
    assert.deepEqual(buildBatches([]), []);
  });
});

describe("collectCounts", () => {
  it("sums rows per key across chunks", () => {
    const m = collectCounts([{ k: "a", n: "1" }, { k: "b", n: 0 }, { k: "a", n: "2" }]);
    assert.equal(m.get("a"), 3);
    assert.equal(m.get("b"), 0);
  });
});

describe("mergeObjectStyle", () => {
  it("keeps DUID and existing keys, replaces and appends", () => {
    assert.equal(
      mergeObjectStyle("DUID=1A2B3C4D;BCol=1;NSL=0;", { BCol: 255, LCol: 0 }),
      "DUID=1A2B3C4D;BCol=255;NSL=0;LCol=0;"
    );
  });
  it("starts from nothing", () => {
    assert.equal(mergeObjectStyle(null, { BCol: 1 }), "BCol=1;");
  });
});

describe("toColorRef", () => {
  it("converts #RRGGBB to EA's BGR integer", () => {
    assert.equal(toColorRef("#FF0000"), 255);
    assert.equal(toColorRef("#00B050"), 5287936);
    assert.equal(toColorRef("0000FF"), 16711680);
  });
  it("passes integers through", () => {
    assert.equal(toColorRef(42), 42);
    assert.equal(toColorRef(undefined), undefined);
  });
  it("rejects garbage", () => {
    assert.throws(() => toColorRef("red"));
  });
});

describe("newDuid", () => {
  it("never repeats a taken value", () => {
    const taken = new Set<string>();
    for (let i = 0; i < 500; i++) newDuid(taken);
    assert.equal(taken.size, 500);
    for (const d of taken) assert.match(d, /^[0-9A-F]{8}$/);
  });
});

describe("geometryItems", () => {
  const DG = "dg_{11111111-1111-1111-1111-111111111111}";
  const A = "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
  const B = "el_{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}";
  const state = () => ({
    diagramId: 7,
    objects: new Map([["{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", "DUID=1234ABCD;BCol=1;"]]),
  });

  it("converts to EA's inverted Y", () => {
    assert.deepEqual(toEaRect({ left: 40, top: 20, width: 200, height: 70 }), [40, -20, 240, -90]);
  });

  it("UPDATEs an element already on the diagram", () => {
    const { items, action } = geometryItems(DG, [{ elementGuid: A, bounds: { left: 10, top: 20, width: 100, height: 50 }, sequence: 900 }], state(), { placeMissing: false });
    assert.equal(items.length, 1);
    const st = items[0]!.statements[0]!;
    assert.match(st.sql, /^UPDATE t_diagramobjects SET RectLeft=\?, RectTop=\?, RectRight=\?, RectBottom=\?, Sequence=\?/);
    assert.deepEqual(st.params, [10, -20, 110, -70, 900, "{11111111-1111-1111-1111-111111111111}", "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}"]);
    assert.equal(action.get(A), "move");
  });

  it("merges style and never drops the DUID", () => {
    const { items } = geometryItems(DG, [{ elementGuid: A, style: { BCol: 255, DUID: "FFFFFFFF" } }], state(), { placeMissing: false });
    const st = items[0]!.statements[0]!;
    assert.match(st.sql, /SET ObjectStyle=\?/);
    assert.equal(st.params[0], "DUID=1234ABCD;BCol=255;");
  });

  it("INSERTs a missing element with a fresh DUID when placeMissing", () => {
    const { items, action } = geometryItems(DG, [{ elementGuid: B, bounds: { left: 0, top: 0, width: 10, height: 10 }, style: { BCol: 5 } }], state(), { placeMissing: true });
    const st = items[0]!.statements[0]!;
    assert.match(st.sql, /^INSERT INTO t_diagramobjects[\s\S]*NOT EXISTS/);
    assert.match(String(st.params[5]), /^DUID=[0-9A-F]{8};BCol=5;$/);
    assert.notEqual(String(st.params[5]), "DUID=1234ABCD;BCol=5;");
    assert.equal(action.get(B), "place");
  });

  it("skips a missing element without placeMissing, or without bounds", () => {
    const off = geometryItems(DG, [{ elementGuid: B, bounds: { left: 0, top: 0, width: 10, height: 10 } }], state(), { placeMissing: false });
    assert.equal(off.items.length, 0);
    assert.match(off.skipped[0]!.reason, /placeMissing/);
    const noBounds = geometryItems(DG, [{ elementGuid: B }], state(), { placeMissing: true });
    assert.match(noBounds.skipped[0]!.reason, /no bounds/);
  });

  it("skips duplicates and no-op items", () => {
    const r = geometryItems(DG, [{ elementGuid: A, sequence: 1 }, { elementGuid: A, sequence: 2 }, ], state(), { placeMissing: false });
    assert.equal(r.items.length, 1);
    assert.match(r.skipped[0]!.reason, /more than once/);
    const noop = geometryItems(DG, [{ elementGuid: A }], state(), { placeMissing: false });
    assert.match(noop.skipped[0]!.reason, /Nothing to change/);
  });
});

describe("diagramLinkItems", () => {
  const g = (c: string) => `el_{${c.repeat(8)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(12)}}`;
  const obj = (c: string, duid: string | null, left = 0) =>
    ({ elementGuid: g(c), left, top: 0, width: 100, height: 50, duid, objectStyle: duid ? `DUID=${duid};BCol=1;` : "BCol=1;" });
  const conn = (id: number, a: string, b: string, type = "ControlFlow") =>
    ({ connectorId: id, connectorGuid: `con_{${id}}`, connectorType: type, sourceGuid: g(a), targetGuid: g(b) });
  const route = (_f: any, _t: any, s: string, t: string) => ({ geometry: "EDGE=2;", style: `SOID=${s};EOID=${t};` });

  it("inserts a link per connector not yet drawn, bound to both DUIDs", () => {
    const r = diagramLinkItems(9, [obj("A", "0000000A"), obj("B", "0000000B", 300)], [conn(1, "A", "B")], new Set(), route, { redraw: false, excludeTypes: [] });
    assert.equal(r.items.length, 1);
    const st = r.items[0]!.statements[0]!;
    assert.match(st.sql, /^INSERT INTO t_diagramlinks/);
    assert.deepEqual(st.params, [9, 1, "EDGE=2;", "SOID=0000000A;EOID=0000000B;", 9, 1]);
  });

  it("gives a DUID to a shape without one and uses it for the link", () => {
    const r = diagramLinkItems(9, [obj("A", null), obj("B", "0000000B")], [conn(1, "A", "B")], new Set(), route, { redraw: false, excludeTypes: [] });
    assert.equal(r.duidsAdded, 1);
    const duidItem = r.items.find(i => i.key.startsWith("duid:"))!;
    const newStyle = String(duidItem.statements[0]!.params[0]);
    assert.match(newStyle, /^DUID=[0-9A-F]{8};BCol=1;$/);
    const linkStyle = String(r.items.find(i => i.key.startsWith("link:"))!.statements[0]!.params[3]);
    assert.equal(linkStyle, `SOID=${newStyle.slice(5, 13)};EOID=0000000B;`);
  });

  it("keeps drawn connectors unless redraw, skips self-loops and excluded types", () => {
    const objs = [obj("A", "0000000A"), obj("B", "0000000B")];
    const conns = [conn(1, "A", "B"), conn(2, "A", "A"), conn(3, "B", "A", "Aggregation")];
    const keep = diagramLinkItems(9, objs, conns, new Set([1]), route, { redraw: false, excludeTypes: ["aggregation"] });
    assert.equal(keep.items.length, 0);
    assert.deepEqual(keep.skipped.map(s => s.reason), ["Self-loop", "Type Aggregation excluded"]);
    const redo = diagramLinkItems(9, objs, conns, new Set([1]), route, { redraw: true, excludeTypes: ["Aggregation"] });
    assert.match(redo.items[0]!.statements[0]!.sql, /^UPDATE t_diagramlinks SET Geometry = \?, Style = \?, Path = ''/);
  });
});

describe("stereotypes", () => {
  const EL = "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
  const RAW = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";

  it("parses profile-qualified and plain names", () => {
    assert.deepEqual(parseStereotype("BPMN2.0::StartEvent"), { short: "StartEvent", fqName: "BPMN2.0::StartEvent" });
    assert.deepEqual(parseStereotype("trace"), { short: "trace", fqName: null });
    assert.throws(() => parseStereotype("::X"));
    assert.throws(() => parseStereotype("  "));
  });

  it("writes the short name and upserts the t_xref FQName row", () => {
    const st = stereotypeStatements("element", EL, "BPMN2.0::Lane", { Behavior: "", Partition: 0 }, "{X}");
    assert.equal(st.length, 3);
    assert.deepEqual(st[0]!.params, ["Lane", RAW]);
    assert.equal(st[0]!.counted, true);
    assert.deepEqual(st[1]!.params, ["@STEREO;Name=Lane;FQName=BPMN2.0::Lane;@ENDSTEREO;", RAW]);
    assert.match(st[2]!.sql, /^INSERT INTO t_xref \(XrefID, Name, Type, Visibility, Client, Supplier, Description, Behavior, Partition\)/);
    assert.deepEqual(st[2]!.params, ["{X}", "element property", RAW, "@STEREO;Name=Lane;FQName=BPMN2.0::Lane;@ENDSTEREO;", "", 0, RAW, RAW]);
  });

  it("targets t_connector with 'connector property' for connectors", () => {
    const st = stereotypeStatements("connector", "con_{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", "BPMN2.0::SequenceFlow", {}, "{X}");
    assert.match(st[0]!.sql, /^UPDATE t_connector SET Stereotype/);
    assert.equal(st[2]!.params[1], "connector property");
    assert.match(st[2]!.sql, /EXISTS \(SELECT 1 FROM t_connector/);
  });

  it("refuses odd column names coming back from the schema read", () => {
    assert.throws(() => stereotypeStatements("element", EL, "x", { "a b": 0 }, "{X}"), /column name/);
  });
});

describe("elementPropertyItems", () => {
  const A = "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
  const P = "el_{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}";
  let n = 0;
  const id = () => `{ID-${++n}}`;

  it("makes one item per property", () => {
    const items = elementPropertyItems([{ elementGuid: A, stereotype: "BPMN2.0::Lane", parentElementGuid: P, classifierGuid: null }], {}, id);
    assert.deepEqual(items.map(i => i.key), [`${A}:stereotype`, `${A}:parent`, `${A}:classifier`]);
    assert.match(items[1]!.statements[0]!.sql, /SET ParentID = \(SELECT Object_ID FROM t_object WHERE ea_guid = \?\) WHERE ea_guid = \? AND EXISTS/);
    assert.match(items[2]!.statements[0]!.sql, /SET Classifier = 0/);
  });

  it("refuses an element as its own parent", () => {
    assert.throws(() => elementPropertyItems([{ elementGuid: A, parentElementGuid: A }], {}, id), /own parent/);
  });

  it("does nothing for an item with no properties", () => {
    assert.deepEqual(elementPropertyItems([{ elementGuid: A }], {}, id), []);
  });
});

describe("connectorPropertyItems", () => {
  const C = "con_{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}";
  const id = () => "{N}";

  it("retypes Dependency → Abstraction/trace in one update + stereotype upsert", () => {
    const [item, ...rest] = connectorPropertyItems([C, C], { connectorType: "Abstraction", stereotype: "trace" }, {}, id);
    assert.equal(rest.length, 0, "duplicates collapse");
    assert.equal(item!.key, "con_{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}");
    assert.match(item!.statements[0]!.sql, /^UPDATE t_connector SET Connector_Type = \? WHERE ea_guid = \?$/);
    assert.equal(item!.statements.filter(s => s.counted).length, 1);
    assert.equal(item!.statements.length, 4);
  });

  it("sets include SubType and clears the Name", () => {
    const [item] = connectorPropertyItems([C], { subType: "Includes", stereotype: "include", name: "" }, {}, id);
    assert.match(item!.statements[0]!.sql, /SET SubType = \?, Name = \?/);
    assert.deepEqual(item!.statements[0]!.params, ["Includes", "", "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}"]);
  });

  it("clears SubType with NULL", () => {
    const [item] = connectorPropertyItems([C], { subType: null }, {}, id);
    assert.match(item!.statements[0]!.sql, /SET SubType = NULL WHERE/);
  });

  it("refuses unknown types and empty changes", () => {
    assert.throws(() => connectorPropertyItems([C], { connectorType: "Realization" }, {}, id), /not an EA connector type/);
    assert.throws(() => connectorPropertyItems([C], {}, {}, id), /Nothing to change/);
  });

  it("writes the ends: multiplicity, role and aggregation, and clears them with null", () => {
    const [item] = connectorPropertyItems([C], {
      sourceEnd: { multiplicity: "1", role: " order ", aggregation: "composite" },
      targetEnd: { multiplicity: "0..*", role: null, aggregation: "none" },
    }, {}, id);
    assert.equal(item!.statements[0]!.sql,
      "UPDATE t_connector SET SourceCard = ?, SourceRole = ?, SourceIsAggregate = ?, DestCard = ?, DestRole = NULL, DestIsAggregate = ? WHERE ea_guid = ?");
    assert.deepEqual(item!.statements[0]!.params, ["1", "order", 2, "0..*", 0, "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}"]);
    const [shared] = connectorPropertyItems([C], { targetEnd: { aggregation: "shared", multiplicity: "" } }, {}, id);
    assert.match(shared!.statements[0]!.sql, /SET DestCard = NULL, DestIsAggregate = \? WHERE/);
    assert.throws(() => connectorPropertyItems([C], { sourceEnd: { multiplicity: "x".repeat(51) } }, {}, id), /at most 50/);
    assert.throws(() => connectorPropertyItems([C], { sourceEnd: { aggregation: "strong" as never } }, {}, id), /none, shared or composite/);
  });
});

describe("diagramPropertyItems", () => {
  const DG = "dg_{11111111-1111-1111-1111-111111111111}";
  const EL = "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";

  it("retypes and nests (ParentID + Package_ID from the element)", () => {
    const items = diagramPropertyItems(DG, { diagramType: "Analysis", parentElementGuid: EL });
    assert.deepEqual(items.map(i => i.key), ["diagramType", "parent"]);
    assert.match(items[1]!.statements[0]!.sql, /SET ParentID = \(SELECT Object_ID FROM t_object WHERE ea_guid = \?\), Package_ID = \(SELECT Package_ID/);
    assert.match(items[1]!.statements[0]!.sql, /AND EXISTS/);
  });

  it("un-nests with null", () => {
    const [item] = diagramPropertyItems(DG, { parentElementGuid: null });
    assert.match(item!.statements[0]!.sql, /SET ParentID = 0/);
  });

  it("refuses unknown types and empty changes", () => {
    assert.throws(() => diagramPropertyItems(DG, { diagramType: "Class" }), /not an EA diagram type/);
    assert.throws(() => diagramPropertyItems(DG, {}), /Nothing to change/);
  });
});

describe("use-case scenarios", () => {
  const UC = "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
  let n = 0;
  const gid = () => `{G${++n}}`;

  it("builds EA's step XML with levels, triggers and escaping", () => {
    const xml = scenarioXml([{ text: "Klikne na <Uložiť> & \"potvrdí\"", actor: true }, { text: "Uloží", actor: false }, { text: "  ", actor: true }], () => "{X}");
    assert.equal(xml,
      '<path>\n' +
      '\t<step name="Klikne na &lt;Uložiť&gt; &amp; &quot;potvrdí&quot;" guid="{X}" level="1" uses="" useslist="" result="" state="" trigger="1" link=""/>\n' +
      '\t<step name="Uloží" guid="{X}" level="2" uses="" useslist="" result="" state="" trigger="0" link=""/>\n' +
      '</path>');
  });

  it("keeps line breaks and tabs in a step as character references", () => {
    assert.match(scenarioXml([{ text: "Riadok 1\r\nRiadok\t2", actor: true }], () => "{X}"), /name="Riadok 1&#xD;&#xA;Riadok&#x9;2"/);
  });

  it("deletes then inserts each scenario, counting the first insert", () => {
    const [item] = useCaseScenarioItems([{ elementGuid: UC, scenarios: [
      { name: "Basic Path", type: "Basic Path", steps: [{ text: "a", actor: true }] },
      { name: "Chyba", type: "Alternate", steps: [{ text: "b", actor: false }] },
    ] }], gid);
    assert.equal(item!.statements.length, 3);
    assert.match(item!.statements[0]!.sql, /^DELETE FROM t_objectscenarios WHERE Object_ID = \(SELECT/);
    assert.equal(item!.statements[1]!.counted, true);
    assert.equal(item!.statements[2]!.counted, undefined);
    // EValue keeps the order: EA lists by it, a million apart.
    assert.deepEqual(item!.statements[1]!.params.slice(0, 4), ["Basic Path", "Basic Path", 0, ""]);
    assert.deepEqual(item!.statements[2]!.params.slice(0, 4), ["Chyba", "Alternate", 1_000_000, ""]);
  });

  it("an empty list clears and is counted on the element itself; bad types are refused", () => {
    const [item] = useCaseScenarioItems([{ elementGuid: UC, scenarios: [] }], gid);
    assert.equal(item!.statements.length, 2);
    assert.match(item!.statements[0]!.sql, /^DELETE FROM t_objectscenarios/);
    assert.equal(item!.statements[0]!.counted, undefined);
    // nothing to clear must still report an existing use case as applied, not "notFound"
    assert.match(item!.statements[1]!.sql, /^UPDATE t_object SET ea_guid = ea_guid WHERE ea_guid = \?$/);
    assert.equal(item!.statements[1]!.counted, true);
    assert.throws(() => useCaseScenarioItems([{ elementGuid: UC, scenarios: [{ name: "x", type: "Main", steps: [] }] }], gid), /scenario type/);
  });
});
