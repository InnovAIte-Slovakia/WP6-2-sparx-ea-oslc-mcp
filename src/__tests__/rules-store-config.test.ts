/**
 * Which rules store the environment selects. Neo4j is used only with a password of its own:
 * falling back to the factory "neo4j" would quietly accept a store nobody secured.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { getRulesProvider, resetRulesProvider } from "../rules/index.js";

const KEYS = ["EA_RULES_NEO4J_URI", "EA_RULES_NEO4J_PASSWORD", "EA_RULES_MONGO_URI", "EA_RULES_PATH"] as const;
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));

function only(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
}

function recordingLogger() {
  const warnings: string[] = [];
  return { warnings, logger: { info: () => {}, warn: (_: Record<string, unknown>, msg: string) => { warnings.push(msg); } } };
}

describe("rules store from the environment", () => {
  afterEach(async () => {
    await resetRulesProvider();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("does not use Neo4j without a password, and says why", async () => {
    await resetRulesProvider();
    only({ EA_RULES_NEO4J_URI: "bolt://127.0.0.1:1" });
    const { warnings, logger } = recordingLogger();
    assert.equal(getRulesProvider(logger)?.backend, undefined);
    assert.ok(warnings.some(w => /without EA_RULES_NEO4J_PASSWORD/.test(w)), warnings.join("\n"));
  });

  it("uses Neo4j with one", async () => {
    await resetRulesProvider();
    only({ EA_RULES_NEO4J_URI: "bolt://127.0.0.1:1", EA_RULES_NEO4J_PASSWORD: "set-by-the-deployment" });
    assert.equal(getRulesProvider()?.backend, "neo4j");
  });
});
