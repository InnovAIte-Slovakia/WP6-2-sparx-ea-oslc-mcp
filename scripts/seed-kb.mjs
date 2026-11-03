#!/usr/bin/env node
/**
 * Load the knowledge base into Neo4j: platform facts, layout policy, and every methodology
 * present.
 *
 *   rules-seed/
 *     platform/      platform.json + rules.json   what this PCS accepts — PUBLISHABLE
 *                    oslc-api.json                 OSLC API snapshot (scripts/sync-oslc-api.mjs)
 *     layout/        layout.json   + rules.json   how diagrams are laid out — PUBLISHABLE
 *     assistant/     assistant.json + rules.json   assistant prompts, served as MCP prompts — PUBLISHABLE
 *     methodology/
 *       <name>/      methodology.json + rules.json   one methodology — REMOVABLE
 *
 * Methodologies are DISCOVERED, not listed: every subdirectory of methodology/ is loaded.
 * Dropping somebody else's methodology in needs no code change, and publishing an instance
 * without a proprietary one means not shipping that directory.
 *
 *   node scripts/seed-kb.mjs                       everything present
 *   node scripts/seed-kb.mjs --no-methodology      platform + layout only (publish shape)
 *   node scripts/seed-kb.mjs --only archimate        one methodology, plus platform + layout
 *   node scripts/seed-kb.mjs --verify              walk the graph afterwards and report
 */

try { await import("dotenv/config"); } catch { /* optional */ }

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getGraphStore } from "../dist/rules/index.js";
import { PROMPT_CATEGORY, promptOf, toolSelectionProblems, undeclaredPlaceholders } from "../dist/rules/prompts.js";
import { SERVER_TEXT_CATEGORY, SERVER_TEXT_RULE, serverTextsOf } from "../dist/server-texts.js";
import { ENGINE_POLICY_RULE, policyProblems } from "../dist/layout/engine-policy.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const seedDir = path.join(here, "..", "rules-seed");
const args = process.argv.slice(2);
const verify = args.includes("--verify");
const noMethodology = args.includes("--no-methodology");
const onlyIdx = args.indexOf("--only");
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : null;

const store = getGraphStore();
if (!store) {
  console.error(
    "No Neo4j rules store configured. Set EA_RULES_NEO4J_URI (and _USER/_PASSWORD).\n" +
    "Local stack: docker compose up -d neo4j"
  );
  process.exit(1);
}

async function readJson(file, optional = false) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (err) {
    if (optional && err.code === "ENOENT") return null;
    console.error(`Cannot read ${file}: ${err.message}`);
    process.exit(1);
  }
}

const rulesOf = doc => (Array.isArray(doc) ? doc : doc?.rules ?? []);

// ── Load the three branches ──────────────────────────────────────────────────
const platformSeed = await readJson(path.join(seedDir, "platform", "platform.json"), true);
const platformRules = rulesOf(await readJson(path.join(seedDir, "platform", "rules.json"), true));
const oslcApi = await readJson(path.join(seedDir, "platform", "oslc-api.json"), true);
const layoutSeed = await readJson(path.join(seedDir, "layout", "layout.json"), true);
const layoutRules = rulesOf(await readJson(path.join(seedDir, "layout", "rules.json"), true));
const assistantSeed = await readJson(path.join(seedDir, "assistant", "assistant.json"), true);
const assistantRules = rulesOf(await readJson(path.join(seedDir, "assistant", "rules.json"), true));

const methodologies = [];
if (!noMethodology) {
  const dir = path.join(seedDir, "methodology");
  let entries = [];
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory());
  } catch { /* no methodology directory at all is a valid published shape */ }
  for (const entry of entries) {
    if (only && entry.name !== only) continue;
    const seed = await readJson(path.join(dir, entry.name, "methodology.json"));
    const rules = rulesOf(await readJson(path.join(dir, entry.name, "rules.json"), true));
    methodologies.push({ seed, rules, dirName: entry.name });
  }
}

// ── Validate every reference before writing ──────────────────────────────────
// An edge whose endpoint does not exist is dropped silently by MERGE-after-MATCH, which
// would leave a step quietly missing the rule that governs it.
const elementKeys = new Set((platformSeed?.elementTypes ?? []).map(e => e.key));
const connectorKeys = new Set((platformSeed?.connectorTypes ?? []).map(c => c.key));
const diagramKeys = new Set((platformSeed?.diagramTypes ?? []).map(d => d.key));
const profileKeys = new Set((layoutSeed?.layoutProfiles ?? []).map(p => p.key));
const allRuleCodes = new Set([
  ...platformRules.map(r => r.rule_code),
  ...layoutRules.map(r => r.rule_code),
  ...assistantRules.map(r => r.rule_code),
  ...methodologies.flatMap(m => m.rules.map(r => r.rule_code)),
]);

const problems = [];
const notes = [];
const allStepKeys = new Set(methodologies.flatMap(m => (m.seed.workflows ?? []).flatMap(w => w.steps.map(s => s.key))));
const seenCodes = new Set();
for (const r of [...platformRules, ...layoutRules, ...assistantRules, ...methodologies.flatMap(m => m.rules)]) {
  if (seenCodes.has(r.rule_code)) problems.push(`duplicate rule_code "${r.rule_code}"`);
  seenCodes.add(r.rule_code);
  for (const dep of r.rule_data?.requires ?? []) {
    if (!allRuleCodes.has(dep)) problems.push(`rule "${r.rule_code}" requires unknown "${dep}"`);
  }
}

// An assistant prompt is served verbatim to every MCP client, so a malformed one is caught here
// rather than by whoever asks for it. So are the server's own texts (instructions, write notice).
const promptNames = new Set();
for (const r of assistantRules) {
  if (r.rule_category === SERVER_TEXT_CATEGORY) {
    if (r.rule_code !== SERVER_TEXT_RULE) problems.push(`server text rule "${r.rule_code}" must be "${SERVER_TEXT_RULE}"`);
    else if (!serverTextsOf(r)) problems.push(`"${SERVER_TEXT_RULE}" needs rule_data.instructions, .methodology and .beforeWrite as text`);
    continue;
  }
  if (r.rule_category !== PROMPT_CATEGORY) { problems.push(`assistant rule "${r.rule_code}" must have rule_category "${PROMPT_CATEGORY}" or "${SERVER_TEXT_CATEGORY}"`); continue; }
  const prompt = promptOf(r);
  if (!prompt) { problems.push(`assistant rule "${r.rule_code}" needs rule_data.name and rule_data.template`); continue; }
  if (promptNames.has(prompt.name)) problems.push(`two assistant prompts are named "${prompt.name}"`);
  promptNames.add(prompt.name);
  const undeclared = undeclaredPlaceholders(prompt);
  if (undeclared.length) problems.push(`prompt "${prompt.name}" uses undeclared argument(s): ${undeclared.join(", ")}`);
  for (const problem of toolSelectionProblems(prompt)) problems.push(`prompt "${prompt.name}": ${problem}`);
}
for (const c of platformSeed?.connectorTypes ?? []) {
  if (c.fallsBackTo && !connectorKeys.has(c.fallsBackTo)) {
    problems.push(`connector "${c.key}" falls back to unknown "${c.fallsBackTo}"`);
  }
}
for (const r of layoutRules) {
  if (r.rule_code === ENGINE_POLICY_RULE) {
    for (const problem of policyProblems(r.rule_data ?? {})) problems.push(`${ENGINE_POLICY_RULE}: ${problem}`);
  }
  if (r.rule_category !== "layout") continue;
  const prof = r.rule_data?.profile;
  if (!prof) problems.push(`layout rule "${r.rule_code}" has no rule_data.profile`);
  else if (!profileKeys.has(prof)) problems.push(`layout rule "${r.rule_code}" -> unknown profile "${prof}"`);
}
for (const m of methodologies) {
  const stepKeys = new Set((m.seed.workflows ?? []).flatMap(w => w.steps.map(s => s.key)));
  for (const code of m.seed.principles ?? []) {
    if (!allRuleCodes.has(code)) problems.push(`${m.dirName}: principle "${code}" is not defined`);
  }
  for (const wf of m.seed.workflows ?? []) {
    for (const s of wf.steps) {
      for (const c of s.rules ?? []) if (!allRuleCodes.has(c)) problems.push(`${m.dirName}/${s.key} -> unknown rule "${c}"`);
      for (const k of s.elements ?? []) if (!elementKeys.has(k)) problems.push(`${m.dirName}/${s.key} -> unknown elementType "${k}"`);
      for (const l of s.layers ?? []) if (!(m.seed.layers ?? []).some(d => d.name === l)) problems.push(`${m.dirName}/${s.key} -> layer "${l}" the methodology does not declare`);
      // A pairing may name a methodology this seeding leaves out (a published instance without
      // the internal one); only a key no seeded methodology has is worth a note.
      for (const k of s.pairsWith ?? []) if (!allStepKeys.has(k)) notes.push(`${m.dirName}/${s.key} pairs with "${k}", which no seeded methodology has — skipped`);
      for (const k of s.connectors ?? []) if (!connectorKeys.has(k)) problems.push(`${m.dirName}/${s.key} -> unknown connectorType "${k}"`);
      if (s.produces && !diagramKeys.has(s.produces)) problems.push(`${m.dirName}/${s.key} -> unknown diagramType "${s.produces}"`);
      if (s.layoutProfile && !profileKeys.has(s.layoutProfile)) problems.push(`${m.dirName}/${s.key} -> unknown layoutProfile "${s.layoutProfile}"`);
      if (s.next && !stepKeys.has(s.next)) problems.push(`${m.dirName}/${s.key} -> unknown next step "${s.next}"`);
    }
  }
}

// Steps and workflows are MERGEd by key across the whole database, so two methodologies
// using one key would silently become one node — the second seeding the first one's step.
// In a shared production database this is a methodology hijacking another's steps.
const ownerOfKey = new Map();
for (const m of methodologies) {
  for (const wf of m.seed.workflows ?? []) {
    for (const [kind, key] of [["workflow", wf.key], ...wf.steps.map(s => ["step", s.key])]) {
      const id = `${kind}:${key}`;
      const other = ownerOfKey.get(id);
      if (other && other !== m.dirName) problems.push(`${kind} key "${key}" is used by both ${other} and ${m.dirName} — keys are global, prefix them`);
      ownerOfKey.set(id, m.dirName);
    }
  }
}

if (problems.length) {
  console.error("Seed data has dangling references:\n" + problems.map(p => "  - " + p).join("\n"));
  process.exit(1);
}
for (const n of notes) console.warn(`  note: ${n}`);

// Not fatal: a layout profile may name a catalogue from a methodology that this particular
// seeding leaves out (a publish shape without it). The layout then lays that profile out
// in one row and says so — but whoever seeds should know before they are surprised.
for (const r of layoutRules) {
  const source = r.rule_data?.rows?.layerSource;
  if (source && !allRuleCodes.has(source)) {
    console.warn(`  note: ${r.rule_code} reads its layers from "${source}", which this seeding does not include — that profile will lay out in one row.`);
  }
}

// ── Write ────────────────────────────────────────────────────────────────────
const counts = await store.seedKnowledgeBase({
  ...(platformSeed ? { platform: { seed: platformSeed, rules: platformRules, ...(oslcApi ? { oslcApi } : {}) } } : {}),
  ...(layoutSeed ? { layout: { seed: layoutSeed, rules: layoutRules } } : {}),
  ...(assistantSeed ? { assistant: { seed: assistantSeed, rules: assistantRules } } : {}),
  methodologies: methodologies.map(({ seed, rules }) => ({ seed, rules })),
});

console.log("Knowledge base seeded:");
console.log(`  platform       ${counts.platform ?? "(none)"}  — ${counts.elementTypes} elements, ${counts.connectorTypes} connectors, ${counts.diagramTypes} diagram types`);
if (counts.oslcShapes) console.log(`  oslc api       PCS ${oslcApi.version ?? "?"} — ${counts.oslcShapes} shapes, ${counts.oslcProperties} properties`);
console.log(`  layout         ${counts.layout ?? "(none)"}  — ${counts.layoutProfiles} profiles`);
console.log(`  assistant      ${counts.assistant ?? "(none)"}  — ${assistantRules.filter(r => r.rule_category === PROMPT_CATEGORY).length} prompts, server texts`);
console.log(`  methodologies  ${counts.methodologies.length ? counts.methodologies.join(", ") : "(none — publishable shape)"}`);
console.log(`  rules ${counts.rules} · workflows ${counts.workflows} · steps ${counts.steps} · layers ${counts.layers}`);

for (const m of methodologies) {
  if (m.seed.classification) console.log(`\n  ! ${m.seed.key}: ${m.seed.classification}`);
}

if (verify) {
  const overview = await store.overview();
  console.log("\n─── What an agent sees first ───");
  console.log(`  methodologies: ${overview.methodologies.map(m => m.key).join(", ") || "(none)"}`);
  console.log(`  principles:    ${overview.principles.map(p => p.rule_code).join(", ")}`);
  for (const wf of overview.workflows) {
    console.log(`  workflow "${wf.key}" (first: ${wf.firstStep})`);
    for (const s of wf.steps) console.log(`    ${s.order}. ${s.key}`);
  }
  if (overview.note) console.log(`  note: ${overview.note}`);
}

await store.close();
