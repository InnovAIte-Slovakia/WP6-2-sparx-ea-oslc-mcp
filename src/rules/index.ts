/**
 * Rules store wiring.
 *
 * Backend is chosen by configuration, not baked in:
 *   EA_RULES_NEO4J_URI set  → Neo4j (the methodology knowledge base; task-aware guidance)
 *   EA_RULES_MONGO_URI set  → Mongo (operational source of truth, hot-reloaded)
 *   otherwise               → a directory of JSON files (EA_RULES_PATH), or none
 *
 * Neo4j wins when both are set: it is the only backend that can answer "which rules
 * govern this task", which is the question an agent asks before it models anything.
 *
 * Nothing here is required for the server to start. A deployment with no rules
 * configured still runs; layout falls back to LAYOUT_DEFAULTS and the agent simply has
 * no methodology resources to read.
 */

import path from "node:path";
import { LAYOUT_DEFAULTS } from "./layout-defaults.js";
import { FileRulesProvider } from "./file-provider.js";
import { MongoRulesProvider, defaultCachePath } from "./mongo-provider.js";
import { Neo4jRulesProvider, defaultNeo4jCachePath } from "./neo4j-provider.js";
import { LayerCatalogue, LayoutRuleData, RuleDoc, RulesProvider } from "./types.js";
import { MethodologyOverview, StepGuidance } from "./graph-schema.js";
import type { EnginePolicy } from "../layout/engine-policy.js";

export * from "./types.js";
export { LAYOUT_DEFAULTS } from "./layout-defaults.js";
export * from "./graph-schema.js";

/** Category holding one LayoutRuleData document per artifact profile. */
export const LAYOUT_CATEGORY = "layout";

/** Category holding the single engine-policy document. */
export const ENGINE_POLICY_CATEGORY = "layout_engine";
/** rule_code of that document — the seed file's copy of it is the policy without a store. */
export { ENGINE_POLICY_RULE } from "../layout/engine-policy.js";
import { ENGINE_POLICY_RULE } from "../layout/engine-policy.js";

export interface RulesLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

let provider: RulesProvider | null = null;
let resolved = false;

/**
 * The active rules store, or null when none is configured.
 *
 * Null is a normal state, not a failure — it means "this deployment ships no
 * methodology", and every caller degrades to defaults rather than erroring.
 */
export function getRulesProvider(logger?: RulesLogger): RulesProvider | null {
  if (resolved) return provider;
  resolved = true;

  const neo4jUri = process.env.EA_RULES_NEO4J_URI?.trim();
  const neo4jPassword = process.env.EA_RULES_NEO4J_PASSWORD?.trim();
  if (neo4jUri && !neo4jPassword) {
    // No fallback to Neo4j's factory password: a store that accepts it is one nobody secured.
    logger?.warn({ backend: "neo4j", uri: neo4jUri },
      "EA_RULES_NEO4J_URI is set without EA_RULES_NEO4J_PASSWORD — the Neo4j store is not used");
  }
  if (neo4jUri && neo4jPassword) {
    provider = new Neo4jRulesProvider({
      uri: neo4jUri,
      username: process.env.EA_RULES_NEO4J_USER?.trim() || "neo4j",
      password: neo4jPassword,
      database: process.env.EA_RULES_NEO4J_DATABASE?.trim() || "neo4j",
      ttlMs:     Number(process.env.EA_RULES_TTL_MS) || 30_000,
      cachePath: process.env.EA_RULES_CACHE_PATH?.trim() || defaultNeo4jCachePath(),
      onLog: (level, msg, extra) => logger?.[level]({ ...extra, backend: "neo4j" }, msg),
    });
    logger?.info({ backend: "neo4j", uri: neo4jUri }, "rules store configured");
    return provider;
  }

  const mongoUri = process.env.EA_RULES_MONGO_URI?.trim();
  if (mongoUri) {
    provider = new MongoRulesProvider({
      uri: mongoUri,
      database:   process.env.EA_RULES_DB?.trim() || "ea_mcp",
      collection: process.env.EA_RULES_COLLECTION?.trim() || "rules",
      ttlMs:      Number(process.env.EA_RULES_TTL_MS) || 30_000,
      cachePath:  process.env.EA_RULES_CACHE_PATH?.trim() || defaultCachePath(),
      onLog: (level, msg, extra) => logger?.[level]({ ...extra, backend: "mongo" }, msg),
    });
    logger?.info({ backend: "mongo", database: process.env.EA_RULES_DB || "ea_mcp" }, "rules store configured");
    return provider;
  }

  const dir = process.env.EA_RULES_PATH?.trim();
  if (dir) {
    provider = new FileRulesProvider(path.resolve(dir));
    logger?.info({ backend: "file", dir }, "rules store configured");
    return provider;
  }

  logger?.info({}, "no rules store configured — using built-in layout defaults");
  return null;
}

/** Test seam: drop the memoised provider so the next call re-reads the environment. */
export async function resetRulesProvider(): Promise<void> {
  await provider?.close().catch(() => {});
  provider = null;
  resolved = false;
}

function isLayoutRuleData(value: unknown): value is LayoutRuleData {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<LayoutRuleData>;
  return typeof v.profile === "string" && !!v.sizes && !!v.padding;
}

/**
 * Layout numbers for one artifact profile: the built-in defaults with any stored rule
 * merged over them, field by field.
 *
 * Shallow-merging per field on purpose — a deployment that only wants wider requirement
 * boxes overrides `sizes` and still inherits measured padding and z-order, instead of
 * having to restate the whole document.
 */
export async function getLayoutRules(profile: string): Promise<LayoutRuleData> {
  const base = LAYOUT_DEFAULTS[profile] ?? LAYOUT_DEFAULTS.generic!;
  const store = getRulesProvider();
  if (!store) return base;

  let stored: RuleDoc[] = [];
  try {
    stored = await store.list(LAYOUT_CATEGORY);
  } catch {
    return base;   // store unreachable and no snapshot — defaults keep layout working
  }

  const match = stored.find(r => isLayoutRuleData(r.rule_data) && r.rule_data.profile === profile);
  if (!match || !isLayoutRuleData(match.rule_data)) return base;

  const override = match.rule_data;
  const merged: LayoutRuleData = {
    profile,
    sizes:   { ...base.sizes,   ...(override.sizes   ?? {}) },
    padding: { ...base.padding, ...(override.padding ?? {}) },
    gap:     override.gap    ?? base.gap,
    margin:  override.margin ?? base.margin,
    zOrder:  { ...base.zOrder, ...(override.zOrder ?? {}) },
  };

  // textSizing and blockAspectRatio are read by the ELK engine (see elk-layout.ts) and
  // decide how big a box gets for its label — which is what actually keeps captions
  // inside their boxes. Leaving them out of the merge silently pinned every deployment
  // to the built-in defaults: a stored rule tuning them had no effect at all.
  const textSizing = override.textSizing ?? base.textSizing;
  if (textSizing) merged.textSizing = { ...(base.textSizing ?? {}), ...textSizing };

  const frameTitle = override.frameTitle ?? base.frameTitle;
  if (frameTitle) merged.frameTitle = { ...(base.frameTitle ?? {}), ...frameTitle };

  const blockAspectRatio = override.blockAspectRatio ?? base.blockAspectRatio;
  if (blockAspectRatio !== undefined) merged.blockAspectRatio = blockAspectRatio;

  // Same trap as textSizing: a field the engine reads but the merge forgets is a rule that
  // silently does nothing.
  const sequence = override.sequence ?? base.sequence;
  if (sequence) merged.sequence = { ...(base.sequence ?? {}), ...sequence };

  const engine = override.engine ?? base.engine;
  if (engine) merged.engine = engine;
  const rows = override.rows ?? base.rows;
  if (rows) merged.rows = { ...(base.rows ?? {}), ...rows };

  // fixedSize wins over any textSizing inherited from the defaults: a stored rule that
  // says "these boxes are 200×70" must not get label-sized boxes because the built-in
  // profile happened to carry textSizing.
  const fixedSize = override.fixedSize ?? base.fixedSize;
  if (fixedSize) {
    merged.fixedSize = true;
    delete merged.textSizing;
  }

  return merged;
}

/**
 * The layer assignment a rows layout needs, read from the catalogue rule the profile
 * names. Returns null when the rule is absent or malformed — the caller then lays every
 * element out in one row rather than inventing layers the knowledge base did not state.
 */
export async function loadLayerCatalogue(ruleCode: string | undefined): Promise<LayerCatalogue | null> {
  if (!ruleCode) return null;
  const store = getRulesProvider();
  if (!store) return null;
  try {
    const rule = await store.get(ruleCode);
    const data = rule?.rule_data as Partial<LayerCatalogue> | undefined;
    if (!data || !Array.isArray(data.layers) || !Array.isArray(data.elements)) return null;
    return {
      layers: data.layers,
      elements: data.elements,
      ...(Array.isArray(data.stereotypePrefixes) ? { stereotypePrefixes: data.stereotypePrefixes } : {}),
    };
  } catch {
    return null;
  }
}

// ── Methodology navigation ───────────────────────────────────────────────────
// The two calls behind ea_rules_guidance. Both degrade rather than throw when the
// deployment has no graph: an agent that cannot reach the methodology should be told
// so and carry on, not be blocked.

/** True when the active store can be walked as a graph rather than only listed. */
export function getGraphStore(): Neo4jRulesProvider | null {
  const store = getRulesProvider();
  return store instanceof Neo4jRulesProvider ? store : null;
}

/**
 * Where to start — the root, its workflows and the step names. Names only: this is the
 * map, not the territory, and it exists so the next call can be specific.
 */
export async function getMethodologyOverview(): Promise<MethodologyOverview> {
  const graph = getGraphStore();
  if (graph) return graph.overview();

  const store = getRulesProvider();
  return {
    methodologies: [],
    methodology: null,
    workflows: [],
    principles: [],
    note: store
      ? `Backend "${store.backend}" stores rules as a flat list with no workflow graph. Use ea_rules_list to browse it, or set EA_RULES_NEO4J_URI for step-by-step guidance.`
      : "No rules store configured. Set EA_RULES_NEO4J_URI (preferred), EA_RULES_MONGO_URI or EA_RULES_PATH.",
  };
}

/**
 * Tokens too common to carry meaning in a task phrase. Matching on these would make
 * "create a diagram" pull in every rule in a flat store.
 */
const STOPWORDS = new Set([
  "a", "an", "the", "of", "for", "to", "in", "on", "and", "or", "with",
  "make", "create", "build", "generate", "draw", "do", "how", "i", "me", "my",
  "ea", "sparx", "diagram", "model", "new",
]);

function tokenise(phrase: string): string[] {
  return phrase.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2 && !STOPWORDS.has(t));
}

/**
 * Everything one step needs, and nothing from the steps around it.
 *
 * On the graph backend this walks the step's edges. On a flat store there are no steps,
 * so it degrades to a keyword match over the rule list and says so in `note` — a caller
 * that needs to know how much to trust the answer can see which it got, rather than
 * being handed a worse answer dressed up as the same one.
 */
export async function getStepGuidance(phrase: string, methodology?: string): Promise<StepGuidance> {
  const graph = getGraphStore();
  if (graph) return graph.step(phrase, methodology);

  const store = getRulesProvider();
  if (!store) {
    return {
      found: false, rules: [], elements: [], connectors: [],
      note: "No rules store configured. Set EA_RULES_NEO4J_URI (preferred), EA_RULES_MONGO_URI or EA_RULES_PATH.",
    };
  }

  const tokens = tokenise(phrase);
  const scored = (await store.list())
    .map(rule => {
      const haystack = [rule.rule_code, rule.rule_name, rule.rule_category, rule.rule_description]
        .filter(Boolean).join(" ").toLowerCase();
      return { rule, score: tokens.filter(t => haystack.includes(t)).length };
    })
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score);

  return {
    found: scored.length > 0,
    rules: scored.map(s => ({
      rule_code: s.rule.rule_code,
      rule_name: s.rule.rule_name,
      rule_category: s.rule.rule_category,
      ...(s.rule.rule_description ? { rule_description: s.rule.rule_description } : {}),
      ...(s.rule.rule_data !== undefined ? { rule_data: s.rule.rule_data } : {}),
      ...(s.rule.priority ? { priority: s.rule.priority } : {}),
      via: "step" as const,
    })),
    elements: [], connectors: [],
    note: `Backend "${store.backend}" has no workflow graph — matched on keywords instead, so element types, connector types and the next step are not available. Set EA_RULES_NEO4J_URI for step-scoped guidance.`,
  };
}


/**
 * The layout engine's POLICY — which types are containers, which connectors mean
 * ownership, how far to widen spacing on an overlap.
 *
 * Returns null when the store has nothing to say, which the caller reads as "keep the
 * built-in defaults". Same contract as getLayoutRules: a deployment with no rules still
 * lays diagrams out, it just cannot retune the engine without a redeploy.
 */
export async function loadEnginePolicy(): Promise<Partial<EnginePolicy> | null> {
  const store = getRulesProvider();
  if (!store) return null;
  try {
    const rule = await store.get(ENGINE_POLICY_RULE);
    const data = rule?.rule_data;
    if (!data || typeof data !== "object") return null;
    return data as Partial<EnginePolicy>;
  } catch {
    return null;   // store unreachable — defaults keep layout working
  }
}
