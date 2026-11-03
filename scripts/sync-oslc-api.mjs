#!/usr/bin/env node
/**
 * Snapshot the OSLC API the PCS publishes — creation factories, query capabilities and every
 * resource shape — into rules-seed/platform/oslc-api.json, and report what changed since the
 * last snapshot.
 *
 * Run it after every PCS upgrade. The report is the answer to "what does the new OSLC
 * offer that the tools do not know about yet": a new property, a new allowed value, a
 * property that became read-only. It does NOT find behaviour the shapes do not declare
 * (silent type remapping, a declared connector type that still answers 400) — that still
 * takes a live test, and lands in platform/rules.json.
 *
 *   node scripts/sync-oslc-api.mjs              # fetch, report, write the snapshot
 *   node scripts/sync-oslc-api.mjs --dry-run    # fetch and report, write nothing
 *   node scripts/sync-oslc-api.mjs --check      # like --dry-run, exit 2 when anything changed
 *
 * Afterwards run scripts/seed-kb.mjs to push it to Neo4j. scripts/sync-catalog.mjs still
 * owns the curated element/diagram/connector catalogue in platform.json.
 */

try { await import("dotenv/config"); } catch { /* optional */ }

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../dist/config.js";
import { EaPcsClient } from "../dist/ea-client.js";
import { diffOslcApi, fetchOslcApi } from "../dist/oslc-api.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const snapshotPath = path.join(here, "..", "rules-seed", "platform", "oslc-api.json");
const check = process.argv.includes("--check");
const dryRun = check || process.argv.includes("--dry-run");

const config = loadConfig();
const client = new EaPcsClient(config);
if (config.autoLogin !== false) await client.login();

const model = client.getModelName() ?? config.modelName;
if (!model) {
  console.error("No active model. Set EA_PCS_MODEL.");
  process.exit(1);
}

const snapshot = await fetchOslcApi(client, model);
const shapeCount = Object.keys(snapshot.shapes).length;
const propCount = Object.values(snapshot.shapes).reduce((n, s) => n + s.properties.length, 0);
if (snapshot.capabilities.length === 0 || shapeCount === 0) {
  console.error("Service provider published no capabilities or shapes — refusing to overwrite the snapshot with nothing.");
  process.exit(1);
}
console.log(
  `PCS ${snapshot.version ?? "?"} (${snapshot.repository ?? "?"}), model ${model}: ` +
  `${snapshot.capabilities.length} capabilities, ${shapeCount} shapes, ${propCount} properties.`
);

let previous = null;
try {
  previous = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
} catch (err) {
  if (err.code !== "ENOENT") throw err;
}
if (previous?.model && previous.model !== model) {
  console.warn(
    `  note: previous snapshot was read from model ${previous.model}. Profile types (cfprofileresource) ` +
    `follow the MDG technologies of the model, so some differences below may be the model, not the server.`
  );
}

const changes = diffOslcApi(previous, snapshot);
if (changes.length === 0) {
  console.log("\nNo changes since the last snapshot.");
} else {
  console.log(`\n${changes.length} change(s) since the last snapshot${previous?.version ? ` (PCS ${previous.version})` : ""}:`);
  const mark = { added: "+", removed: "-", changed: "~" };
  for (const c of changes) console.log(`  ${mark[c.kind]} ${c.where}: ${c.detail}`);
}

if (dryRun) {
  console.log(`\n${check ? "--check" : "--dry-run"}: nothing written.`);
  if (check && changes.length) process.exit(2);
} else {
  await fs.writeFile(snapshotPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  console.log(`\nWritten to ${path.relative(process.cwd(), snapshotPath)}.`);
  console.log("Run scripts/seed-kb.mjs to push it to Neo4j.");
}
