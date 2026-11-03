import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { EaItemSummary } from "../ea-oslc.js";
import { hasWriteChecks, nameTaken, writeProblems } from "../write-checks.js";

const item = (guid: string, title: string, type: string, stereotype?: string): EaItemSummary =>
  ({ guid, title, description: null, type, stereotype: stereotype ?? null, resourceUrl: null, webEaUrl: null });

describe("writeProblems", () => {
  it("finds a profile name the profile does not have, for elements, diagrams and connectors", async () => {
    assert.match((await writeProblems("ea_create_element", { stereotype: "ArchiMate3::ArchiMate_Objective" }))[0]!,
      /not an element of the ArchiMate3 profile/);
    assert.match((await writeProblems("ea_create_diagram", { stereotype: "ArchiMate3::Layered" }))[0]!,
      /not a diagram of the ArchiMate3 profile/);
    assert.match((await writeProblems("ea_create_connector", { stereotype: "ArchiMate3::ArchiMate_Uses" }))[0]!,
      /not a connector of the ArchiMate3 profile/);
  });

  it("no longer objects to the base type: a profile type carries its own", async () => {
    assert.deepEqual(await writeProblems("ea_create_element", { elementType: "Interface", stereotype: "ArchiMate3::ArchiMate_Requirement" }), []);
    assert.deepEqual(await writeProblems("ea_create_connector", { connectorType: "Usage", stereotype: "ArchiMate3::ArchiMate_Serving" }), []);
  });

  it("takes a profile diagram given as the diagram type", async () => {
    assert.deepEqual(await writeProblems("ea_create_diagram", { diagramType: "ArchiMate3::Application" }), []);
  });

  it("passes plain stereotypes and tools without checks", async () => {
    assert.deepEqual(await writeProblems("ea_create_element", { elementType: "Class", stereotype: "domain" }), []);
    assert.equal(hasWriteChecks("ea_create_attribute"), false);
    assert.deepEqual(await writeProblems("ea_create_package", { stereotype: "ArchiMate3::Nonsense" }), []);
  });

  it("ignores arguments of the wrong kind rather than throwing", async () => {
    assert.deepEqual(await writeProblems("ea_create_element", { elementType: 7, stereotype: ["x"] }), []);
  });
});

describe("nameTaken", () => {
  const children = async () => [
    item("pk_{1}", "Komponenty", "Package"),
    item("el_{2}", "Rezervačný servis", "Component", "ArchiMate_ApplicationComponent"),
    item("dg_{3}", "Aplikačná spolupráca", "Logical"),
  ];
  const parent = "pk_{0}";

  it("names what already has the name under the same parent, of the same kind", async () => {
    const taken = await nameTaken("ea_create_element", { name: " rezervačný SERVIS ", parentResourceIdentifier: parent }, children);
    assert.match(taken!, /already exists in pk_\{0\}: el_\{2\} \(Component «ArchiMate_ApplicationComponent»\)/);
    assert.ok(await nameTaken("ea_create_package", { name: "Komponenty", parentResourceIdentifier: parent }, children));
    assert.ok(await nameTaken("ea_create_diagram", { name: "Aplikačná spolupráca", parentResourceIdentifier: parent }, children));
  });

  it("lets a name of another kind, a new name and an unlisted parent pass", async () => {
    assert.equal(await nameTaken("ea_create_diagram", { name: "Rezervačný servis", parentResourceIdentifier: parent }, children), undefined);
    assert.equal(await nameTaken("ea_create_element", { name: "Nový", parentResourceIdentifier: parent }, children), undefined);
    assert.equal(await nameTaken("ea_create_element", { name: "Komponenty", parentResourceIdentifier: parent },
      async () => { throw new Error("404"); }), undefined);
    assert.equal(await nameTaken("ea_create_connector", { name: "x", parentResourceIdentifier: parent }, children), undefined);
  });

  it("is part of writeProblems when the children can be listed", async () => {
    const problems = await writeProblems("ea_create_element",
      { name: "Rezervačný servis", parentResourceIdentifier: parent, stereotype: "ArchiMate3::ArchiMate_ApplicationComponent" }, children);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /already exists/);
  });
});
