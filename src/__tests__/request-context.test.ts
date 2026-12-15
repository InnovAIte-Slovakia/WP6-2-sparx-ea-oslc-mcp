import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EaPcsClient } from "../ea-client.js";
import { contextFromHeaders, runInRequestContext } from "../request-context.js";

function client(): EaPcsClient {
  return new EaPcsClient({
    baseUrl: "https://pcs.example", modelName: "SHARED_MODEL", token: "shared-token",
    autoLogin: true, username: "svc", password: "pw", requestTimeoutMs: 1000,
  } as any);
}

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
const tick = () => new Promise(r => setTimeout(r, 5));

describe("contextFromHeaders", () => {
  it("isolates on any X-EA header, not otherwise", () => {
    assert.deepEqual(contextFromHeaders(headers({})), { isolated: false });
    assert.deepEqual(contextFromHeaders(headers({ "x-ea-model": "DemoModel" })), { isolated: true, model: "DemoModel" });
    assert.deepEqual(contextFromHeaders(headers({ "x-ea-token": " t " })), { isolated: true, token: "t" });
    assert.deepEqual(contextFromHeaders(headers({ "x-ea-isolated": "TRUE" })), { isolated: true });
  });

  it("reads X-EA-Write-Scope: spaces and empty entries dropped, a bad entry kept as an error", () => {
    const P = "11111111-1111-1111-1111-111111111111", Q = "22222222-2222-2222-2222-22222222222a";
    assert.deepEqual(contextFromHeaders(headers({ "x-ea-write-scope": ` pk_{${P}} ,, mr_${Q} ,` })),
      { isolated: true, writeScope: { roots: [`{${P}}`, `{${Q.toUpperCase()}}`] } });
    // An unreadable scope must not quietly mean "no scope": it refuses every write.
    const bad = contextFromHeaders(headers({ "x-ea-write-scope": `pk_{${P}}, el_{${P}}, TO-BE` }));
    assert.equal(bad.isolated, true);
    assert.match(bad.writeScope!.error!, /el_\{.*\}, TO-BE is not a pk_\{GUID\} or mr_\{GUID\}/);
    assert.deepEqual(contextFromHeaders(headers({ "x-ea-write-scope": "  " })), { isolated: false });
  });
});

describe("EaPcsClient per-request isolation", () => {
  it("concurrent isolated requests each see their own model", async () => {
    const c = client();
    const seen: string[] = [];
    await Promise.all([
      runInRequestContext({ isolated: true, model: "MODEL_A" }, async () => { await tick(); seen.push(`A:${c.getModelName()}`); }),
      runInRequestContext({ isolated: true, model: "MODEL_B" }, async () => { seen.push(`B:${c.getModelName()}`); await tick(); seen.push(`B2:${c.getModelName()}`); }),
    ]);
    assert.deepEqual(seen.sort(), ["A:MODEL_A", "B2:MODEL_B", "B:MODEL_B"]);
    assert.equal(c.getModelName(), "SHARED_MODEL");
  });

  it("ea_set_model inside an isolated request does not leak", async () => {
    const c = client();
    await runInRequestContext({ isolated: true }, async () => {
      assert.equal(c.getModelName(), "SHARED_MODEL", "falls back to the shared model until set");
      c.setModelName("MINE");
      assert.equal(c.getModelName(), "MINE");
    });
    assert.equal(c.getModelName(), "SHARED_MODEL");
  });

  it("a non-isolated request still changes the shared model (legacy behaviour)", async () => {
    const c = client();
    await runInRequestContext({ isolated: false }, async () => { c.setModelName("GLOBAL"); });
    assert.equal(c.getModelName(), "GLOBAL");
  });

  it("uses the caller's token when given, the shared one otherwise", async () => {
    const c = client();
    await runInRequestContext({ isolated: true, token: "mine" }, async () => assert.equal(c.getToken(), "mine"));
    await runInRequestContext({ isolated: true }, async () => assert.equal(c.getToken(), "shared-token"));
  });

  it("an explicit-credential login in an isolated request keeps the token to that request", async () => {
    const c = client();
    (c as any).request = async () => ({ url: "", status: 200, statusText: "OK", headers: { authorization: "OSLC user-token" }, contentType: "", data: null });
    await runInRequestContext({ isolated: true }, async () => {
      const r = await c.login("alice", "secret");
      assert.equal(r.token, "user-token");
      assert.equal(c.getToken(), "user-token");
    });
    assert.equal(c.getToken(), "shared-token", "the shared session is untouched");
  });

  it("does not swap to the service account when the caller's own token is rejected", async () => {
    const c = client();
    let logins = 0;
    (c as any).requestOnce = async () => ({ url: "", status: 401, statusText: "Unauthorized", headers: {}, contentType: "", data: null });
    (c as any).login = async () => { logins++; return {}; };
    await runInRequestContext({ isolated: true, token: "expired" }, async () => {
      const r = await c.request({ method: "GET", path: "/DemoModel/oslc/am/sp/" });
      assert.equal(r.status, 401);
    });
    assert.equal(logins, 0);
  });
});

describe("EaPcsClient 401 retry", () => {
  it("re-logs in and resends the body with the NEW token in <ss:useridentifier>", async () => {
    const c = client();                                   // shared token = "shared-token"
    const sent: Array<string | undefined> = [];
    (c as any).requestOnce = async (input: any) => {
      sent.push(input.body);
      return sent.length === 1
        ? { url: "", status: 401, statusText: "Unauthorized", headers: {}, contentType: "", data: null }
        : { url: "", status: 201, statusText: "Created", headers: {}, contentType: "", data: null };
    };
    (c as any).login = async () => { (c as any).token = "fresh-token"; return {}; };
    const r = await c.request({ method: "POST", path: "/DemoModel/oslc/am/cf/resource/",
      body: "<ss:useridentifier>shared-token</ss:useridentifier>" });
    assert.equal(r.status, 201);
    assert.deepEqual(sent, [
      "<ss:useridentifier>shared-token</ss:useridentifier>",
      "<ss:useridentifier>fresh-token</ss:useridentifier>",
    ]);
  });
});

describe("EaPcsClient user display name", () => {
  it("is read from the login response and kept for the creator/runby/requestedby fields", async () => {
    const c = client();
    (c as any).request = async () => ({ url: "", status: 200, statusText: "OK", headers: {}, contentType: "application/rdf+xml",
      data: "<ss:login><ss:userfullname><foaf:Person><foaf:name>ea-service ea-service</foaf:name></foaf:Person></ss:userfullname><ss:useridentifier>{T}</ss:useridentifier></ss:login>" });
    await c.login();
    assert.equal(c.getUserFullName(), "ea-service ea-service");
  });
});
