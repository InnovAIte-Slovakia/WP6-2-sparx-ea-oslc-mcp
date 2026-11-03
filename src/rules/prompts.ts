/**
 * Assistant prompts from the knowledge base, exposed as MCP **prompts**.
 *
 * A modelling assistant needs instructions — how to review a diagram, how to design from
 * requirements — and those are knowledge, not code. They live in the same store as the
 * methodology (rule_category "assistant_prompt", owned by the assistant branch, seeded from
 * rules-seed/assistant/), so there is one knowledge base with one access path. Any MCP client
 * gets them through prompts/list and prompts/get: the bundled assistant (assistant/), Claude
 * Desktop or LibreChat alike. Editing one is an ea_rules_upsert, not a release.
 *
 * What to model stays in the methodology; a prompt says how to work and points the agent at
 * ea_rules_guidance for the rest.
 *
 * MCP has no system role: a prompt of kind "system" is returned as one user message, and a
 * client that wants it as its system prompt (the bundled assistant does) uses the text as such.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode, GetPromptRequestSchema, GetPromptResult, ListPromptsRequestSchema, McpError, Prompt,
} from "@modelcontextprotocol/sdk/types.js";
import { getRulesProvider } from "./index.js";
import { RuleDoc } from "./types.js";

export const PROMPT_CATEGORY = "assistant_prompt";

export interface PromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

/** rule_data of an assistant_prompt rule. */
export interface PromptRuleData {
  /** The MCP prompt name, e.g. "review_diagram". */
  name: string;
  title?: string;
  /** "system": meant as a client's system prompt. Default "user": a template the user sends. */
  kind?: "system" | "user";
  arguments?: PromptArgument[];
  /** Text with {{argument}} placeholders. */
  template: string;
  /**
   * The tools a client working by this prompt uses, passed on in the prompt's _meta. The bundled
   * assistant takes its tool selection from its system prompt, so it is knowledge-base data too.
   */
  tools?: PromptTools;
}

/** Tool selection for a client: names only. Whether a tool changes the model is the server's to say. */
export interface PromptTools {
  read?: string[];
  write?: string[];
  uncut?: string[];
}

const TOOL_LISTS = ["read", "write", "uncut"] as const;

/** What is wrong with a prompt's tool selection; empty when it is absent or well-formed. */
export function toolSelectionProblems(prompt: PromptRuleData): string[] {
  if (prompt.tools === undefined) return [];
  if (typeof prompt.tools !== "object" || prompt.tools === null) return ["tools must be an object"];
  return TOOL_LISTS.flatMap(list => {
    const names = prompt.tools![list];
    return names === undefined || (Array.isArray(names) && names.every(n => typeof n === "string" && n.length > 0))
      ? [] : [`tools.${list} must be a list of tool names`];
  });
}

/** The prompt's _meta: its kind, the rule it comes from and, when it has one, its tool selection. */
function metaOf(rule: RuleDoc, prompt: PromptRuleData): Record<string, unknown> {
  const tools = prompt.tools && Object.fromEntries(TOOL_LISTS.filter(l => prompt.tools![l]).map(l => [l, prompt.tools![l]]));
  return { kind: prompt.kind ?? "user", ruleCode: rule.rule_code, ...(tools ? { tools } : {}) };
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The prompt carried by a rule, or null when the rule is not a well-formed prompt. */
export function promptOf(rule: RuleDoc): PromptRuleData | null {
  const data = rule.rule_data as Partial<PromptRuleData> | undefined;
  if (!data || typeof data.name !== "string" || typeof data.template !== "string") return null;
  return data as PromptRuleData;
}

/** Placeholders the template uses that its arguments do not declare — a seed error, not a runtime one. */
export function undeclaredPlaceholders(prompt: PromptRuleData): string[] {
  const declared = new Set((prompt.arguments ?? []).map(a => a.name));
  const used = [...prompt.template.matchAll(PLACEHOLDER)].map(m => m[1]!);
  return [...new Set(used.filter(name => !declared.has(name)))];
}

/**
 * Fill the placeholders. A missing required argument is the caller's mistake and is refused;
 * a missing optional one becomes empty text.
 */
export function renderPrompt(prompt: PromptRuleData, args: Record<string, string> = {}): string {
  const missing = (prompt.arguments ?? []).filter(a => a.required && !args[a.name]?.trim()).map(a => a.name);
  if (missing.length) {
    throw new McpError(ErrorCode.InvalidParams, `Prompt "${prompt.name}" needs: ${missing.join(", ")}.`);
  }
  return prompt.template.replace(PLACEHOLDER, (_, name: string) => args[name] ?? "").trim();
}

export function toMcpPrompt(rule: RuleDoc, prompt: PromptRuleData): Prompt {
  return {
    name: prompt.name,
    ...(prompt.title ? { title: prompt.title } : {}),
    description: rule.rule_description ?? rule.rule_name,
    ...(prompt.arguments?.length
      ? { arguments: prompt.arguments.map(a => ({ name: a.name, ...(a.description ? { description: a.description } : {}), required: !!a.required })) }
      : {}),
    _meta: metaOf(rule, prompt),
  };
}

async function loadPrompts(): Promise<Array<{ rule: RuleDoc; prompt: PromptRuleData }>> {
  const provider = getRulesProvider();
  if (!provider) return [];
  const rules = await provider.list(PROMPT_CATEGORY);
  return rules.flatMap(rule => {
    const prompt = promptOf(rule);
    return prompt ? [{ rule, prompt }] : [];
  });
}

/**
 * Serve prompts/list and prompts/get straight from the store. Registered through the low-level
 * handlers rather than McpServer.registerPrompt: the set of prompts is data and can change
 * between two calls, which a one-time registration at startup could not follow.
 */
export function registerAssistantPrompts(server: McpServer): void {
  server.server.registerCapabilities({ prompts: {} });

  server.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: (await loadPrompts()).map(({ rule, prompt }) => toMcpPrompt(rule, prompt)),
  }));

  server.server.setRequestHandler(GetPromptRequestSchema, async (request): Promise<GetPromptResult> => {
    const found = (await loadPrompts()).find(({ prompt }) => prompt.name === request.params.name);
    if (!found) throw new McpError(ErrorCode.InvalidParams, `No prompt named "${request.params.name}".`);
    const { rule, prompt } = found;
    return {
      description: rule.rule_description ?? rule.rule_name,
      messages: [{ role: "user", content: { type: "text", text: renderPrompt(prompt, request.params.arguments ?? {}) } }],
      _meta: metaOf(rule, prompt),
    };
  });
}
