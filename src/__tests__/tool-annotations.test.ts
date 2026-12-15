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
import { WRITE_TARGETS } from "../write-scope.js";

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
    for (const name of ["ea_create_element", "ea_create_connector", "auto_layout_diagram", "ea_update_resource",
      // It sends POST, PUT and DELETE too: marked read-only, it got past EA_READ_ONLY_MODE.
      "ea_raw_request"]) {
      assert.equal(readOnly(name), false, name);
    }
    // Every write tool says what it writes, so the write scope can check it; one without a rule
    // would be refused under every scope, and quietly unchecked if the default were to let it pass.
    const unscoped = tools.filter(t => t.annotations?.readOnlyHint === false && !(t.name in WRITE_TARGETS)).map(t => t.name);
    assert.deepEqual(unscoped, []);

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

describe("write tools and PCS's answer", () => {
  const OSLC_400 = '<?xml version="1.0" encoding="UTF-8"?><rdf:RDF xmlns:oslc="http://open-services.net/ns/core#"><oslc:Error>' +
    "<oslc:statusCode>400</oslc:statusCode><oslc:message>Deleting specified Resource/Resource Feature is not supported</oslc:message></oslc:Error></rdf:RDF>";

  async function connected(status: number, data: string) {
    process.env.EA_TOOLSETS = "status,discovery,read,write,raw";
    process.env.EA_PCS_BASE_URL ??= "https://pcs.invalid";
    const config = loadConfig([]);
    const pcs = new EaPcsClient(config);
    (pcs as any).request = async (input: { path: string }) =>
      ({ url: `https://pcs.invalid${input.path}`, status, statusText: "", headers: {}, contentType: "application/rdf+xml", data });
    (pcs as any).ensureToken = async () => "token";
    const server = new McpServer({ name: "test", version: "0" });
    registerEnabledTools(server, { client: pcs, config });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    return client;
  }
  const text = (r: any) => (r.content as Array<{ text?: string }>).map(c => c.text ?? "").join("\n");

  it("fails a write PCS refused, with PCS's message, instead of reporting it done", async () => {
    const client = await connected(400, OSLC_400);
    const r = await client.callTool({ name: "ea_delete_resource", arguments: { path: "/DemoModel/oslc/am/resource/con_{00000000-0000-0000-0000-000000000001}/" } });
    assert.equal(r.isError, true);
    assert.match(text(r), /ea_delete_resource failed: PCS refused it with HTTP 400: Deleting specified Resource\/Resource Feature is not supported\./);
    const allocation = await client.callTool({ name: "ea_create_resource_allocation", arguments: {
      resourceIdentifier: "el_{00000000-0000-0000-0000-000000000002}", resourceName: "Analytik", role: "Business Analyst", startDate: "2026-12-01", endDate: "2026-12-31" } });
    assert.equal(allocation.isError, true);
    await client.close();
  });

  it("leaves a write PCS accepted, and ea_raw_request's answer, as they were", async () => {
    const ok = await connected(201, "<rdf:RDF/>");
    const r = await ok.callTool({ name: "ea_create_resource_allocation", arguments: {
      resourceIdentifier: "el_{00000000-0000-0000-0000-000000000002}", resourceName: "Analytik", role: "Business Analyst", startDate: "2026-12-01", endDate: "2026-12-31" } });
    assert.notEqual(r.isError, true);
    await ok.close();
    const refused = await connected(400, OSLC_400);
    const raw = await refused.callTool({ name: "ea_raw_request", arguments: { method: "DELETE", path: "/DemoModel/oslc/am/resource/x/" } });
    assert.notEqual(raw.isError, true);
    assert.match(text(raw), /"status": 400/);
    await refused.close();
  });

  it("requires an allocation's role and dates, which PCS refuses to do without", async () => {
    const client = await connected(201, "<rdf:RDF/>");
    const r = await client.callTool({ name: "ea_create_resource_allocation", arguments: {
      resourceIdentifier: "el_{00000000-0000-0000-0000-000000000002}", resourceName: "Analytik" } });
    assert.equal(r.isError, true);
    for (const field of ["role", "startDate", "endDate"]) assert.match(text(r), new RegExp(field));
    await client.close();
  });
});
