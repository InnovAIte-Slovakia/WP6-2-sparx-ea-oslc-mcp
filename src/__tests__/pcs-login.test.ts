/**
 * How many times a login knocks on PCS. Every refused attempt counts against the account, so a
 * wrong password must cost one failed login, not one per variant of the request.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EaPcsClient } from "../ea-client.js";

const realFetch = globalThis.fetch;

function client(): EaPcsClient {
  return new EaPcsClient({
    baseUrl: "https://pcs.example", modelName: "SHARED_MODEL",
    autoLogin: true, username: "svc", password: "pw", requestTimeoutMs: 1000,
  } as any);
}

function answering(status: number, body = ""): Array<{ url: string; body: string }> {
  const calls: Array<{ url: string; body: string }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response(body, { status, headers: { "content-type": "application/rdf+xml" } });
  }) as typeof fetch;
  return calls;
}

describe("PCS login", () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  it("sends the one form PCS takes and gets the token on the first attempt", async () => {
    const calls = answering(200, "<rdf:RDF><ss:useridentifier>{TOK}</ss:useridentifier></rdf:RDF>");
    const result = await client().login();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://pcs.example/SHARED_MODEL/oslc/am/login/");
    assert.equal(calls[0]!.body, "uid=svc;pwd=pw;");
    assert.equal(result.token, "{TOK}");
  });

  it("stops at the first refusal of the credentials", async () => {
    for (const status of [401, 403, 422]) {
      const calls = answering(status);
      const result = await client().login();
      assert.equal(calls.length, 1, `status ${status}`);
      assert.equal(result.token, null);
    }
  });

  it("tries the root login path when the model's is not there", async () => {
    const calls = answering(404);
    await client().login();
    assert.deepEqual(calls.map(c => new URL(c.url).pathname), ["/SHARED_MODEL/oslc/am/login/", "/oslc/am/login/"]);
  });
});

describe("ea_login's result", () => {
  it("says a token was received without showing it", async () => {
    const { withoutSessionSecrets } = await import("../tools.js");
    const shown = withoutSessionSecrets({
      url: "https://pcs.example/M/oslc/am/login/", status: 200, statusText: "OK", contentType: "application/rdf+xml",
      headers: { "set-cookie": "ASP.NET_SessionId=abc", "content-type": "application/rdf+xml" },
      data: "<rdf:RDF><ss:useridentifier>{2F7A87E6-0000}</ss:useridentifier><ss:elementpermission>true</ss:elementpermission></rdf:RDF>",
    });
    assert.ok(!JSON.stringify(shown).includes("2F7A87E6") && !JSON.stringify(shown).includes("abc"), JSON.stringify(shown));
    assert.match(String(shown.data), /<ss:useridentifier>\*\*\*<\/ss:useridentifier><ss:elementpermission>true/);
    assert.equal(shown.headers["content-type"], "application/rdf+xml");
  });
});

describe("ea_login's token for a caller with its own credentials", () => {
  const loginResult = {
    token: "{TOK}", sessionCookie: null, strategy: "pcs_plaintext_uid_pwd_model", attempts: [],
    response: {
      url: "https://pcs.example/M/oslc/am/login/", status: 200, statusText: "OK", contentType: "application/rdf+xml",
      headers: { "content-type": "application/rdf+xml" },
      data: "<rdf:RDF><ss:useridentifier>{TOK}</ss:useridentifier></rdf:RDF>",
    } as any,
  };

  it("returns the token to an isolated request that signed in with its own credentials", async () => {
    const { loginResultFor } = await import("../tools.js");
    const shown = loginResultFor(loginResult, true, true);
    assert.equal(shown.token, "{TOK}");
    assert.match(String(shown.response?.data), /\{TOK\}/);
  });

  it("keeps the token in the server for the service account and for shared sessions", async () => {
    const { loginResultFor } = await import("../tools.js");
    for (const [own, isolated] of [[false, true], [true, false], [false, false]] as const) {
      const shown = loginResultFor(loginResult, own, isolated);
      assert.equal("token" in shown, false, `own=${own} isolated=${isolated}`);
      assert.doesNotMatch(JSON.stringify(shown), /\{TOK\}/, `own=${own} isolated=${isolated}`);
      assert.equal(shown.tokenReceived, true);
    }
  });
});
