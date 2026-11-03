import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mcpRequestAuthorized, openEndpointWarning } from "../http-auth.js";

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
const TOKEN = "a-long-enough-shared-secret";

describe("POST /mcp authorization", () => {
  it("lets every request through when no token is configured", () => {
    assert.equal(mcpRequestAuthorized(headers({}), undefined), true);
  });

  it("with a token, takes only that token as a bearer", () => {
    assert.equal(mcpRequestAuthorized(headers({ authorization: `Bearer ${TOKEN}` }), TOKEN), true);
    assert.equal(mcpRequestAuthorized(headers({ authorization: `bearer  ${TOKEN} ` }), TOKEN), true);
    for (const authorization of [undefined, "", `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, "Bearer a", TOKEN]) {
      const h = authorization === undefined ? {} : { authorization };
      assert.equal(mcpRequestAuthorized(headers(h), TOKEN), false, String(authorization));
    }
  });

  it("a caller's identity headers are no substitute for the token", () => {
    assert.equal(mcpRequestAuthorized(headers({ "x-ea-token": "{PCS}", "x-librechat-user-id": "u1" }), TOKEN), false);
  });
});

describe("open endpoint warning", () => {
  it("warns for an open endpoint on the network, not on loopback or with a token", () => {
    assert.match(openEndpointWarning("0.0.0.0", undefined) ?? "", /accepts any caller/);
    assert.equal(openEndpointWarning("127.0.0.1", undefined), null);
    assert.equal(openEndpointWarning("0.0.0.0", TOKEN), null);
  });
});
