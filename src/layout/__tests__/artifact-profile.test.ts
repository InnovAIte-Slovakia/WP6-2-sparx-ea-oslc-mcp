/**
 * Artifact profile detection: the rules are the engine policy's (knowledge base, with the seed
 * file as the default); this module only evaluates them, first match wins.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { artifactProfiles, profileLayoutHints, resolveArtifactProfile } from "../artifact-profile.js";
import { ENGINE_POLICY_DEFAULTS, policyProblems, resetEnginePolicy, setEnginePolicy } from "../engine-policy.js";
import type { DiagramElement } from "../../types/diagram.js";

let id = 0;
const els = (type: string, n = 1, stereotype?: string): DiagramElement[] =>
  Array.from({ length: n }, () => ({ id: String(++id), type, ...(stereotype ? { stereotype } : {}) }));
const detect = (elements: DiagramElement[], diagramType?: string) =>
  resolveArtifactProfile({ elements, ...(diagramType ? { diagramType } : {}) });

describe("resolveArtifactProfile with the seed policy", () => {
  afterEach(resetEnginePolicy);

  it("recognises an ArchiMate view by its profile stereotypes, whatever the EA type", () => {
    const d = detect([...els("Class", 3, "ArchiMate_DataObject"), ...els("Component", 2, "ArchiMate_ApplicationComponent")], "Logical");
    assert.equal(d.profile, "archimate");
    assert.match(d.reason, /ArchiMate_DataObject/);
  });

  it("takes an 'archimate' diagram type only when the elements are ArchiMate too", () => {
    // A C4 run passed diagramType 'archimate' for a container diagram; its elements have no
    // ArchiMate layer and came out in one row.
    const c4 = [...els("Actor", 3, "Person"), ...els("Component", 3, "Container"), ...els("Boundary", 1, "Software System")];
    assert.notEqual(detect(c4, "archimate").profile, "archimate");
    assert.equal(detect([...els("Component", 2, "ArchiMate_ApplicationComponent")], "ArchiMate3::Application").profile, "archimate");
  });

  it("recognises a business process by its lanes or by BPMN stereotypes", () => {
    assert.equal(detect([...els("ActivityPartition", 2), ...els("Activity", 3)]).profile, "business_process");
    const bpmn = detect([...els("Activity", 2, "Activity"), ...els("Event", 1, "StartEvent")], "Analysis");
    assert.deepEqual([bpmn.profile, bpmn.confidence], ["business_process", 0.95]);
  });

  it("tells use cases from a bare actor catalogue", () => {
    assert.equal(detect([...els("Actor", 2), ...els("UseCase", 3)]).profile, "use_case");
    const catalogue = detect([...els("Actor", 3), ...els("Note", 1)]);
    assert.deepEqual([catalogue.profile, catalogue.reason], ["actor_catalog", "3 Actor elements and no use cases"]);
  });

  it("does not take a C4 system context, mostly people, for an actor catalogue", () => {
    const context = [...els("Actor", 3, "Person"), ...els("Component", 1, "Software System"), ...els("Component", 1, "External Software System")];
    assert.equal(detect(context, "component").profile, "generic");
  });

  it("needs a majority of requirements, so one traced onto a class diagram does not decide", () => {
    assert.equal(detect([...els("Requirement", 3), ...els("Boundary", 1)], "Custom").profile, "requirement");
    assert.equal(detect([...els("Requirement", 1), ...els("Class", 4)], "Logical").profile, "generic");
  });

  it("falls back to generic, naming the dominant type, and knows an empty diagram", () => {
    assert.match(detect(els("Class", 4)).reason, /dominant type: Class ×4/);
    assert.deepEqual(detect([]).confidence, 0.3);
  });

  it("gives each profile its container-engine hints, generic for one the policy does not list", () => {
    const lanes = profileLayoutHints("business_process");
    assert.deepEqual([lanes.direction, lanes.equalise, lanes.useContainerEngine], ["DOWN", "height", true]);
    assert.equal(profileLayoutHints("unknown_profile").useContainerEngine, false);
  });
});

describe("policyProblems", () => {
  it("passes the seed policy and names a malformed rule or hint", () => {
    assert.deepEqual(policyProblems(ENGINE_POLICY_DEFAULTS), []);
    assert.deepEqual(policyProblems({
      profileDetection: [{ profile: "x", confidence: 2, reason: "r", hasAnyType: "Actor" as never }],
      profileHints: { x: { direction: "UP" as never, equalise: "none", useContainerEngine: true } },
    }), [
      "profileDetection[0] needs a confidence 0..1",
      "profileDetection[0].hasAnyType must be a list of names",
      "profileHints.x needs direction DOWN|RIGHT, equalise none|height|width and useContainerEngine",
    ]);
  });
});

describe("resolveArtifactProfile follows the policy", () => {
  afterEach(resetEnginePolicy);

  it("recognises a notation the knowledge base adds, with no code change", () => {
    setEnginePolicy({
      profileDetection: [{ profile: "c4", confidence: 0.9, stereotypeStartsWith: ["C4"], reason: "C4 elements ({stereotypes})" }],
    });
    const d = detect([...els("Component", 2, "C4_Container"), ...els("Actor", 1, "C4_Person")]);
    assert.deepEqual([d.profile, d.reason], ["c4", "C4 elements (C4_Container, C4_Person)"]);
    assert.deepEqual(artifactProfiles(), ["c4", "generic"]);
  });
});
