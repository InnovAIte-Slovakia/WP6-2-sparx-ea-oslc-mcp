#!/usr/bin/env node
/**
 * Bootstrap the rules store from a directory of ea-rules JSON exports.
 *
 * Reads every *.json in the source directory (a bare array, or `{ "rules": [...] }` —
 * both shapes occur in the exports) and upserts each rule by rule_code into whichever
 * backend the environment selects. Re-running it is safe: rules are replaced, not
 * duplicated, so this doubles as "push the latest methodology export".
 *
 * Files whose top level is a map of categories (all_rules.json) are skipped — they
 * duplicate the per-category files and would double-count.
 *
 * Usage:
 *   EA_RULES_MONGO_URI=mongodb://host:27017 node scripts/seed-rules.mjs ../ea_mcp/ea-rules
 *   EA_RULES_PATH=./rules                   node scripts/seed-rules.mjs ../ea_mcp/ea-rules
 *
 *   --dry-run   parse and report, write nothing
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { getRulesProvider } from "../dist/rules/index.js";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const sourceDir = args.find(a => !a.startsWith("--"));

if (!sourceDir) {
  console.error("usage: node scripts/seed-rules.mjs <ea-rules-dir> [--dry-run]");
  process.exit(1);
}

function extractRules(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.rules)) return parsed.rules;
  return null;   // null = not a rule file (e.g. the aggregated all_rules.json)
}

const store = getRulesProvider({ info: (_o, m) => console.log(m), warn: (_o, m) => console.warn(m) });
if (!store) {
  console.error("No rules store configured. Set EA_RULES_MONGO_URI or EA_RULES_PATH.");
  process.exit(1);
}

const files = (await fs.readdir(sourceDir)).filter(f => f.endsWith(".json")).sort();
let written = 0;
let skippedFiles = 0;
const seen = new Set();

for (const file of files) {
  const parsed = JSON.parse(await fs.readFile(path.join(sourceDir, file), "utf8"));
  const rules = extractRules(parsed);
  if (!rules) {
    console.log(`  skip ${file} (aggregate or non-rule shape)`);
    skippedFiles += 1;
    continue;
  }

  for (const rule of rules) {
    if (!rule?.rule_code) continue;
    if (seen.has(rule.rule_code)) {
      console.warn(`  ! duplicate rule_code ${rule.rule_code} in ${file} — last one wins`);
    }
    seen.add(rule.rule_code);
    if (!dryRun) {
      await store.upsert({ ...rule, rule_category: rule.rule_category || "uncategorized" });
    }
    written += 1;
  }
  console.log(`  ${file}: ${rules.length} rules`);
}

console.log(
  `\n${dryRun ? "[dry run] would write" : "wrote"} ${written} rules into the ${store.backend} store` +
  `${skippedFiles ? ` (${skippedFiles} file(s) skipped)` : ""}`
);
await store.close();
