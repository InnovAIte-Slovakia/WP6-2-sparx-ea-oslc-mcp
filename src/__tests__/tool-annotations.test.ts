/**
 * Every registered tool says whether it changes the model. The bundled assistant runs the tools it
 * reads with without asking the user, so it trusts this hint, not its own list, for that boundary.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../config.js";
import { EaPcsClient } from "../ea-client.js";
import { registerEnabledTools } from "../tools.js";

describe("tool annotations", () => {
  it("mark every tool read-only exactly when it does not change the model", async () => {
    process.env.EA_TOOLSETS = "status,discovery,read,write,raw,db,rules";
    process.env.EA_PCS_BASE_URL ??= "https://pcs.invalid";
    const config = loadConfig([]);
    const server = new McpServer({ name: "test", version: "0" });
    const { enabledTools } = registerEnabledTools(server, { client: new EaPcsClient(config), config });

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    await client.close();

    assert.equal(tools.length, enabledTools.length);
    const readOnly = (name: string) => tools.find(t => t.name === name)?.annotations?.readOnlyHint;
    for (const tool of tools) assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", tool.name);
    for (const name of ["ea_status", "ea_get_element_details", "ea_db_render_diagram", "ea_rules_guidance", "ea_check_write"]) {
      assert.equal(readOnly(name), true, name);
    }
    for (const name of ["ea_create_element", "ea_create_connector", "auto_layout_diagram", "ea_update_resource"]) {
      assert.equal(readOnly(name), false, name);
    }

    // A client that checks a call against the published schema (the assistant, before it shows a
    // card) refuses a diagram identifier that is not one: "DemoModel" failed only once approved.
    for (const name of ["auto_layout_diagram", "analyze_diagram"]) {
      const property = (tools.find(t => t.name === name)?.inputSchema.properties as Record<string, { pattern?: string }>)
        ?.diagramIdentifier;
      assert.ok(property?.pattern, name);
      const pattern = new RegExp(property.pattern!, "i");
      assert.ok(pattern.test("dg_{0B9B9F2C-6D4E-4c1a-9C1E-1A2B3C4D5E6F}") && !pattern.test("DemoModel"), name);
    }
    // The same for a connector's direction: "outgoing" failed four approved cards in a C4 run.
    const direction = (tools.find(t => t.name === "ea_create_connector")?.inputSchema.properties as Record<string, { enum?: string[] }>)
      ?.direction;
    assert.ok(direction?.enum?.includes("Source -> Destination") && !direction.enum.includes("outgoing"));
  });
});
