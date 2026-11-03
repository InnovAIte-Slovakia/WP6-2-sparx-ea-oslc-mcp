/**
 * The platform catalogue as the seed files give it, and how a create resolves a stereotype
 * against it. The snapshot is the PCS's own declaration (rules-seed/platform/oslc-api.json), so
 * these tests read it rather than restating it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { OslcApiSnapshot } from "../oslc-api.js";
import { catalogFromOslcApi, parseProfileType, resolveCreateType } from "../platform-catalog.js";
import { catalogFromSeed } from "../platform-source.js";

const snapshot: OslcApiSnapshot = JSON.parse(
  readFileSync(new URL("../../rules-seed/platform/oslc-api.json", import.meta.url), "utf8"));
const declared = (shape: string) => snapshot.shapes[shape]!.properties.find(p => p.name === "type")!;
const catalog = catalogFromSeed();

describe("catalogFromSeed", () => {
  it("offers exactly the element and diagram types PCS declares", () => {
    const [elements, diagrams] = declared("cfresource").allowedValueSets!.map(set => set.values);
    assert.deepEqual([...catalog.elementTypes].sort(), [...elements!].sort());
    assert.deepEqual([...catalog.diagramTypes].sort(), [...diagrams!].sort());
  });

  it("offers the declared connector types minus those the platform knows PCS refuses", () => {
    assert.ok(catalog.connectorTypes.includes("Realisation"));
    assert.ok(!catalog.connectorTypes.includes("Abstraction"), "declared, but PCS answers 400");
    assert.ok(declared("cflinktype").allowedValues!.includes("Abstraction"));
  });

  it("offers the connector directions PCS declares, and nothing else", () => {
    const declaredDirections = snapshot.shapes.cflinktype!.properties.find(p => p.name === "direction")!.allowedValues!;
    assert.deepEqual([...catalog.connectorDirections], declaredDirections);
    assert.ok(catalog.connectorDirections.includes("Source -> Destination") && !catalog.connectorDirections.includes("outgoing"));
  });

  it("knows every profile type PCS declares, of each kind, with its base", () => {
    const of = (key: string) => catalog.profileTypes.get(key)?.map(t => `${t.kind}:${t.base}`);
    assert.deepEqual(of("ArchiMate3::ArchiMate_Goal"), ["element:Class"]);
    assert.deepEqual(of("ArchiMate3::Application"), ["diagram:Logical"]);
    assert.deepEqual(of("ArchiMate3::ArchiMate_Serving"), ["connector:Association"]);
    assert.deepEqual(of("BPMN2.0::SequenceFlow"), ["connector:ControlFlow"]);
    const declaredCount = declared("cfprofileresource").allowedValueSets!.reduce((n, s) => n + s.values.length, 0)
      + declared("cfprofilelinktype").allowedValues!.length;
    assert.equal([...catalog.profileTypes.values()].flat().length, declaredCount);
  });
});

describe("parseProfileType", () => {
  it("reads a name with spaces and refuses anything that is not a profile type", () => {
    assert.deepEqual(parseProfileType("BPMN2.0::Business Process(UML::Analysis)", "diagram"),
      { kind: "diagram", profile: "BPMN2.0", name: "Business Process", base: "Analysis",
        pcsType: "BPMN2.0::Business Process(UML::Analysis)" });
    assert.equal(parseProfileType("Association", "connector"), null);
    assert.equal(parseProfileType("ArchiMate3::ArchiMate_Goal", "element"), null);
  });
});

describe("resolveCreateType", () => {
  it("creates a profile element as the profile's type, on its declared base whatever was asked", () => {
    assert.deepEqual(resolveCreateType(catalog, "element", "Interface", "ArchiMate3::ArchiMate_Requirement"), {
      dctermsType: "ArchiMate3::ArchiMate_Requirement(UML::Class)", stereotype: undefined,
      profileType: { kind: "element", profile: "ArchiMate3", name: "ArchiMate_Requirement", base: "Class",
                     pcsType: "ArchiMate3::ArchiMate_Requirement(UML::Class)" } });
  });

  it("prefers the base asked for when a profile type has several", () => {
    const several = [...catalog.profileTypes.entries()].find(([, types]) => types.filter(t => t.kind === "element").length > 1);
    if (!several) return;
    const [key, types] = several;
    const second = types.filter(t => t.kind === "element")[1]!;
    const resolved = resolveCreateType(catalog, "element", second.base, key);
    assert.ok(!("problem" in resolved) && resolved.dctermsType === second.pcsType);
  });

  it("creates a profile relationship and a profile diagram the same way", () => {
    const serving = resolveCreateType(catalog, "connector", "Usage", "ArchiMate3::ArchiMate_Serving");
    assert.ok(!("problem" in serving) && serving.dctermsType === "ArchiMate3::ArchiMate_Serving(UML::Association)");
    const view = resolveCreateType(catalog, "diagram", "Logical", "ArchiMate3::Motivation");
    assert.ok(!("problem" in view) && view.dctermsType === "ArchiMate3::Motivation(UML::Logical)");
  });

  it("takes a profile type given as the type itself, as if given as the stereotype", () => {
    const view = resolveCreateType(catalog, "diagram", "ArchiMate3::Application", undefined);
    assert.ok(!("problem" in view) && view.dctermsType === "ArchiMate3::Application(UML::Logical)");
    assert.ok("problem" in resolveCreateType(catalog, "diagram", "ArchiMate3::Applications", undefined));
  });

  it("refuses a profile type as the type with another stereotype besides, which PCS answered 400", () => {
    const both = resolveCreateType(catalog, "diagram", "ArchiMate3::Application", "enumeration");
    assert.ok("problem" in both && /carries its own stereotype/.test(both.problem));
    const same = resolveCreateType(catalog, "diagram", "ArchiMate3::Application", "ArchiMate3::Application");
    assert.ok(!("problem" in same) && same.dctermsType === "ArchiMate3::Application(UML::Logical)");
  });

  it("leaves a plain stereotype, or one of a profile PCS does not declare, to the caller", () => {
    for (const stereotype of ["domain", "ArchiMate_Goal", "EAREQ::FunctionalRequirement"]) {
      assert.deepEqual(resolveCreateType(catalog, "element", "Class", stereotype), { dctermsType: "Class", stereotype });
    }
    assert.deepEqual(resolveCreateType(catalog, "element", "Class", undefined), { dctermsType: "Class", stereotype: undefined });
  });

  it("refuses a name the profile does not have, and points at the closest ones", () => {
    const resolved = resolveCreateType(catalog, "element", "Component", "ArchiMate3::ArchiMate_Component");
    assert.ok("problem" in resolved);
    assert.match(resolved.problem, /not an element of the ArchiMate3 profile\. Closest: ArchiMate3::ArchiMate_ApplicationComponent \(Component\)/);
    const wrongKind = resolveCreateType(catalog, "connector", "Association", "ArchiMate3::ArchiMate_Goal");
    assert.ok("problem" in wrongKind, "an element's name is not a relationship");
  });
});

describe("catalogFromOslcApi", () => {
  it("is empty rather than wrong for a snapshot without the shapes", () => {
    const empty = catalogFromOslcApi({ product: "x", capabilities: [], shapes: {} }, "test");
    assert.deepEqual([empty.elementTypes, empty.diagramTypes, empty.connectorTypes, empty.profileTypes.size], [[], [], [], 0]);
  });
});
