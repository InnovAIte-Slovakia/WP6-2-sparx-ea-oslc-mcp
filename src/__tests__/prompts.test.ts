import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  PROMPT_CATEGORY, PromptRuleData, promptOf, renderPrompt, toMcpPrompt, toolSelectionProblems, undeclaredPlaceholders,
} from "../rules/prompts.js";
import { RuleDoc } from "../rules/types.js";

const review: PromptRuleData = {
  name: "review_diagram",
  arguments: [{ name: "diagram", required: true }, { name: "focus" }],
  template: "Review {{diagram}}.{{ focus }}",
};

const rule = (data: unknown): RuleDoc => ({
  rule_code: "ASSISTANT-X", rule_name: "X", rule_category: PROMPT_CATEGORY, rule_data: data,
});

describe("renderPrompt", () => {
  it("fills placeholders, tolerating spaces inside the braces", () => {
    assert.equal(renderPrompt(review, { diagram: "dg_{1}", focus: " Layout only." }), "Review dg_{1}. Layout only.");
  });

  it("leaves a missing optional argument empty", () => {
    assert.equal(renderPrompt(review, { diagram: "dg_{1}" }), "Review dg_{1}.");
  });

  it("refuses a missing or blank required argument with InvalidParams", () => {
    assert.throws(() => renderPrompt(review, {}), (e: unknown) => e instanceof McpError && /needs: diagram/.test(e.message));
    assert.throws(() => renderPrompt(review, { diagram: "  " }), McpError);
  });
});

describe("undeclaredPlaceholders", () => {
  it("names placeholders the arguments do not declare", () => {
    assert.deepEqual(undeclaredPlaceholders({ name: "p", template: "{{a}} {{b}} {{a}}", arguments: [{ name: "a" }] }), ["b"]);
    assert.deepEqual(undeclaredPlaceholders(review), []);
  });
});

describe("promptOf / toMcpPrompt", () => {
  it("rejects a rule without a name or template", () => {
    assert.equal(promptOf(rule({ name: "x" })), null);
    assert.equal(promptOf(rule(undefined)), null);
  });

  it("maps to an MCP prompt with its kind and source rule", () => {
    const mcp = toMcpPrompt(rule(review), review);
    assert.equal(mcp.name, "review_diagram");
    assert.deepEqual(mcp.arguments, [{ name: "diagram", required: true }, { name: "focus", required: false }]);
    assert.deepEqual(mcp._meta, { kind: "user", ruleCode: "ASSISTANT-X" });
  });

  it("passes a tool selection on in _meta, without its comment", () => {
    const system: PromptRuleData = { name: "s", kind: "system", template: "t",
      tools: { read: ["ea_status"], write: ["ea_create_element"], ...({ _comment: "why" } as object) } };
    assert.deepEqual(toMcpPrompt(rule(system), system)._meta,
      { kind: "system", ruleCode: "ASSISTANT-X", tools: { read: ["ea_status"], write: ["ea_create_element"] } });
  });
});

describe("toolSelectionProblems", () => {
  it("accepts no selection or lists of names, and names a malformed list", () => {
    assert.deepEqual(toolSelectionProblems(review), []);
    assert.deepEqual(toolSelectionProblems({ ...review, tools: { read: ["a"], uncut: [] } }), []);
    assert.deepEqual(toolSelectionProblems({ ...review, tools: { read: "a" as never, write: [""] } }),
      ["tools.read must be a list of tool names", "tools.write must be a list of tool names"]);
  });
});

describe("the shipped assistant prompts", () => {
  const seed = JSON.parse(readFileSync(new URL("../../rules-seed/assistant/rules.json", import.meta.url), "utf8"));
  // The assistant pack also carries the server's own texts (server-texts.test.ts).
  const rules: RuleDoc[] = (seed.rules as RuleDoc[]).filter(r => r.rule_category !== "server_text");

  it("are all well-formed prompts with unique names and declared placeholders", () => {
    const names = new Set<string>();
    for (const r of rules) {
      assert.equal(r.rule_category, PROMPT_CATEGORY, r.rule_code);
      const prompt = promptOf(r);
      assert.ok(prompt, `${r.rule_code} is a prompt`);
      assert.ok(!names.has(prompt.name), `${prompt.name} is unique`);
      names.add(prompt.name);
      assert.deepEqual(undeclaredPlaceholders(prompt), [], prompt.name);
    }
  });

  it("include exactly one system prompt, which the bundled assistant asks for by name", () => {
    const systems = rules.map(promptOf).filter(p => p?.kind === "system");
    assert.deepEqual(systems.map(p => p!.name), ["assistant_system"]);
  });

  it("give the system prompt a well-formed tool selection that reads and writes", () => {
    const system = rules.map(promptOf).find(p => p?.kind === "system")!;
    assert.deepEqual(toolSelectionProblems(system), []);
    assert.ok(system.tools?.read?.includes("ea_rules_guidance"));
    assert.ok(system.tools?.write?.includes("ea_create_element"));
    assert.deepEqual(system.tools?.read?.filter(name => system.tools?.write?.includes(name)), []);
  });
});
