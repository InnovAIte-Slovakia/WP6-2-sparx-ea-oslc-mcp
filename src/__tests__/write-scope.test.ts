/**
 * The write scope against a repository stubbed as two packages side by side: TO-BE, with a
 * sub-package, and AS-IS. The scope names TO-BE; a write passes only when what it writes lies there.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseWriteScope, scopeRef, writeScopeDenial, WRITE_TARGETS, type ScopeRef, type ScopeResolver } from "../write-scope.js";

const g = (n: number) => `{${String(n).padStart(8, "0")}-0000-0000-0000-000000000000}`;
const TO_BE = 10, TO_BE_SUB = 11, AS_IS = 20;
// What the repository knows: each GUID (or numeric diagram id) and the package it lies in.
const packageOf: Record<string, number> = {
  [g(10)]: TO_BE, [g(11)]: TO_BE_SUB, [g(20)]: AS_IS,
  [g(101)]: TO_BE, [g(111)]: TO_BE_SUB, [g(201)]: AS_IS,     // elements
  [g(102)]: TO_BE, [g(202)]: AS_IS,                         // diagrams
  [g(103)]: TO_BE, [g(203)]: AS_IS,                         // connectors (their source's package)
  "diagram:12": TO_BE, "diagram:22": AS_IS,
};
const names: Record<number, string> = { [TO_BE]: "TO-BE", [TO_BE_SUB]: "TO-BE/Detail", [AS_IS]: "AS-IS" };
const subtrees: Record<string, number[]> = { [g(10)]: [TO_BE, TO_BE_SUB], [g(20)]: [AS_IS] };

function resolver(): ScopeResolver & { asked: ScopeRef[] } {
  const asked: ScopeRef[] = [];
  return {
    asked,
    async packagesOf(refs) {
      asked.push(...refs);
      return refs.map(r => {
        const pid = packageOf[r.kind === "diagramId" ? `diagram:${r.id}` : r.guid];
        return pid === undefined ? null : { packageId: pid, packageName: names[pid]! };
      });
    },
    async packagesWithin(ids, roots) {
      const inside = new Set(roots.flatMap(r => subtrees[r] ?? []));
      return new Set(ids.filter(id => inside.has(id)));
    },
  };
}

const scope = parseWriteScope(`pk_${g(10)}`, "test");
const denial = (tool: string, args: unknown, r: ScopeResolver | null = resolver()) => writeScopeDenial(tool, args, scope, r);

describe("write scope", () => {
  it("lets a write into the scope root or a package under it through, and refuses one outside", async () => {
    assert.equal(await denial("ea_create_element", { parentResourceIdentifier: `pk_${g(10)}`, name: "X" }), null);
    assert.equal(await denial("ea_create_element", { parentResourceIdentifier: `pk_${g(11)}`, name: "X" }), null);
    assert.equal(await denial("ea_create_attribute", { elementResourceIdentifier: `el_${g(111)}` }), null);
    const refused = await denial("ea_create_element", { parentResourceIdentifier: `pk_${g(20)}`, name: "X" });
    assert.match(refused!, /would change "AS-IS", outside the write scope.*Nothing was written/);
  });

  it("changes nothing without a scope", async () => {
    assert.equal(await writeScopeDenial("ea_create_element", { parentResourceIdentifier: `pk_${g(20)}` }, undefined, null), null);
    assert.equal(await writeScopeDenial("some_future_tool", {}, undefined, null), null);
  });

  it("judges a change by where the changed thing lies, not by what else the call names", async () => {
    // An AS-IS element given a TO-BE parent is still an AS-IS element.
    assert.match((await denial("ea_db_set_element_properties",
      { items: [{ elementGuid: `el_${g(201)}`, parentElementGuid: `el_${g(101)}` }] }))!, /AS-IS/);
    assert.match((await denial("ea_update_resource", { updatePath: `/DemoModel/oslc/am/resource/el_${g(201)}/` }))!, /AS-IS/);
    assert.match((await denial("ea_delete_resource", { path: `resource/dg_${g(202)}/` }))!, /AS-IS/);
    // Placing an AS-IS element on a TO-BE diagram writes the diagram only.
    assert.equal(await denial("ea_add_elements_to_diagram", { diagramGuid: `dg_${g(102)}`, items: [{ elementGuid: `el_${g(201)}` }] }), null);
    // A relationship belongs to its source: TO-BE may point at AS-IS, not the other way round.
    assert.equal(await denial("ea_create_connector", { sourceResourceIdentifier: `el_${g(101)}`, targetResourceIdentifier: `el_${g(201)}` }), null);
    assert.match((await denial("ea_create_connector", { sourceResourceIdentifier: `el_${g(201)}`, targetResourceIdentifier: `el_${g(101)}` }))!, /AS-IS/);
    assert.match((await denial("ea_db_set_connector_properties", { connectorGuids: [`con_${g(103)}`, `con_${g(203)}`] }))!, /AS-IS/);
  });

  it("judges ea_update_resource by the resource its body names, as its documented form posts to pu/resource/", async () => {
    const pu = "/DemoModel/oslc/am/pu/resource/";
    const body = (id: string, parentId?: string) => `<rdf:RDF><oslc_am:Resource><dcterms:identifier>${id}</dcterms:identifier>` +
      (parentId ? `<ss:parentresourceidentifier>${parentId}</ss:parentresourceidentifier>` : "") +
      `<dcterms:title>X</dcterms:title><ss:useridentifier>{{useridentifier}}</ss:useridentifier></oslc_am:Resource></rdf:RDF>`;
    assert.equal(await denial("ea_update_resource", { updatePath: pu, body: body(`el_${g(101)}`) }), null);
    assert.match((await denial("ea_update_resource", { updatePath: pu, body: body(`el_${g(201)}`) }))!, /AS-IS/);
    // moving a TO-BE element into AS-IS writes AS-IS too
    assert.match((await denial("ea_update_resource", { updatePath: pu, body: body(`el_${g(101)}`, `pk_${g(20)}`) }))!, /AS-IS/);
    assert.equal(await denial("ea_update_resource", { updatePath: pu, body: body(`el_${g(101)}`, `pk_${g(11)}`) }), null);
    assert.match((await denial("ea_update_resource", { updatePath: pu, body: "<rdf:RDF/>" }))!, /not an EA identifier/);
  });

  it("reads numeric diagram ids and diagram-object ids", async () => {
    assert.equal(await denial("auto_layout_diagram", { diagramId: 12 }), null);
    assert.match((await denial("auto_layout_diagram", { diagramId: "22" }))!, /AS-IS/);
    assert.match((await denial("ea_db_move_diagram_object", { diagramObjectId: "do_22_5", left: 0, top: 0 }))!, /AS-IS/);
  });

  it("refuses what it cannot place: no db toolset, an unknown identifier, a path without one, an unknown tool", async () => {
    assert.match((await denial("ea_create_element", { parentResourceIdentifier: `pk_${g(10)}` }, null))!, /without the db toolset/);
    assert.match((await denial("ea_create_element", { parentResourceIdentifier: `pk_${g(99)}` }))!, /not in this repository/);
    assert.match((await denial("ea_update_resource", { updatePath: "/DemoModel/oslc/am/resource/whatever/" }))!, /not an EA identifier/);
    assert.match((await denial("ea_create_element", { name: "no parent" }))!, /could not tell what this call writes/);
    assert.match((await denial("brand_new_write_tool", {}))!, /no write-scope rule/);
    assert.match((await denial("ea_create_resource", { body: "<rdf/>" }))!, /raw RDF/);
    assert.match((await denial("ea_db_create_model_root", { name: "X" }))!, /outside every write scope/);
  });

  it("lets ea_raw_request GET through and refuses its other methods", async () => {
    assert.equal(await denial("ea_raw_request", { method: "GET", path: "/DemoModel/oslc/am/sp/" }), null);
    assert.match((await denial("ea_raw_request", { method: "POST", path: `/DemoModel/oslc/am/cf/resource/` }))!, /other than GET/);
  });

  it("exempts what does not write the EA model, and refuses everything under an unreadable scope", async () => {
    const r = resolver();
    assert.equal(await writeScopeDenial("ea_rules_upsert", { ruleCode: "X" }, scope, r), null);
    assert.equal(await writeScopeDenial("invalidate_cache", {}, scope, r), null);
    assert.deepEqual(r.asked, []);
    const unreadable = parseWriteScope("TO-BE", "X-EA-Write-Scope");
    assert.match((await writeScopeDenial("ea_create_element", { parentResourceIdentifier: `pk_${g(10)}` }, unreadable, resolver()))!,
      /X-EA-Write-Scope: TO-BE is not a pk_\{GUID\}.*Every write is refused/);
  });

  it("finds the identifier in a bare value, a path or a URL", () => {
    assert.deepEqual(scopeRef({ identifier: `el_${g(1)}` }), { kind: "el", guid: g(1) });
    assert.deepEqual(scopeRef({ identifier: `https://pcs/DemoModel/oslc/am/resource/dg_${g(2).toLowerCase()}/` }), { kind: "dg", guid: g(2) });
    assert.deepEqual(scopeRef({ identifier: `resource/con_%7B${g(3).slice(1, -1)}%7D/` }), { kind: "con", guid: g(3) });
    assert.equal(scopeRef({ identifier: "DemoModel" }), null);
    assert.ok(Object.keys(WRITE_TARGETS).length > 30);
  });
});
