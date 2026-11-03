/**
 * The server's own texts come from the knowledge base, with the seed file as the floor. These
 * tests read the seed rather than restating it.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  beforeWriteNotice, refreshServerTexts, serverInstructions, serverTexts, serverTextsOf, textsFromSeed, useServerTexts,
} from "../server-texts.js";
import type { RulesProvider } from "../rules/types.js";

const seed = textsFromSeed();
const provider = (get: RulesProvider["get"]) => ({ backend: "test", get } as unknown as RulesProvider);

describe("server texts", () => {
  afterEach(() => useServerTexts(seed));

  it("start from the seed file, which carries all three", () => {
    assert.deepEqual(serverTexts(), seed);
    for (const text of Object.values(seed)) assert.ok(text.length > 40);
    assert.match(seed.beforeWrite, /ea_rules_guidance/);
  });

  it("say how to consult the methodology only when its tools are on", () => {
    assert.equal(serverInstructions(false), seed.instructions);
    assert.equal(serverInstructions(true), `${seed.instructions}\n\n${seed.methodology}`);
    assert.equal(beforeWriteNotice(false), "");
    assert.equal(beforeWriteNotice(true), `${seed.beforeWrite} `);
  });

  it("follow the knowledge base, and keep the last good texts when it fails or is malformed", async () => {
    const edited = { instructions: "I", methodology: "M", beforeWrite: "B" };
    await refreshServerTexts(provider(async () => ({ rule_data: edited }) as never));
    assert.deepEqual(serverTexts(), edited);
    await refreshServerTexts(provider(async () => ({ rule_data: { instructions: "only this" } }) as never));
    assert.deepEqual(serverTexts(), edited);
    await refreshServerTexts(provider(async () => { throw new Error("down"); }));
    assert.deepEqual(serverTexts(), edited);
  });

  it("recognise a well-formed rule only", () => {
    assert.equal(serverTextsOf(null), null);
    assert.equal(serverTextsOf({ rule_data: { instructions: 1, methodology: "", beforeWrite: "" } }), null);
  });
});
