/**
 * The whole path of a user session through the MCP server, with Pro Cloud Server stubbed:
 * sign in, call tools with the session, and what happens without one. Under EA_REQUIRE_SESSION
 * the service account must never be used for a user's call.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../config.js";
import { EaPcsClient } from "../ea-client.js";
import { registerEnabledTools } from "../tools.js";
import { contextFromHeaders, runInRequestContext, type RequestContext } from "../request-context.js";
import { attachSession, resetSessions } from "../session-login.js";
import { createEaDbClient } from "../db-client.js";

const SERVICE = "{SERVICE-TOKEN}";
const USER = "{USER-TOKEN}";
const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

async function setup(requireSession: boolean, pcsAnswer: { status: number; data: string } = { status: 200, data: "<rdf:RDF/>" }) {
  process.env.EA_TOOLSETS = "status,discovery,read,write,rules";
  process.env.EA_PCS_BASE_URL ??= "https://pcs.invalid";
  process.env.EA_REQUIRE_SESSION = String(requireSession);
  const config = loadConfig([]);
  delete process.env.EA_REQUIRE_SESSION;
  const pcs = new EaPcsClient({ ...config, token: SERVICE, modelName: "DemoModel", username: "svc", password: "svc-pw" } as any);
  const used: Array<string | undefined> = [];
  const logins: string[] = [];
  (pcs as any).requestOnce = async (input: { path: string }) => {
    used.push(pcs.getToken());
    return { url: `https://pcs.invalid${input.path}`, status: pcsAnswer.status, statusText: "", headers: {}, contentType: "application/rdf+xml", data: pcsAnswer.data };
  };
  (pcs as any).login = async (username?: string, password?: string) => {
    logins.push(username ?? "(configured)");
    const ok = username === "jan.novak" && password === "right";
    return { token: ok ? USER : null, sessionCookie: null, strategy: "stub", attempts: [],
      response: { url: "https://pcs.invalid/DemoModel/oslc/am/login/", status: ok ? 200 : 401, statusText: "", headers: {}, contentType: "",
        data: ok ? `<ss:useridentifier>${USER}</ss:useridentifier>`
          : username === "nobody" ? "<ss:login><ss:validuser>false</ss:validuser></ss:login>"
          : "<oslc:message>Invalid user name or password</oslc:message>" } };
  };
  const server = new McpServer({ name: "test", version: "0" });
  registerEnabledTools(server, { client: pcs, config });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(clientSide);

  // One HTTP request: the context index.ts builds from its headers, then the tool call inside it.
  const call = async (h: Record<string, string>, name: string, args: Record<string, unknown> = {}) => {
    // Exactly as index.ts builds it: a request with no X-EA-* header is not isolated by itself.
    const context: RequestContext = { ...contextFromHeaders(headers(h)), clientId: h["client"] ?? "assistant" };
    await attachSession({ client: pcs, config }, context, headers(h));
    const r: any = await runInRequestContext(context, () => mcp.callTool({ name, arguments: args }));
    const text = (r.content as Array<{ text?: string }>).map(c => c.text ?? "").join("\n");
    let json: any = null;
    try { json = JSON.parse((r.content as Array<{ text?: string }>)[0]?.text ?? ""); } catch { /* not JSON */ }
    return { isError: r.isError === true, text, json };
  };
  return { call, used, logins, pcs, close: () => mcp.close() };
}

describe("user sessions through the MCP server", () => {
  beforeEach(() => resetSessions());

  it("refuses every EA tool without a session and never uses the service account", async () => {
    const t = await setup(true);
    for (const name of ["ea_list_packages", "ea_get_nested_resources", "ea_create_package"]) {
      const args = name === "ea_get_nested_resources" ? { resourceIdentifier: "pk_{00000000-0000-0000-0000-000000000000}" }
        : name === "ea_create_package" ? { name: "X", parentResourceIdentifier: "pk_{00000000-0000-0000-0000-000000000000}" } : {};
      const r = await t.call({}, name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.text, /No EA session: sign in with ea_login/, name);
    }
    assert.deepEqual(t.used, [], "nothing reached PCS");
    assert.deepEqual(t.logins, [], "no auto-login with the service account");
    const status = await t.call({}, "ea_status");
    assert.equal(status.isError, false, "the server's own status needs no session");
    // Even outside the tool guard, a session-bound request never sees the service account's token.
    assert.equal(runInRequestContext({ isolated: false, requireSession: true }, () => t.pcs.getToken()), undefined);
    assert.equal(t.pcs.getToken(), SERVICE, "outside a request (STDIO) the configured account as before");
    const bare = await t.call({ "x-ea-token": USER }, "ea_list_packages");
    assert.match(bare.text, /X-EA-Token is not accepted here/);
    await t.close();
  });

  it("signs a user in, returns only a session id, and then works as that user", async () => {
    const t = await setup(true);
    const login = await t.call({}, "ea_login", { username: "jan.novak", password: "right" });
    assert.equal(login.isError, false, login.text);
    assert.match(login.json.sessionId, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(login.json.user, "jan.novak");
    assert.doesNotMatch(login.text, /USER-TOKEN|right|SERVICE-TOKEN/, "neither token nor password comes back");

    const list = await t.call({ "x-ea-session": login.json.sessionId }, "ea_list_packages");
    assert.equal(list.isError, false, list.text);
    assert.deepEqual(t.used, [USER], "PCS saw the user's token");

    const other = await t.call({ "x-ea-session": login.json.sessionId, client: "chat" }, "ea_list_packages");
    assert.match(other.text, /expired or is unknown/, "another application cannot use the session");

    const out = await t.call({ "x-ea-session": login.json.sessionId }, "ea_logout");
    assert.equal(out.json.ended, true);
    const after = await t.call({ "x-ea-session": login.json.sessionId }, "ea_list_packages");
    assert.match(after.text, /expired or is unknown/);
    assert.deepEqual(t.used, [USER]);
    await t.close();
  });

  it("signs a stateless client in from its headers, once, and reuses the session", async () => {
    const t = await setup(true);
    const h = { client: "chat", "x-ea-user": "jan.novak", "x-ea-password": "right" };
    assert.equal((await t.call(h, "ea_list_packages")).isError, false);
    assert.equal((await t.call(h, "ea_list_packages")).isError, false);
    assert.deepEqual(t.logins, ["jan.novak"], "signed in once");
    assert.deepEqual(t.used, [USER, USER]);
    const wrong = await t.call({ ...h, "x-ea-password": "wrong" }, "ea_list_packages");
    assert.match(wrong.text, /EA refused the sign-in for jan\.novak \(HTTP 401\): Invalid user name or password/);
    assert.doesNotMatch(wrong.text, /wrong/);
    const unknown = await t.call({ client: "chat", "x-ea-user": "nobody", "x-ea-password": "pw" }, "ea_list_packages");
    assert.match(unknown.text, /PCS checks the user's EA password, not the domain password/, "PCS's validuser=false said in words");
    await t.close();
  });

  it("refuses a sign-in without the user's own credentials, and slows repeated wrong passwords", async () => {
    const t = await setup(true);
    const none = await t.call({}, "ea_login", {});
    assert.match(none.text, /own EA user name and password/);
    for (let i = 0; i < 5; i++) await t.call({}, "ea_login", { username: "jan.novak", password: "wrong" });
    const blocked = await t.call({}, "ea_login", { username: "jan.novak", password: "right" });
    assert.match(blocked.text, /Too many failed sign-ins for jan\.novak/);
    assert.deepEqual(t.logins.filter(u => u === "(configured)"), [], "the service account was never tried");
    assert.equal(t.logins.length, 5, "the blocked attempt never reached PCS");
    await t.close();
  });

  it("says whose problem a refusal is: the account's rights", async () => {
    const t = await setup(true, { status: 403, data: "<oslc:message>Access denied</oslc:message>" });
    const login = await t.call({}, "ea_login", { username: "jan.novak", password: "right" });
    const r = await t.call({ "x-ea-session": login.json.sessionId }, "ea_list_packages");
    assert.equal(r.isError, true);
    assert.match(r.text, /PCS refused it with HTTP 403\. Your EA account has no permission for this\. Ask EA support/);
    const read = await t.call({ "x-ea-session": login.json.sessionId }, "ea_get_item_details", { path: "/DemoModel/oslc/am/resource/el_{00000000-0000-0000-0000-000000000000}/" });
    assert.match(read.text, /HTTP 403: Access denied\. Your EA account has no permission/, "PCS's own words where the tool returns them");
    await t.close();
  });

  it("without EA_REQUIRE_SESSION keeps today's behaviour, and still gives a client its own token", async () => {
    const t = await setup(false);
    assert.equal((await t.call({}, "ea_list_packages")).isError, false);
    assert.deepEqual(t.used, [SERVICE], "no session required: the service account as before");
    const login = await t.call({}, "ea_login", { username: "jan.novak", password: "right" });
    assert.ok(login.json.sessionId);
    assert.equal(login.json.token, USER, "until the client moves to X-EA-Session");
    await t.close();
  });

  it("gives the db toolset the session's SQL login and nothing else", () => {
    const cfg = { server: "sql", database: "DemoModel", user: "svc", password: "svc-pw" };
    assert.throws(() => runInRequestContext({ isolated: true, requireSession: true }, () => createEaDbClient(cfg)), /No EA session/);
    const own = runInRequestContext({ isolated: true, requireSession: true, dbUser: "CORP\\jan", dbPassword: "pw" },
      () => createEaDbClient(cfg, undefined, "model-made-up"))!;
    assert.deepEqual([(own as any).cfg.user, (own as any).cfg.password], ["CORP\\jan", "pw"], "a passed password cannot swap identities");
    const legacy = createEaDbClient(cfg)!;
    assert.deepEqual([(legacy as any).cfg.user, (legacy as any).cfg.password], ["svc", "svc-pw"]);
  });
});
