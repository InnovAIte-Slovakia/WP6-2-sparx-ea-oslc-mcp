import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  diffOslcApi, OslcApiSnapshot, oslcRelativePath, parseServiceProvider, parseShape, withoutModelData,
} from "../oslc-api.js";

// Trimmed from what PCS 6.1.168 actually publishes.
const SP = `<rdf:RDF><oslc:ServiceProvider rdf:about="http://localhost:8005/DemoModel/oslc/am/sp/">
  <dcterms:publisher><oslc:Publisher>
    <ss:version>6.1.168.3080</ss:version>
    <ss:modelrepository>Microsoft SQL Server</ss:modelrepository>
    <ss:proversion>6.1.168</ss:proversion>
  </oslc:Publisher></dcterms:publisher>
  <oslc:creationFactory><oslc:CreationFactory>
    <dcterms:title>Creation Factory for Enterprise Architect Package/Element</dcterms:title>
    <oslc:creation rdf:resource="http://localhost:8005/DemoModel/oslc/am/cf/resource/"/>
    <oslc:resourceShape rdf:resource="http://localhost:8005/DemoModel/oslc/am/rs/cfresource/"/>
    <oslc:resourceShape rdf:resource="http://localhost:8005/DemoModel/oslc/am/rs/cfprofileresource/"/>
  </oslc:CreationFactory></oslc:creationFactory>
  <oslc:queryCapability><oslc:QueryCapability>
    <dcterms:title>Resource Query</dcterms:title>
    <oslc:queryBase rdf:resource="http://localhost:8005/DemoModel/oslc/am/qc/"/>
    <oslc:resourceShape rdf:resource="http://localhost:8005/DemoModel/oslc/am/rs/resource/"/>
  </oslc:QueryCapability></oslc:queryCapability>
</oslc:ServiceProvider></rdf:RDF>`;

const SHAPE = `<rdf:RDF><oslc:ResourceShape rdf:about="http://localhost:8005/DemoModel/oslc/am/rs/cfresource/">
  <dcterms:title>Shape describing an Enterprise Architect Package/Element/Diagram</dcterms:title>
  <oslc:describes rdf:resource="http://open-services.net/ns/am#Resource"/>
  <oslc:property><oslc:Property>
    <oslc:name>type</oslc:name>
    <dcterms:description>Type of the Enterprise Architect Resource</dcterms:description>
    <oslc:occurs rdf:resource="http://open-services.net/ns/core#Exactly-one"/>
    <oslc:valueType rdf:resource="http://www.w3.org/2001/XMLSchema#string"/>
    <oslc:maxSize>255</oslc:maxSize>
    <oslc:allowedValues><oslc:AllowedValues>
      <dcterms:description>Types of Enterprise Architect Element</dcterms:description>
      <oslc:allowedValue>Class</oslc:allowedValue><oslc:allowedValue>Actor</oslc:allowedValue></oslc:AllowedValues>
    </oslc:allowedValues>
    <oslc:allowedValues><oslc:AllowedValues>
      <dcterms:description>Types of Enterprise Architect Diagram</dcterms:description>
      <oslc:allowedValue>Logical</oslc:allowedValue><oslc:allowedValue>Use Case</oslc:allowedValue></oslc:AllowedValues>
    </oslc:allowedValues>
  </oslc:Property></oslc:property>
  <oslc:property><oslc:Property>
    <oslc:name>stereotype</oslc:name>
    <oslc:occurs rdf:resource="http://open-services.net/ns/core#Zero-or-many"/>
    <oslc:valueType rdf:resource="http://open-services.net/ns/core#LocalResource"/>
    <oslc:valueShape rdf:resource="http://localhost:8005/DemoModel/oslc/am/rs/cfstereotypename/"/>
    <oslc:readOnly>true</oslc:readOnly>
  </oslc:Property></oslc:property>
  <oslc:property><oslc:Property>
    <oslc:name>runby</oslc:name>
    <oslc:occurs rdf:resource="http://open-services.net/ns/core#Exactly-one"/>
    <oslc:range rdf:resource="http://xmlns.com/foaf/0.1/Person"/>
    <oslc:allowedValue>Jane Doe</oslc:allowedValue><oslc:allowedValue>John Roe</oslc:allowedValue>
  </oslc:Property></oslc:property>
</oslc:ResourceShape></rdf:RDF>`;

function snapshot(shapeXml = SHAPE, version = "6.1.168"): OslcApiSnapshot {
  return {
    product: "Sparx EA Pro Cloud Server (OSLC)",
    version,
    capabilities: parseServiceProvider(SP).capabilities,
    shapes: { cfresource: withoutModelData(parseShape("cfresource", shapeXml)) },
  };
}

describe("parseServiceProvider", () => {
  it("reads factories and queries with model-relative paths and their shapes", () => {
    const sp = parseServiceProvider(SP);
    assert.equal(sp.version, "6.1.168");
    assert.equal(sp.repository, "Microsoft SQL Server");
    assert.deepEqual(sp.capabilities, [
      { kind: "creation", title: "Creation Factory for Enterprise Architect Package/Element", path: "cf/resource/", shapes: ["cfresource", "cfprofileresource"] },
      { kind: "query", title: "Resource Query", path: "qc/", shapes: ["resource"] },
    ]);
  });

  it("strips host and model from a path", () => {
    assert.equal(oslcRelativePath("http://localhost:8005/DemoModel/oslc/am/rs/cftest/"), "rs/cftest/");
  });
});

describe("parseShape", () => {
  const shape = parseShape("cfresource", SHAPE);
  const prop = (name: string) => shape.properties.find(p => p.name === name)!;

  it("reads the shape head", () => {
    assert.equal(shape.title, "Shape describing an Enterprise Architect Package/Element/Diagram");
    assert.equal(shape.describes, "Resource");
  });

  it("keeps the property's own description, not an allowed-value set's", () => {
    assert.equal(prop("type").description, "Type of the Enterprise Architect Resource");
  });

  it("derives required, read-only, size and nested shape", () => {
    assert.equal(prop("type").required, true);
    assert.equal(prop("type").maxSize, 255);
    assert.equal(prop("stereotype").required, false);
    assert.equal(prop("stereotype").readOnly, true);
    assert.equal(prop("stereotype").valueShape, "cfstereotypename");
  });

  it("keeps grouped allowed values as sets and as a flat union", () => {
    assert.deepEqual(prop("type").allowedValues, ["Class", "Actor", "Logical", "Use Case"]);
    assert.deepEqual(prop("type").allowedValueSets?.map(s => s.label), [
      "Types of Enterprise Architect Element", "Types of Enterprise Architect Diagram",
    ]);
  });
});

describe("withoutModelData", () => {
  it("drops user names from Person-ranged properties and says so", () => {
    const runby = withoutModelData(parseShape("cfresource", SHAPE)).properties.find(p => p.name === "runby")!;
    assert.equal(runby.allowedValues, undefined);
    assert.equal(runby.allowedValuesFrom, "model users");
    assert.equal(runby.range, "Person");
  });
});

describe("diffOslcApi", () => {
  it("reports a first snapshot as such", () => {
    assert.equal(diffOslcApi(null, snapshot())[0]?.where, "snapshot");
  });

  it("finds nothing between identical snapshots", () => {
    assert.deepEqual(diffOslcApi(snapshot(), snapshot()), []);
  });

  it("reports version, a new property, a flag change and a new value in its own group", () => {
    const changed = SHAPE
      .replace("<oslc:allowedValue>Use Case</oslc:allowedValue>", "<oslc:allowedValue>Use Case</oslc:allowedValue><oslc:allowedValue>Timing</oslc:allowedValue>")
      .replace("<oslc:readOnly>true</oslc:readOnly>", "")
      .replace("</oslc:ResourceShape>", `<oslc:property><oslc:Property><oslc:name>alias</oslc:name>
        <oslc:occurs rdf:resource="http://open-services.net/ns/core#Zero-or-one"/></oslc:Property></oslc:property></oslc:ResourceShape>`);
    const changes = diffOslcApi(snapshot(), snapshot(changed, "6.2.0"));
    const lines = changes.map(c => `${c.kind} ${c.where}: ${c.detail}`);
    assert.deepEqual(lines, [
      "changed version: 6.1.168 -> 6.2.0",
      "added cfresource.type: allowed values (Types of Enterprise Architect Diagram) +1: Timing",
      "changed cfresource.stereotype: readOnly: true -> false",
      "added cfresource.alias: optional",
    ]);
  });

  it("reports a shape that disappeared", () => {
    const before = snapshot();
    before.shapes.cftest = { name: "cftest", properties: [] };
    const changes = diffOslcApi(before, snapshot());
    assert.deepEqual(changes, [{ kind: "removed", where: "shape cftest", detail: "shape no longer published" }]);
  });
});
