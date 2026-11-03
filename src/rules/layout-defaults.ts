/**
 * Layout numbers used where the rules store has nothing to say: the layout rules of the seed
 * file (rules-seed/layout/rules.json, one rule per artifact profile, shipped in the image).
 *
 * They are the same rules the knowledge base is seeded from, so a server without a store lays
 * out exactly as one with the seeded store does, and the code holds no second copy of them.
 * A stored rule is merged over its profile's entry here (getLayoutRules), field by field.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LayoutRuleData } from "./types.js";

const SEED_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "rules-seed", "layout", "rules.json");

/** The seed file's layout rules, by profile. */
export function layoutDefaultsFromSeed(file: string = SEED_FILE): Record<string, LayoutRuleData> {
  const seed = JSON.parse(readFileSync(file, "utf8")) as { rules?: Array<{ rule_code: string; rule_data?: unknown }> };
  const defaults: Record<string, LayoutRuleData> = {};
  for (const rule of seed.rules ?? []) {
    const data = rule.rule_data as Partial<LayoutRuleData> | undefined;
    if (typeof data?.profile === "string" && data.sizes && data.padding) defaults[data.profile] = data as LayoutRuleData;
  }
  if (!defaults.generic) throw new Error(`${file} has no layout rule for the generic profile`);
  return defaults;
}

export const LAYOUT_DEFAULTS: Record<string, LayoutRuleData> = layoutDefaultsFromSeed();
