#!/usr/bin/env node
/**
 * Regenerate the element- and diagram-type catalogue in the knowledge base from the OSLC
 * resource shape the PCS itself publishes.
 *
 * Why generate rather than hand-maintain: the catalogue used to hold 12 element types and
 * 4 diagram types against the 79 and 15 the server actually accepts, and one of the four
 * was wrong — `class_diagram` carried eaType "Class", which OSLC does not define at all.
 * PCS does not reject an invalid type, it silently remaps it (a diagram asked for as
 * "Class" is stored as "Logical"), so the mistake never surfaced as an error. A catalogue
 * copied by hand drifts; one read from the shape cannot.
 *
 * What is NOT generated: the curated entries — key, human name, notes, layer, stereotype —
 * are methodology, written by a person. This script only ever ADDS types the server
 * declares and CORRECTS an eaType that no longer matches. It never deletes a curated entry
 * and never overwrites its notes.
 *
 *   node scripts/sync-catalog.mjs             # rewrite rules-seed/platform/platform.json
 *   node scripts/sync-catalog.mjs --dry-run   # report what would change, write nothing
 *
 * Afterwards run scripts/seed-kb.mjs to push the result to Neo4j.
 */

try { await import("dotenv/config"); } catch { /* optional */ }

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../dist/config.js";
import { EaPcsClient } from "../dist/ea-client.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const catalogPath = path.join(here, "..", "rules-seed", "platform", "platform.json");
const dryRun = process.argv.includes("--dry-run");

/** Pull the two allowed-value blocks out of the cfresource shape. */
function parseAllowedValues(xml) {
  const blocks = [...xml.matchAll(/<oslc:AllowedValues>([\s\S]*?)<\/oslc:AllowedValues>/g)];
  const out = {};
  for (const [, body] of blocks) {
    const label = /<dcterms:description>([\s\S]*?)<\/dcterms:description>/.exec(body)?.[1]?.trim() ?? "";
    const values = [...body.matchAll(/<oslc:allowedValue>([\s\S]*?)<\/oslc:allowedValue>/g)]
      .map(m => m[1].trim());
    if (/Element/i.test(label)) out.elements = values;
    else if (/Diagram/i.test(label)) out.diagrams = values;
  }
  return out;
}

/** camel-ish key from an EA type name: "ActivityPartition" -> "activity_partition". */
function keyFor(eaType) {
  return eaType
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/\s+/g, "_")
    .toLowerCase();
}

const config = loadConfig();
const client = new EaPcsClient(config);
if (config.autoLogin !== false) await client.login();

const model = client.getModelName() ?? config.modelName;
if (!model) {
  console.error("No active model. Set EA_PCS_MODEL.");
  process.exit(1);
}

const response = await client.request({
  method: "GET",
  path: `/${model}/oslc/am/rs/cfresource/`,
  headers: { Accept: "application/rdf+xml" }
});
if (response.status < 200 || response.status >= 300) {
  console.error(`Shape fetch failed: HTTP ${response.status}`);
  process.exit(1);
}

const { elements = [], diagrams = [] } = parseAllowedValues(String(response.data ?? ""));

// Connector types come from a different endpoint: lt/ lists what EA KNOWS, which is not the
// same as what cf/resourcelink/ ACCEPTS. Abstraction is declared here and still answers 400
// on creation, so the verified creatable/rejected split below wins over the declaration and
// any new disagreement is reported rather than silently trusted.
const ltResponse = await client.request({
  method: "GET",
  path: `/${model}/oslc/am/lt/`,
  headers: { Accept: "application/rdf+xml" }
});
const declaredConnectors = [...String(ltResponse.data ?? "")
  .matchAll(/<oslc_am:LinkType[^>]*>\s*<dcterms:title>([^<]+)<\/dcterms:title>/g)]
  .map(m => m[1].trim());

// Verified live on PCS 6.1 — see PCS-CONN-001. These answer 400 whatever lt/ says.
const REJECTED = new Set(["Abstraction", "Composition", "Include", "Extend", "Realization", "Trace"]);
if (elements.length === 0 || diagrams.length === 0) {
  console.error("Shape carried no allowed values — refusing to rewrite the catalogue from nothing.");
  process.exit(1);
}
console.log(`Shape declares ${elements.length} element types and ${diagrams.length} diagram types.`);
console.log(`lt/ declares ${declaredConnectors.length} connector types.`);

const doc = JSON.parse(await fs.readFile(catalogPath, "utf8"));
doc.elementTypes ??= [];
doc.diagramTypes ??= [];

const added = { elements: [], diagrams: [], connectors: [] };
const corrected = [];

// Diagram types: correct a curated entry whose eaType the server no longer accepts, then
// add anything missing. "Class" is the known offender — EA calls a class diagram "Logical".
const RENAMED = { Class: "Logical", State: "Statechart", Communication: "Collaboration" };
for (const entry of doc.diagramTypes) {
  if (entry.eaType && !diagrams.includes(entry.eaType)) {
    const fixed = RENAMED[entry.eaType];
    if (fixed && diagrams.includes(fixed)) {
      corrected.push(`${entry.key}: eaType ${entry.eaType} -> ${fixed}`);
      entry.eaType = fixed;
    } else {
      corrected.push(`${entry.key}: eaType "${entry.eaType}" is NOT declared by the server and has no known rename`);
    }
  }
}
const haveDiagram = new Set(doc.diagramTypes.map(d => d.eaType));
for (const eaType of diagrams) {
  if (haveDiagram.has(eaType)) continue;
  doc.diagramTypes.push({
    key: keyFor(eaType) + "_diagram",
    name: `${eaType} diagram`,
    eaType,
    notes: "Declared by the PCS resource shape. No methodology guidance written for it yet."
  });
  added.diagrams.push(eaType);
}

// ── Connectors ───────────────────────────────────────────────────────────────
doc.connectorTypes ??= [];
const haveConnector = new Set(doc.connectorTypes.map(c => c.eaType).filter(Boolean));
const disagreements = [];
for (const eaType of declaredConnectors) {
  if (REJECTED.has(eaType)) {
    disagreements.push(`lt/ declares "${eaType}" but cf/resourcelink/ rejects it with 400 (verified) — left out`);
    continue;
  }
  if (haveConnector.has(eaType)) continue;
  doc.connectorTypes.push({
    key: keyFor(eaType),
    name: eaType,
    eaType,
    creatable: true,
    meaning: "Declared by the PCS link-type catalogue. No methodology guidance written for it yet."
  });
  added.connectors.push(eaType);
}
// A curated entry claiming to be creatable that lt/ does not declare is worth knowing about.
const declaredSet = new Set(declaredConnectors);
for (const c of doc.connectorTypes) {
  if (c.creatable && c.eaType && !declaredSet.has(c.eaType)) {
    disagreements.push(`catalogue marks "${c.eaType}" creatable but lt/ does not declare it`);
  }
}

const haveElement = new Set(doc.elementTypes.map(e => e.eaType));
for (const eaType of elements) {
  if (haveElement.has(eaType)) continue;
  doc.elementTypes.push({
    key: keyFor(eaType),
    name: eaType,
    eaType,
    notes: "Declared by the PCS resource shape. No methodology guidance written for it yet."
  });
  added.elements.push(eaType);
}

console.log(`\nelementTypes: ${doc.elementTypes.length} (+${added.elements.length})`);
console.log(`diagramTypes: ${doc.diagramTypes.length} (+${added.diagrams.length})`);
console.log(`connectorTypes: ${doc.connectorTypes.length} (+${added.connectors.length})`);
if (disagreements.length) console.log("\nDECLARED vs ACCEPTED:\n  " + disagreements.join("\n  "));
if (added.connectors.length) console.log("\nnew connector types: " + added.connectors.join(", "));
if (corrected.length) console.log("\nCORRECTED:\n  " + corrected.join("\n  "));
if (added.diagrams.length) console.log("\nnew diagram types: " + added.diagrams.join(", "));
if (added.elements.length) console.log("\nnew element types: " + added.elements.join(", "));

if (dryRun) {
  console.log("\n--dry-run: nothing written.");
} else {
  await fs.writeFile(catalogPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  console.log(`\nWritten to ${path.relative(process.cwd(), catalogPath)}.`);
  console.log("Run scripts/seed-kb.mjs to push it to Neo4j.");
}
