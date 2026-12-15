import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseResponseDocument, summarizeItemsFromResponse } from "../ea-oslc.js";

const config = {} as any;
const summarize = (data: string) => summarizeItemsFromResponse({ url: "https://pcs.example/x", status: 200, data } as any, config);

const NS = 'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#" ' +
  'xmlns:dcterms="http://purl.org/dc/terms/" xmlns:foaf="http://xmlns.com/foaf/0.1/" xmlns:ss="http://www.sparxsystems.com.au/oslc_am#"';
const EL = "{7287D458-49E0-4cf4-8B45-8C2A284F73A7}";

// Shapes measured live on PCS 6.1.
describe("summarizeItemsFromResponse — feature collections", () => {
  it("drops the collection row and surfaces a tagged value's value", () => {
    const items = summarize(`<rdf:RDF ${NS}><ss:taggedvalues rdf:about="http://h/DemoModel/oslc/am/taggedvalues/el_${EL}/"><rdfs:member>` +
      `<ss:taggedvalue rdf:about="http://h/DemoModel/oslc/am/taggedvalue/tv_{C367123A-7C1A-43d5-9A60-31622254AF84}/">` +
      `<dcterms:title>Zdroj</dcterms:title><dcterms:identifier>tv_{C367123A-7C1A-43d5-9A60-31622254AF84}</dcterms:identifier>` +
      `<ss:value>MCP fulltest</ss:value><ss:resourceidentifier>el_${EL}</ss:resourceidentifier><ss:type>Type=String;</ss:type>` +
      `</ss:taggedvalue></rdfs:member></ss:taggedvalues></rdf:RDF>`);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.title, "Zdroj");
    assert.equal(items[0]!.fields?.value, "MCP fulltest");
    assert.equal(items[0]!.fields?.type, "Type=String;");
  });

  it("keeps an allocation whose identifier embeds the parent element's GUID", () => {
    const id = `ra_${EL}_Business%20Analyst_Analytik`;
    const items = summarize(`<rdf:RDF ${NS}><ss:resourceallocations rdf:about="http://h/DemoModel/oslc/am/resourceallocations/el_${EL}/"><rdfs:member>` +
      `<ss:resourceallocation rdf:about="http://h/DemoModel/oslc/am/resourceallocation/${id}/">` +
      `<ss:resourcename><foaf:Person><foaf:name>Analytik</foaf:name></foaf:Person></ss:resourcename>` +
      `<ss:role>Business Analyst</ss:role><ss:percentagecomplete>25</ss:percentagecomplete>` +
      `<dcterms:identifier>${id}</dcterms:identifier><ss:resourceidentifier>el_${EL}</ss:resourceidentifier>` +
      `</ss:resourceallocation></rdfs:member></ss:resourceallocations></rdf:RDF>`);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.guid, id);
    assert.equal(items[0]!.fields?.resourcename, "Analytik");
    assert.equal(items[0]!.fields?.role, "Business Analyst");
  });

  it("lists a discussion and its reply, without the collections", () => {
    const items = summarize(`<rdf:RDF ${NS}><ss:discussions rdf:about="http://h/DemoModel/oslc/am/discussions/el_${EL}/"><rdfs:member>` +
      `<ss:discussion rdf:about="http://h/DemoModel/oslc/am/discussion/dr_{8846F575-F21C-4cd4-9087-C23AF623CFBB}/">` +
      `<dcterms:description>Otázka</dcterms:description><dcterms:identifier>dr_{8846F575-F21C-4cd4-9087-C23AF623CFBB}</dcterms:identifier>` +
      `<dcterms:creator><foaf:Person><foaf:name>svc</foaf:name></foaf:Person></dcterms:creator><ss:status>Open</ss:status>` +
      `<ss:replies><rdf:Description rdf:about="http://h/DemoModel/oslc/am/replies/dr_{8846F575-F21C-4cd4-9087-C23AF623CFBB}/"><rdfs:member>` +
      `<ss:reply rdf:about="http://h/DemoModel/oslc/am/reply/dr_{43156E09-2169-4fca-8B93-70E3D8B61AC3}/"><dcterms:description>Odpoveď</dcterms:description>` +
      `<dcterms:identifier>dr_{43156E09-2169-4fca-8B93-70E3D8B61AC3}</dcterms:identifier>` +
      `<ss:discussionidentifier>dr_{8846F575-F21C-4cd4-9087-C23AF623CFBB}</ss:discussionidentifier></ss:reply>` +
      `</rdfs:member></rdf:Description></ss:replies></ss:discussion></rdfs:member></ss:discussions></rdf:RDF>`);
    assert.deepEqual(items.map(i => i.description), ["Otázka", "Odpoveď"]);
    assert.equal(items[0]!.fields?.status, "Open");
    assert.equal(items[1]!.fields?.discussionidentifier, "dr_{8846F575-F21C-4cd4-9087-C23AF623CFBB}");
  });

  it("gives plain elements no fields", () => {
    const items = summarize(`<rdf:RDF ${NS}><rdf:Description rdf:about="http://h/qc"><rdfs:member>` +
      `<oslc_am:Resource xmlns:oslc_am="http://open-services.net/ns/am#" rdf:about="http://h/DemoModel/oslc/am/resource/el_${EL}/">` +
      `<dcterms:title>Žiadosť</dcterms:title><dcterms:identifier>el_${EL}</dcterms:identifier><ss:status>Proposed</ss:status>` +
      `</oslc_am:Resource></rdfs:member></rdf:Description></rdf:RDF>`);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.fields, undefined);
  });
});

describe("summarizeItemsFromResponse — large and unreadable responses", () => {
  const member = (n: number, description: string) =>
    `<rdfs:member><oslc_am:Resource xmlns:oslc_am="http://open-services.net/ns/am#" rdf:about="http://h/DemoModel/oslc/am/resource/el_{${String(n).padStart(8, "0")}-0000-0000-0000-000000000000}/">` +
    `<dcterms:title>Prvok ${n}</dcterms:title><dcterms:identifier>el_{${String(n).padStart(8, "0")}-0000-0000-0000-000000000000}</dcterms:identifier>` +
    `<dcterms:description>${description}</dcterms:description></oslc_am:Resource></rdfs:member>`;
  const list = (members: string) => `<rdf:RDF ${NS}><rdf:Description rdf:about="http://h/qc">${members}</rdf:Description></rdf:RDF>`;

  it("reads a response with thousands of &lt; and &gt;, which used to stop at 1,000 and come back empty", () => {
    // EA keeps notes as HTML: 1,200 elements × 4 entities = 4,800 entities in one document.
    const items = summarize(list(Array.from({ length: 1200 }, (_, n) => member(n, "&lt;b&gt;Pozn&amp;aacute;mka&lt;/b&gt;")).join("")));
    assert.equal(items.length, 1200);
    assert.equal(items[1199]!.description, "<b>Pozn&aacute;mka</b>", "decoded once: &amp;aacute; stays &aacute;");
  });

  it("fails on markup it cannot read instead of answering with no items", () => {
    assert.throws(() => summarize(list(member(1, "ok")).replace("</rdf:RDF>", "")), /PCS response \(HTTP 200\) could not be read: the response is not readable XML/);
    assert.throws(() => summarize("<html><body><h1>Server Error</h1><p>oops</body></html>"), /could not be read/);
  });

  it("refuses a DOCTYPE rather than expanding its entities", () => {
    const bomb = `<!DOCTYPE rdf:RDF [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>` + list(member(1, "&b;"));
    assert.throws(() => summarize(bomb), /DOCTYPE or ENTITY declaration/);
  });

  it("still passes a body that is not markup through, and an empty list stays empty", () => {
    assert.equal(parseResponseDocument("Created"), "Created");
    assert.deepEqual(summarize(list("")), []);
  });
});
