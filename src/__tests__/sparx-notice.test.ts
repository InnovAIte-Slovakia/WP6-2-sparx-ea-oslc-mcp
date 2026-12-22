/**
 * Sparx Systems asks a third-party tool that writes the repository database to tell its user that
 * such writes are not approved by Sparx and may affect the support agreement. Wherever the db
 * toolset is announced, that sentence has to be there.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../config.js";
import { EaPcsClient } from "../ea-client.js";
import { SPARX_DB_NOTICE, dbToolsetNotice, registerEnabledTools } from "../tools.js";

async function connected(toolsets: string) {
  process.env.EA_TOOLSETS = toolsets;
  process.env.EA_PCS_BASE_URL ??= "https://pcs.invalid";
  const config = loadConfig([]);
  const server = new McpServer({ name: "test", version: "0" });
  registerEnabledTools(server, { client: new EaPcsClient(config), config });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

describe("Sparx notice for direct database access", () => {
  it("says what Sparx asks to be said", () => {
    assert.match(SPARX_DB_NOTICE, /not approved by Sparx Systems/);
    assert.match(SPARX_DB_NOTICE, /support agreement/);
  });

  it("warns at start-up only when the db toolset is on", () => {
    assert.equal(dbToolsetNotice(new Set(["status", "read", "db"])), SPARX_DB_NOTICE);
    assert.equal(dbToolsetNotice(new Set(["status", "read", "write"])), null);
  });

  it("is in ea_get_capabilities and in the description of ea_db_status", async () => {
    const client = await connected("status,db");
    try {
      const caps = await client.callTool({ name: "ea_get_capabilities", arguments: {} });
      const text = (caps.content as Array<{ text: string }>)[0]!.text;
      assert.equal(JSON.parse(text).db.notice, SPARX_DB_NOTICE);
      const { tools } = await client.listTools();
      assert.ok(tools.find(t => t.name === "ea_db_status")?.description?.includes(SPARX_DB_NOTICE));
    } finally {
      await client.close();
    }
  });
});
