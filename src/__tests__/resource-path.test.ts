import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EaPcsClient, RESOURCE_IDENTIFIER_RE, redactUrlToken } from "../ea-client.js";
import { runInRequestContext } from "../request-context.js";

function client(): EaPcsClient {
  return new EaPcsClient({
    baseUrl: "https://pcs.example", modelName: "SHARED_MODEL", token: "t",
    autoLogin: false, requestTimeoutMs: 1000,
  } as any);
}
const build = (c: EaPcsClient, p: string) => (c as any).buildUrl(p) as string;
const EL = "el_{6B30A9F7-DE7E-413A-A624-EA0A63D02D6D}";

describe("bare resource identifiers", () => {
  it("resolve to the resource path of the active model", () => {
    assert.equal(build(client(), EL), new URL(`/SHARED_MODEL/oslc/am/resource/${EL}/`, "https://pcs.example/").toString());
  });

  it("follow the request's X-EA-Model", () => {
    const c = client();
    const url = runInRequestContext({ isolated: true, model: "DemoModel" }, () => build(c, EL));
    assert.match(url, /\/DemoModel\/oslc\/am\/resource\//);
  });

  it("leave paths and absolute URLs alone", () => {
    const c = client();
    assert.equal(build(c, "/X/oslc/am/sp/"), "https://pcs.example/X/oslc/am/sp/");
    assert.equal(build(c, "https://pcs.example/X/oslc/am/qc/"), "https://pcs.example/X/oslc/am/qc/");
  });

  it("only match el_/pk_/dg_/mr_ + a full GUID", () => {
    for (const id of ["el_", "pk_", "dg_", "mr_"]) assert.ok(RESOURCE_IDENTIFIER_RE.test(`${id}{6B30A9F7-DE7E-413A-A624-EA0A63D02D6D}`));
    for (const bad of ["el_abc", "xx_{6B30A9F7-DE7E-413A-A624-EA0A63D02D6D}", "/el_{6B30A9F7-DE7E-413A-A624-EA0A63D02D6D}"])
      assert.ok(!RESOURCE_IDENTIFIER_RE.test(bad));
  });
});

describe("bare resource identifiers with a token", () => {
  it("resolve on the token-first URL too (the path every authenticated read takes)", () => {
    const url = (client() as any).buildUrlWithTokenFirst(EL, "{TOK}") as string;
    assert.equal(url, `https://pcs.example/SHARED_MODEL/oslc/am/resource/${EL}/?useridentifier=%7BTOK%7D`);
  });
});

describe("the token in a request URL", () => {
  it("is in the URL sent, and nowhere a log, an error or a tool result can show it", () => {
    const url = (client() as any).buildUrlWithTokenFirst(EL, "{TOK}") as string;
    const shown = redactUrlToken(url);
    assert.ok(!shown.includes("TOK"), shown);
    assert.equal(shown, `https://pcs.example/SHARED_MODEL/oslc/am/resource/${EL}/?useridentifier=***`);
    assert.equal(redactUrlToken("GET https://pcs/x/?useridentifier=%7BA%7D&oslc.pageSize=5 failed"),
      "GET https://pcs/x/?useridentifier=***&oslc.pageSize=5 failed");
  });
});

describe("an absolute URL", () => {
  it("is requested only on the PCS, so the token never goes to another host", () => {
    const c = client() as any;
    for (const build of [(u: string) => c.buildUrl(u), (u: string) => c.buildUrlWithTokenFirst(u, "{TOK}")]) {
      assert.throws(() => build("https://attacker.example/collect"), /Refusing https:\/\/attacker\.example/);
      assert.throws(() => build("https://attacker.example/SHARED_MODEL/x"), /only URLs on the PCS/);
      assert.match(build("https://pcs.example/SHARED_MODEL/oslc/am/sp/"), /^https:\/\/pcs\.example\/SHARED_MODEL\/oslc\/am\/sp\//);
      // PCS sometimes answers with its own internal host; an OSLC path there is the same PCS.
      assert.match(build("http://localhost:8080/SHARED_MODEL/oslc/am/sp/"), /^https:\/\/pcs\.example\/SHARED_MODEL\/oslc\/am\/sp\//);
    }
  });
});
