import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { scoreLayout } from "../scorecard.js";

const box = (id: string, left: number, top: number, w: number, h: number, isContainer = false) =>
  ({ id, left, top, right: left + w, bottom: top + h, isContainer });

describe("scoreLayout", () => {
  it("handles an empty layout", () => {
    const s = scoreLayout([], []);
    assert.equal(s.aspectRatio, 0);
    assert.equal(s.overlappingPairs, 0);
  });

  it("computes aspect ratio from the bounding box", () => {
    const s = scoreLayout([box("a", 0, 0, 100, 50), box("b", 100, 0, 100, 50)], []);
    assert.equal(s.width, 200);
    assert.equal(s.height, 50);
    assert.equal(s.aspectRatio, 4);
  });

  it("counts a genuine overlap between two leaves", () => {
    const s = scoreLayout([box("a", 0, 0, 100, 100), box("b", 50, 50, 100, 100)], []);
    assert.equal(s.overlappingPairs, 1);
  });

  it("does not count a container enclosing its own child as an overlap", () => {
    const s = scoreLayout([box("g", 0, 0, 300, 300, true), box("child", 20, 20, 100, 100)], []);
    assert.equal(s.overlappingPairs, 0);
  });

  it("counts each overlapping pair once, not twice", () => {
    const s = scoreLayout(
      [box("a", 0, 0, 100, 100), box("b", 50, 0, 100, 100), box("c", 25, 0, 100, 100)],
      []
    );
    assert.equal(s.overlappingPairs, 3); // a-b, a-c, b-c
  });

  it("scores zero gap variance for perfectly even spacing", () => {
    const s = scoreLayout(
      [box("a", 0, 0, 50, 50), box("b", 100, 0, 50, 50), box("c", 200, 0, 50, 50)],
      []
    );
    assert.equal(s.gapVariance, 0);
  });

  it("scores nonzero gap variance for uneven spacing", () => {
    const s = scoreLayout(
      [box("a", 0, 0, 50, 50), box("b", 60, 0, 50, 50), box("c", 400, 0, 50, 50)],
      []
    );
    assert.ok(s.gapVariance > 0);
  });

  it("detects a straight connector passing through an uninvolved box", () => {
    const boxes = [box("a", 0, 0, 40, 40), box("mid", 100, 0, 40, 40), box("b", 200, 0, 40, 40)];
    const s = scoreLayout(boxes, [{ from: "a", to: "b" }]);
    assert.equal(s.linesThroughBoxes, 1);
  });

  it("does not flag a connector between adjacent boxes with nothing between them", () => {
    const boxes = [box("a", 0, 0, 40, 40), box("b", 200, 0, 40, 40)];
    const s = scoreLayout(boxes, [{ from: "a", to: "b" }]);
    assert.equal(s.linesThroughBoxes, 0);
  });

  it("ignores an edge referencing an unknown box instead of throwing", () => {
    const s = scoreLayout([box("a", 0, 0, 40, 40)], [{ from: "a", to: "ghost" }]);
    assert.equal(s.linesThroughBoxes, 0);
  });

  it("is deterministic", () => {
    const boxes = [box("a", 0, 0, 40, 40), box("mid", 100, 0, 40, 40), box("b", 200, 0, 40, 40)];
    const edges = [{ from: "a", to: "b" }];
    assert.deepEqual(scoreLayout(boxes, edges), scoreLayout(boxes, edges));
  });
});


describe("countLinesThroughBoxes — enclosing containers", () => {
  // Regression: measured on a live component diagram, 9 of 10 reported crossings
  // were an edge leaving its own parent Boundary — geometry the container layout is
  // REQUIRED to produce, not a defect. Only a box that encloses neither endpoint can
  // obstruct a line.
  it("does not count a line crossing the container that holds one of its endpoints", () => {
    const boxes = [
      { id: "frame", left: 0, top: 0, right: 400, bottom: 300, isContainer: true },
      { id: "inside", left: 50, top: 100, right: 150, bottom: 160 },
      { id: "outside", left: 600, top: 100, right: 700, bottom: 160 },
    ];
    const score = scoreLayout(boxes, [{ from: "inside", to: "outside" }]);
    assert.equal(score.linesThroughBoxes, 0);
  });

  it("still counts a line cutting across an unrelated box", () => {
    const boxes = [
      { id: "a", left: 0, top: 100, right: 80, bottom: 160 },
      { id: "blocker", left: 200, top: 90, right: 300, bottom: 170 },
      { id: "b", left: 500, top: 100, right: 580, bottom: 160 },
    ];
    const score = scoreLayout(boxes, [{ from: "a", to: "b" }]);
    assert.equal(score.linesThroughBoxes, 1);
  });
});


describe("countLinesThroughBoxes — descendants of an endpoint", () => {
  // Regression: measured on the depth-2 deployment diagram in DIAGRAM_MATRIX_TEST, where
  // all 3 reported crossings were this and none was visible in EA. The metric measures the
  // line between box CENTRES, but EA draws it from the BORDERS — so a container's centre
  // always falls inside whatever the container holds, and every edge touching a container
  // was scored as cutting through its own children.
  it("does not count a line whose endpoint is a container holding the box it 'crosses'", () => {
    const boxes = [
      // Node 30,250-255,466 holding ExecutionEnvironment 58,295-227,438,
      // which in turn holds Component 86,340-199,410 — the real geometry from that run.
      { id: "node", left: 30, top: 250, right: 255, bottom: 466, isContainer: true },
      { id: "env", left: 58, top: 295, right: 227, bottom: 438, isContainer: true },
      { id: "component", left: 86, top: 340, right: 199, bottom: 410 },
    ];
    // The membership edge Node → ExecutionEnvironment runs centre-to-centre, entirely
    // inside Component, which is a descendant of BOTH endpoints.
    const score = scoreLayout(boxes, [{ from: "node", to: "env" }]);
    assert.equal(score.linesThroughBoxes, 0);
  });

  it("does not count children of a container an edge terminates on", () => {
    const boxes = [
      { id: "device", left: 88, top: 30, right: 198, bottom: 100 },
      { id: "node", left: 30, top: 250, right: 255, bottom: 466, isContainer: true },
      { id: "env", left: 58, top: 295, right: 227, bottom: 438, isContainer: true },
    ];
    // Device → Node ends at Node's centre, which necessarily sits inside env.
    const score = scoreLayout(boxes, [{ from: "device", to: "node" }]);
    assert.equal(score.linesThroughBoxes, 0);
  });

  it("still counts a sibling box genuinely in the way", () => {
    const boxes = [
      { id: "parent", left: 0, top: 0, right: 600, bottom: 400, isContainer: true },
      { id: "a", left: 20, top: 180, right: 100, bottom: 240 },
      { id: "sibling", left: 250, top: 170, right: 350, bottom: 250 },
      { id: "b", left: 500, top: 180, right: 580, bottom: 240 },
    ];
    // a and b are siblings inside parent; sibling is neither ancestor nor descendant
    // of either endpoint, so it is a real obstacle.
    const score = scoreLayout(boxes, [{ from: "a", to: "b" }]);
    assert.equal(score.linesThroughBoxes, 1);
  });
});
