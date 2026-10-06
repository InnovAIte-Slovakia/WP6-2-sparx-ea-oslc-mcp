/**
 * Modelling rules exposed as MCP **resources**.
 *
 * The rules tools (ea_rules_*) already reach the same data, but a tool only runs when the
 * MODEL decides to call it — and sometimes it doesn't. A resource is application-controlled:
 * the client can attach it to the context up front, or the user can pick it explicitly. For
 * a methodology the agent is supposed to follow, that is the right primitive.
 *
 * Same provider, same connection, same hot reload — this is only a second surface onto it.
 *
 *   ea-rules://                        index: which categories exist
 *   ea-rules://{category}              every rule in a category
 *   ea-rules://{category}/{ruleCode}   one rule in full
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getRulesProvider } from "./index.js";
import { RuleDoc } from "./types.js";

const SCHEME = "ea-rules://";

function jsonContent(uri: URL, payload: unknown) {
  return {
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(payload, null, 2) }]
  };
}

/** One category as a listable resource entry. */
function categoryEntry(category: string, count: number) {
  return {
    uri: `${SCHEME}${category}`,
    name: `Modelling rules — ${category}`,
    description: `${count} rule(s) in the "${category}" category`,
    mimeType: "application/json"
  };
}

function summarise(rule: RuleDoc) {
  return {
    rule_code: rule.rule_code,
    rule_name: rule.rule_name,
    rule_category: rule.rule_category,
    ...(rule.priority ? { priority: rule.priority } : {}),
    ...(rule.rule_description ? { rule_description: rule.rule_description } : {}),
    rule_data: rule.rule_data
  };
}

/**
 * Registers the rules resources. Safe to call when no store is configured — the index then
 * reports that plainly instead of failing, so a client listing resources still gets a valid
 * (if empty) answer.
 */
export function registerRulesResources(server: McpServer): void {
  server.registerResource(
    "ea-rules-index",
    SCHEME,
    {
      title: "Modelling rules — index",
      description: "Which rule categories this deployment carries. Read a category URI for its rules.",
      mimeType: "application/json"
    },
    async (uri: URL) => {
      const store = getRulesProvider();
      if (!store) {
        return jsonContent(uri, {
          configured: false,
          note: "No rules store configured. Set EA_RULES_MONGO_URI or EA_RULES_PATH."
        });
      }
      const rules = await store.list();
      const counts = new Map<string, number>();
      for (const r of rules) counts.set(r.rule_category, (counts.get(r.rule_category) ?? 0) + 1);
      return jsonContent(uri, {
        backend: store.backend,
        total: rules.length,
        categories: [...counts.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([category, count]) => ({ category, count, uri: `${SCHEME}${category}` }))
      });
    }
  );

  server.registerResource(
    "ea-rules-category",
    new ResourceTemplate(`${SCHEME}{category}`, {
      // Enumerated from the store at request time, so a category added in Mongo shows up
      // in resources/list without a code change.
      list: async () => {
        const store = getRulesProvider();
        if (!store) return { resources: [] };
        const rules = await store.list();
        const counts = new Map<string, number>();
        for (const r of rules) counts.set(r.rule_category, (counts.get(r.rule_category) ?? 0) + 1);
        return {
          resources: [...counts.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([category, count]) => categoryEntry(category, count))
        };
      }
    }),
    {
      title: "Modelling rules by category",
      description: "Every rule in one category, with its full rule_data payload.",
      mimeType: "application/json"
    },
    async (uri: URL, variables) => {
      const store = getRulesProvider();
      if (!store) return jsonContent(uri, { configured: false, rules: [] });
      const category = String(variables.category);
      const rules = await store.list(category);
      return jsonContent(uri, { category, count: rules.length, rules: rules.map(summarise) });
    }
  );

  server.registerResource(
    "ea-rules-rule",
    new ResourceTemplate(`${SCHEME}{category}/{ruleCode}`, { list: undefined }),
    {
      title: "Modelling rule",
      description: "A single rule in full, addressed by category and rule_code.",
      mimeType: "application/json"
    },
    async (uri: URL, variables) => {
      const store = getRulesProvider();
      if (!store) return jsonContent(uri, { configured: false, found: false });
      const ruleCode = String(variables.ruleCode);
      const rule = await store.get(ruleCode);
      if (!rule) return jsonContent(uri, { found: false, ruleCode });
      return jsonContent(uri, { found: true, rule });
    }
  );
}
