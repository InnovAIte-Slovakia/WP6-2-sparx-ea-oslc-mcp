#!/usr/bin/env node
/**
 * Regenerate the platform catalogue in the knowledge base (rules-seed/platform/platform.json)
 * from what the PCS declares about itself — the OSLC snapshot (oslc-api.json) that
 * scripts/sync-oslc-api.mjs keeps current. Run that first; this one reads no server.
 *
 * Why generate rather than hand-maintain: the catalogue used to hold 12 element types and
 * 4 diagram types against the 79 and 15 the server actually accepts, and one of the four
 * was wrong — `class_diagram` carried eaType "Class", which OSLC does not define at all.
 * PCS does not reject an invalid type, it silently remaps it, so the mistake never surfaced.
 *
 * Profile types are catalogued too — every element, diagram and relationship of every MDG the
 * PCS declares (ArchiMate3, BPMN2.0, …), keyed "Profile::Name" with the stereotype that makes
 * the create tools send the profile type. A methodology refers to them by that key.
 *
 * What is NOT generated: the curated entries — human name, notes, layer, meaning, and the
 * verified refusals (creatable:false) — are written by a person. This script only ever ADDS
 * what the server declares and CORRECTS an eaType that no longer matches. It never deletes a
 * curated entry and never overwrites its notes.
 *
 *   node scripts/sync-catalog.mjs             # rewrite rules-seed/platform/platform.json
 *   node scripts/sync-catalog.mjs --dry-run   # report what would change, write nothing
 *
 * Afterwards run scripts/seed-kb.mjs to push the result to Neo4j.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { catalogFromOslcApi } from "../dist/platform-catalog.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const platformDir = path.join(here, "..", "rules-seed", "platform");
const catalogPath = path.join(platformDir, "platform.json");
const dryRun = process.argv.includes("--dry-run");

/** snake_case key from an EA type name: "ActivityPartition" -> "activity_partition". */
function keyFor(eaType) {
  return eaType
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/\s+/g, "_")
    .toLowerCase();
}

/** "ArchiMate_ApplicationComponent" -> "Application Component". */
function humanName(name) {
  return name.replace(/^ArchiMate_/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ");
}

const snapshot = JSON.parse(await fs.readFile(path.join(platformDir, "oslc-api.json"), "utf8"));
const doc = JSON.parse(await fs.readFile(catalogPath, "utf8"));
doc.elementTypes ??= [];
doc.diagramTypes ??= [];
doc.connectorTypes ??= [];

// The verified refusals are the catalogue's own (creatable:false), not this script's.
const refused = new Set(doc.connectorTypes.filter(c => c.creatable === false && c.eaType).map(c => c.eaType));
const catalog = catalogFromOslcApi(snapshot, "oslc-api.json", refused);
if (catalog.elementTypes.length === 0 || catalog.diagramTypes.length === 0) {
  console.error("The snapshot carries no element or diagram types — refusing to rewrite the catalogue from nothing.");
  process.exit(1);
}
console.log(`Snapshot (${snapshot.model ?? "?"}, PCS ${snapshot.version ?? "?"}): ${catalog.elementTypes.length} element, ` +
  `${catalog.diagramTypes.length} diagram, ${catalog.connectorTypes.length} creatable connector types, ` +
  `${catalog.profileTypes.size} profile types.`);

const added = { elements: [], diagrams: [], connectors: [], profiles: [] };
const corrected = [];

// ── Plain types ──────────────────────────────────────────────────────────────
// Correct a curated diagram entry whose eaType the server no longer accepts. "Class" is the
// known offender — EA calls a class diagram "Logical".
const RENAMED = { Class: "Logical", State: "Statechart", Communication: "Collaboration" };
for (const entry of doc.diagramTypes) {
  if (entry.stereotype || !entry.eaType || catalog.diagramTypes.includes(entry.eaType)) continue;
  const fixed = RENAMED[entry.eaType];
  if (fixed && catalog.diagramTypes.includes(fixed)) {
    corrected.push(`${entry.key}: eaType ${entry.eaType} -> ${fixed}`);
    entry.eaType = fixed;
  } else {
    corrected.push(`${entry.key}: eaType "${entry.eaType}" is NOT declared by the server and has no known rename`);
  }
}

function addPlain(list, values, entryFor, report) {
  const have = new Set(list.filter(e => !e.stereotype).map(e => e.eaType));
  for (const eaType of values) {
    if (have.has(eaType)) continue;
    list.push(entryFor(eaType));
    report.push(eaType);
  }
}
const UNGUIDED = "Declared by the PCS. No methodology guidance written for it yet.";
addPlain(doc.elementTypes, catalog.elementTypes,
  eaType => ({ key: keyFor(eaType), name: eaType, eaType, notes: UNGUIDED }), added.elements);
addPlain(doc.diagramTypes, catalog.diagramTypes,
  eaType => ({ key: keyFor(eaType) + "_diagram", name: `${eaType} diagram`, eaType, notes: UNGUIDED }), added.diagrams);
addPlain(doc.connectorTypes, catalog.connectorTypes,
  eaType => ({ key: keyFor(eaType), name: eaType, eaType, creatable: true, meaning: UNGUIDED }), added.connectors);

// A curated entry claiming to be creatable that the snapshot does not declare is worth knowing about.
const disagreements = doc.connectorTypes
  .filter(c => c.creatable && c.eaType && !c.stereotype && !catalog.connectorTypes.includes(c.eaType))
  .map(c => `catalogue marks "${c.eaType}" creatable but the snapshot does not declare it`);

// ── Profile types ────────────────────────────────────────────────────────────
const listFor = { element: doc.elementTypes, diagram: doc.diagramTypes, connector: doc.connectorTypes };
for (const [key, types] of [...catalog.profileTypes.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  for (const kind of new Set(types.map(t => t.kind))) {
    const ofKind = types.filter(t => t.kind === kind);
    const list = listFor[kind];
    const existing = list.find(e => e.key === key);
    const base = ofKind[0].base;
    if (existing) {
      if (existing.eaType !== base && !ofKind.some(t => t.base === existing.eaType)) {
        corrected.push(`${key}: eaType ${existing.eaType} -> ${base}`);
        existing.eaType = base;
      }
      continue;
    }
    const profile = ofKind[0].profile;
    const also = ofKind.length > 1 ? ` Also creatable on ${ofKind.slice(1).map(t => t.base).join(", ")}.` : "";
    const entry = { key, name: `${humanName(ofKind[0].name)} (${profile})`, eaType: base, stereotype: key };
    if (kind === "connector") Object.assign(entry, { creatable: true, meaning: `${profile} profile relationship, on ${base}.${also}` });
    else entry.notes = `${profile} profile ${kind}, created on ${base}.${also}`;
    list.push(entry);
    added.profiles.push(`${kind} ${key}`);
  }
}

console.log(`\nelementTypes: ${doc.elementTypes.length} (+${added.elements.length})`);
console.log(`diagramTypes: ${doc.diagramTypes.length} (+${added.diagrams.length})`);
console.log(`connectorTypes: ${doc.connectorTypes.length} (+${added.connectors.length})`);
console.log(`profile types added: ${added.profiles.length}`);
if (disagreements.length) console.log("\nDECLARED vs CATALOGUED:\n  " + disagreements.join("\n  "));
if (corrected.length) console.log("\nCORRECTED:\n  " + corrected.join("\n  "));
for (const [what, list] of Object.entries(added)) {
  if (list.length && what !== "profiles") console.log(`\nnew ${what}: ${list.join(", ")}`);
}

if (dryRun) {
  console.log("\n--dry-run: nothing written.");
} else {
  await fs.writeFile(catalogPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  console.log(`\nWritten to ${path.relative(process.cwd(), catalogPath)}.`);
  console.log("Run scripts/seed-kb.mjs to push it to Neo4j.");
}
