/**
 * Where lines end on a box. The case is the one checked in the EA client: three people above a
 * C4 container all using it, and the container's two lines down to a database and a system.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildGeometry, spreadEnds } from "../connector-routing.js";
import { ENGINE_POLICY_DEFAULTS, policyProblems } from "../engine-policy.js";

const box = (x: number, y: number, width = 135, height = 62) => ({ x, y, width, height });
const webUi = box(445, 260);
const people = { left: box(40, 40, 60, 90), middle: box(390, 40, 60, 90), right: box(710, 40, 60, 90) };
const link = (key: string, from: string, fromBox: ReturnType<typeof box>, to: string, toBox: ReturnType<typeof box>,
  bends?: Array<{ x: number; y: number }>) =>
  ({ key, from, to, fromBox, toBox, ...(bends ? { firstBend: bends[0]!, lastBend: bends[bends.length - 1]! } : {}) });

describe("spreadEnds", () => {
  it("ends lines from above apart on the box they share, left person left, right person right", () => {
    const ends = spreadEnds([
      link("right", "zam", people.right, "web", webUi),
      link("left", "rec", people.left, "web", webUi),
      link("middle", "spr", people.middle, "web", webUi),
    ], 0.6);
    const ex = (k: string) => ends.get(k)!.ex;
    assert.ok(ex("left") < ex("middle") && ex("middle") < ex("right"));
    assert.equal(ex("middle"), 0);
    assert.ok(Math.abs(ex("left") + 40) <= 1 && Math.abs(ex("right") - 40) <= 1, `${ex("left")} / ${ex("right")}`);
  });

  it("starts a box's lines down apart too, in the order of their targets", () => {
    const server = box(445, 400);
    const ends = spreadEnds([
      link("calendar", "app", server, "cal", box(460, 720, 225, 62)),
      link("db", "app", server, "rdbms", box(420, 545)),
    ], 0.6);
    assert.ok(ends.get("db")!.sx < 0 && ends.get("calendar")!.sx > 0);
  });

  it("leaves a single line and sideways lines at the centre", () => {
    const ends = spreadEnds([
      link("only", "a", box(0, 0), "b", box(0, 300)),
      link("side1", "c", box(0, 600), "d", box(600, 610)),
      link("side2", "e", box(0, 700), "d", box(600, 610)),
    ], 0.6);
    for (const v of ends.values()) assert.deepEqual(v, { sx: 0, ex: 0 });
  });

  it("ends a routed line straight under its last bend, as the engine routed it (the r7 container diagram)", () => {
    // ELK's route for Recepcia: across at y 120, then down into Web UI at x 483.
    const ends = spreadEnds([
      link("rec", "rec", box(110, 30, 60, 90), "web", webUi, [{ x: 140, y: 120 }, { x: 483, y: 120 }]),
      link("zam", "zam", box(850, 30, 60, 90), "web", webUi, [{ x: 880, y: 120 }, { x: 538, y: 120 }]),
    ], 0.6);
    const centre = webUi.x + webUi.width / 2;
    assert.equal(ends.get("rec")!.ex, Math.round(483 - centre));
    assert.equal(ends.get("zam")!.ex, Math.round(538 - centre));
    assert.equal(ends.get("rec")!.sx, 0, "the first bend sits right under the person's centre");
  });

  it("leaves a routed end at the centre when its bend is beside the box, not over it", () => {
    const ends = spreadEnds([link("side", "a", box(0, 0), "b", box(400, 0), [{ x: 200, y: 31 }, { x: 300, y: 31 }])], 0.6);
    assert.deepEqual(ends.get("side"), { sx: 0, ex: 0 });
  });

  it("is off without a share", () => {
    const ends = spreadEnds([link("l", "rec", people.left, "web", webUi), link("r", "zam", people.right, "web", webUi)], 0);
    assert.deepEqual([...ends.values()], [{ sx: 0, ex: 0 }, { sx: 0, ex: 0 }]);
  });
});

describe("the knowledge base's share", () => {
  it("is in the seed policy, valid, and written into the geometry EA reads", () => {
    assert.equal(ENGINE_POLICY_DEFAULTS.connectorEnds?.sideShare, 0.6);
    assert.deepEqual(policyProblems(ENGINE_POLICY_DEFAULTS), []);
    assert.deepEqual(policyProblems({ connectorEnds: { sideShare: 2 } }), ["connectorEnds.sideShare must be a number from 0 to 1"]);
    assert.match(buildGeometry(1, { sx: 40, ex: -40 }), /^SX=40;SY=0;EX=-40;EY=0;EDGE=1;/);
    assert.match(buildGeometry(1), /^SX=0;SY=0;EX=0;EY=0;EDGE=1;/);
  });
});
