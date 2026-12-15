/**
 * Reading use-case scenarios back: what ea_db_set_use_case_scenarios writes must read back the
 * same, and a scenario EA itself wrote (extensions, context, CRLF) must read as EA shows it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EaDbClient } from "../db-client.js";
import { useCaseScenarioItems, type ScenarioInput } from "../db-writes.js";
import { decodeXmlEntities, parseScenarioXml, toUseCaseScenario } from "../use-case-scenarios.js";

const UC = "el_{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";

/** The INSERTs of a write as the t_objectscenarios rows they leave behind, stored in reverse to show the order is read, not kept. */
function rowsWritten(scenarios: ScenarioInput[]): Array<Record<string, string | null>> {
  let n = 0;
  const [item] = useCaseScenarioItems([{ elementGuid: UC, scenarios }], () => `{G${++n}}`);
  return item!.statements.filter(s => s.sql.startsWith("INSERT")).map(s => {
    const [Scenario, ScenarioType, EValue, Notes, XMLContent, ea_guid] = s.params as [string, string, number, string, string, string];
    return { Object_ID: "7", Scenario, ScenarioType, EValue: `${EValue}.0`, Notes, XMLContent, ea_guid };
  }).reverse();
}

function stubbed(scenarioRows: Array<Record<string, string | null>>) {
  const db = new EaDbClient({ server: "sql", port: 1433, database: "EA_TEST", trustServerCertificate: true, connectTimeoutMs: 1000, requestTimeoutMs: 1000 });
  const calls: Array<{ query: string; params: unknown[] }> = [];
  (db as any).runQuery = async (query: string, params: unknown[] = []) => {
    calls.push({ query, params });
    const rows = /FROM t_objectscenarios/.test(query)
      // the database sorts: by EValue, then the basic path first
      ? [...scenarioRows].sort((a, b) => Number(a.EValue) - Number(b.EValue))
      : [{ Object_ID: "7", ea_guid: "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}", Name: "Vydanie karty", Object_Type: "UseCase" }];
    return { rows, columns: [], rowsAffected: 0 };
  };
  return { db, calls };
}

describe("use-case scenarios read back", () => {
  it("reads back what ea_db_set_use_case_scenarios writes: names, types, notes, order, steps", async () => {
    const written: ScenarioInput[] = [
      { name: "Basic Path", type: "Basic Path", notes: "Hlavný tok", steps: [
        { text: "Recepčný vyhľadá návštevníka podľa <ID> & mena \"Novák\"", actor: true },
        { text: "Systém zobrazí záznam\r\nso stavom karty", actor: false },
      ] },
      { name: "Nový návštevník", type: "Alternate", steps: [{ text: "Systém ponúkne formulár", actor: false }] },
      { name: "Karta nie je voľná", type: "Exception", steps: [] },
    ];
    const { db, calls } = stubbed(rowsWritten(written));
    const [uc] = await db.getUseCaseScenarios([UC, UC]);
    assert.equal(calls[0]!.params.length, 1, "duplicates collapse");
    assert.match(calls[1]!.query, /ORDER BY s\.Object_ID, s\.EValue,/);
    assert.equal(uc!.elementGuid, UC);
    assert.deepEqual(uc!.scenarios.map(s => ({
      name: s.name, type: s.type, notes: s.notes || undefined,
      steps: s.steps.map(st => ({ text: st.text, actor: st.actor })),
    })), written.map(w => ({ ...w, notes: w.notes })));
    assert.deepEqual(uc!.scenarios.map(s => s.order), [0, 1_000_000, 2_000_000]);
    assert.deepEqual(uc!.scenarios[0]!.steps.map(s => s.level), [1, 2]);
    assert.ok(uc!.scenarios.every(s => /^\{G\d+\}$/.test(s.guid)));
  });

  it("reads an EA-written scenario: CRLF, an extension to an alternate and the context", () => {
    const xml = '<path>\r\n\t<step name="Pracovník recepcie skontroluje prítomnosť." guid="{S1}" level="1" uses="" useslist="" result="" state="" trigger="1" link="">\r\n' +
      '\t\t<extension level="1a" guid="{ALT1}" join="End"/>\r\n\t</step>\r\n' +
      '\t<step name="Systém poskytne výsledok." guid="{S2}" level="2" uses="" useslist="" result="" state="" trigger="0" link="">\r\n' +
      '\t\t<extension level="2a" guid="{ALT2}" join="{S5}"/>\r\n\t</step>\r\n' +
      '\t<context>\r\n\t\t<item oldname="Actor5" guid="{ACTOR}"/>\r\n\t\t<item oldname="FREQ_0016 - Systém umožní" guid="{REQ}"/>\r\n\t</context>\r\n</path>';
    const { steps, context } = parseScenarioXml(xml);
    assert.deepEqual(steps.map(s => [s.level, s.text, s.actor, s.guid]), [
      [1, "Pracovník recepcie skontroluje prítomnosť.", true, "{S1}"],
      [2, "Systém poskytne výsledok.", false, "{S2}"],
    ]);
    assert.deepEqual(steps[0]!.extensions, [{ level: "1a", guid: "{ALT1}", join: "End" }]);
    assert.deepEqual(steps[1]!.extensions, [{ level: "2a", guid: "{ALT2}", join: "{S5}" }]);
    assert.deepEqual(steps[0]!.attributes, {
      name: "Pracovník recepcie skontroluje prítomnosť.", guid: "{S1}", level: "1", uses: "", useslist: "",
      result: "", state: "", trigger: "1", link: "",
    });
    assert.deepEqual(context, [{ guid: "{ACTOR}", name: "Actor5" }, { guid: "{REQ}", name: "FREQ_0016 - Systém umožní" }]);
  });

  it("refuses a DOCTYPE instead of expanding its entities, and reports it on the scenario", () => {
    const evil = '<!DOCTYPE path [<!ENTITY x "BOOM">]><path><step name="&x;" level="1" trigger="1"/></path>';
    assert.throws(() => parseScenarioXml(evil), /DOCTYPE/);
    const s = toUseCaseScenario({ ea_guid: "{S}", Scenario: "x", ScenarioType: "Basic Path", EValue: "0.0", Notes: null, XMLContent: evil });
    assert.deepEqual([s.steps, s.context], [[], []]);
    assert.match(s.xmlError!, /DOCTYPE/);
    assert.match(toUseCaseScenario({ ea_guid: "{S}", XMLContent: "<other/>" } as any).xmlError!, /no <path>/);
  });

  it("decodes the predefined entities and character references once, and nothing else", () => {
    assert.equal(decodeXmlEntities("&lt;a&gt; &amp;lt; &quot;&apos; &#233;&#xE9; &nbsp; &#xD;&#xA;"), "<a> &lt; \"' éé &nbsp; \r\n");
  });

  it("gives an element without scenarios an empty list and leaves an unknown one out", async () => {
    const { db } = stubbed([]);
    const found = await db.getUseCaseScenarios([UC]);
    assert.deepEqual(found, [{ elementGuid: UC, name: "Vydanie karty", type: "UseCase", scenarios: [] }]);
    assert.deepEqual(parseScenarioXml(null), { steps: [], context: [] });
    assert.deepEqual(parseScenarioXml("<path>\n</path>"), { steps: [], context: [] });
  });
});
