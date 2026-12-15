/**
 * EA_OSLC_AUTH=sql-gated: the user is proven by signing in to SQL Server with their domain
 * password, and OSLC runs through the service account but only within that SQL login's rights on
 * the model. SQL Server and Pro Cloud Server are stubbed.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../config.js";
import { EaPcsClient } from "../ea-client.js";
import { EaDbClient } from "../db-client.js";
import { registerEnabledTools } from "../tools.js";
import { runInRequestContext, type RequestContext } from "../request-context.js";
import { attachSession, resetSessions } from "../session-login.js";

const SERVICE = "{SERVICE-TOKEN}";
const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

// SQL Server, stubbed at EaDbClient.runQuery: whether the user can connect, and their roles.
const sql = { connects: true, reader: true, writer: true, owner: false };
const originalRunQuery = (EaDbClient.prototype as any).runQuery;

async function setup() {
  process.env.EA_PCS_BASE_URL ??= "https://pcs.invalid";
  process.env.EA_TOOLSETS = "status,discovery,read,write,db,rules";
  process.env.EA_REQUIRE_SESSION = "true";
  process.env.EA_OSLC_AUTH = "sql-gated";
  process.env.EA_DB_SERVER = "sql.invalid";
  process.env.EA_DB_DOMAIN = "CORP";
  const config = loadConfig([]);
  for (const k of ["EA_REQUIRE_SESSION", "EA_OSLC_AUTH", "EA_DB_SERVER", "EA_DB_DOMAIN"]) delete process.env[k];

  const pcs = new EaPcsClient({ ...config, token: undefined, modelName: "DemoModel", username: "svc", password: "svc-pw" } as any);
  const oslcTokens: Array<string | undefined> = [];
  const bodies: string[] = [];
  (pcs as any).requestOnce = async (input: { path: string; body?: string }) => {
    oslcTokens.push(pcs.getToken());
    if (input.body) bodies.push(input.body);
    return { url: `https://pcs.invalid${input.path}`, status: 200, statusText: "", headers: {}, contentType: "application/rdf+xml", data: "<rdf:RDF/>" };
  };
  // Only the service account (no user name) signs in to PCS in sql-gated mode.
  (pcs as any).login = async (username?: string) => {
    const service = username === undefined || username === "svc";
    return { token: service ? SERVICE : null, sessionCookie: null, strategy: "stub", attempts: [],
      response: { url: "", status: service ? 200 : 422, statusText: "", headers: {}, contentType: "",
        data: service ? `<ss:useridentifier>${SERVICE}</ss:useridentifier>` : "<ss:login><ss:validuser>false</ss:validuser></ss:login>" } };
  };

  const server = new McpServer({ name: "test", version: "0" });
  registerEnabledTools(server, { client: pcs, config });
  const [c, srv] = InMemoryTransport.createLinkedPair();
  await server.connect(srv);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(c);

  const call = async (h: Record<string, string>, name: string, args: Record<string, unknown> = {}) => {
    const context: RequestContext = { ...{ isolated: true }, clientId: h["client"] ?? "assistant", ...(h["x-ea-model"] ? { model: h["x-ea-model"] } : {}) };
    await attachSession({ client: pcs, config }, context, headers(h));
    const r: any = await runInRequestContext(context, () => mcp.callTool({ name, arguments: args }));
    const text = (r.content as Array<{ text?: string }>).map(c => c.text ?? "").join("\n");
    let json: any = null; try { json = JSON.parse((r.content as Array<{ text?: string }>)[0]?.text ?? ""); } catch { /* */ }
    return { isError: r.isError === true, text, json };
  };
  return { call, oslcTokens, bodies, close: () => mcp.close() };
}

describe("sql-gated OSLC", () => {
  beforeEach(() => {
    resetSessions();
    Object.assign(sql, { connects: true, reader: true, writer: true, owner: false });
    (EaDbClient.prototype as any).runQuery = async (query: string) => {
      if (!sql.connects) throw new Error("Login failed for user 'CORP\\jan.novak'. (18456)");
      if (/FROM t_secuser/.test(query)) return { rows: [{ FirstName: "Jan", Surname: "NOVÁK" }], columns: [], rowsAffected: 0 };
      if (/IS_ROLEMEMBER/.test(query)) return { rows: [{ login: "CORP\\jan.novak", r: sql.reader ? "1" : "0", w: sql.writer ? "1" : "0", o: sql.owner ? "1" : "0" }], columns: [], rowsAffected: 0 };
      return { rows: [], columns: [], rowsAffected: 0 };
    };
  });
  afterEach(() => { (EaDbClient.prototype as any).runQuery = originalRunQuery; });

  const login = (t: Awaited<ReturnType<typeof setup>>, extra: Record<string, string> = {}) =>
    t.call({ "x-ea-model": "DemoModel", ...extra }, "ea_login", { username: "jan.novak", password: "domain-pw" });

  it("proves the user by SQL, returns only a session id, and OSLC then runs as the service account", async () => {
    const t = await setup();
    const r = await login(t);
    assert.equal(r.isError, false, r.text);
    assert.match(r.json.sessionId, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(r.json.user, "jan.novak");
    assert.equal(r.json.db, "ok (read/write)");
    assert.doesNotMatch(r.text, /SERVICE-TOKEN|domain-pw/, "no token or password handed out");

    const read = await t.call({ "x-ea-model": "DemoModel", "x-ea-session": r.json.sessionId }, "ea_list_packages");
    assert.equal(read.isError, false, read.text);
    const write = await t.call({ "x-ea-model": "DemoModel", "x-ea-session": r.json.sessionId }, "ea_create_package",
      { name: "X", parentResourceIdentifier: "pk_{00000000-0000-0000-0000-000000000000}" });
    assert.equal(write.isError, false, write.text);
    assert.deepEqual([...new Set(t.oslcTokens)], [SERVICE], "OSLC used the service account's token, not a user token");
    await t.close();
  });

  it("names the person in the fields PCS checks against EA users (a test's Run By), not the login", async () => {
    const t = await setup();
    const r = await login(t);
    const test = await t.call({ "x-ea-model": "DemoModel", "x-ea-session": r.json.sessionId }, "ea_create_test",
      { resourceIdentifier: "el_{00000000-0000-0000-0000-000000000001}", name: "T", testType: "Standard" });
    assert.equal(test.isError, false, test.text);
    assert.ok(t.bodies.some(b => b.includes("Jan NOVÁK")), "EA display name from t_secuser");
    assert.ok(!t.bodies.some(b => b.includes("CORP\\jan.novak")), "not the SQL login");
    await t.close();
  });

  it("bounds OSLC by the SQL rights: a read-only login may read but not write", async () => {
    const t = await setup();
    sql.writer = false;
    const r = await login(t);
    assert.equal(r.json.db, "ok (read only)");
    assert.equal((await t.call({ "x-ea-model": "DemoModel", "x-ea-session": r.json.sessionId }, "ea_list_packages")).isError, false);
    const write = await t.call({ "x-ea-model": "DemoModel", "x-ea-session": r.json.sessionId }, "ea_create_package",
      { name: "X", parentResourceIdentifier: "pk_{00000000-0000-0000-0000-000000000000}" });
    assert.equal(write.isError, true);
    assert.match(write.text, /your SQL login on DemoModel is read-only, so this write is refused\. Ask EA support/);
    await t.close();
  });

  it("refuses the sign-in when SQL Server refuses the user, and never tries the service account as a stand-in", async () => {
    const t = await setup();
    sql.connects = false;
    const r = await login(t);
    assert.equal(r.isError, true);
    assert.match(r.text, /SQL Server refused CORP\\jan\.novak on DemoModel/);
    assert.doesNotMatch(r.text, /domain-pw/);
    assert.deepEqual(t.oslcTokens, [], "nothing reached PCS");
    await t.close();
  });

  it("ties a session to its model: a session for DemoModel is refused on another model", async () => {
    const t = await setup();
    const r = await login(t);
    const other = await t.call({ "x-ea-model": "OtherModel", "x-ea-session": r.json.sessionId }, "ea_list_packages");
    assert.match(other.text, /This session is for model DemoModel; sign in again to use OtherModel/);
    await t.close();
  });
});
