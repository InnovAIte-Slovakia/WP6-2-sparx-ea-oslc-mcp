/**
 * The session store, the sign-in throttle, the client tokens and the configuration they come from.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  credentialKey, InMemorySessionStore, LoginThrottle, sqlUserFor, validUserName,
} from "../user-session.js";
import { mcpClientOf } from "../http-auth.js";
import { parseMcpClients } from "../config.js";

const user = (clientId = "assistant") => ({ clientId, eaUser: "jan.novak", pcsToken: "{PCS}", sqlUser: "CORP\\jan.novak", sqlPassword: "pw" });

describe("user sessions", () => {
  it("hand out an id that is not stored, and belong to the client that opened them", () => {
    const store = new InMemorySessionStore({ ttlMs: 60_000 });
    const { sessionId, session } = store.create(user());
    assert.match(sessionId, /^[A-Za-z0-9_-]{43}$/, "32 random bytes, base64url");
    assert.equal(store.get(sessionId, "assistant"), session);
    assert.equal(store.get(sessionId, "chat"), null, "another application cannot use it");
    assert.equal(store.get(sessionId + "x", "assistant"), null);
    assert.ok(!JSON.stringify([...(store as any).byId.keys()]).includes(sessionId), "only its digest is a key");
  });

  it("expire when idle, renew on use, and end after the maximum age whatever the activity", () => {
    let now = 0;
    const store = new InMemorySessionStore({ ttlMs: 1000, maxAgeMs: 3000, now: () => now });
    const { sessionId } = store.create(user());
    now = 900; assert.ok(store.get(sessionId, "assistant"), "used within the idle time");
    now = 1800; assert.ok(store.get(sessionId, "assistant"), "renewed by the last use");
    now = 2700; assert.ok(store.get(sessionId, "assistant"));
    now = 3000; assert.equal(store.get(sessionId, "assistant"), null, "eight-hour cap");
    const second = store.create(user());
    now = 5000; assert.equal(store.get(second.sessionId, "assistant"), null, "idle too long");
    assert.equal(store.size(), 0, "expired ones are dropped");
  });

  it("find a stateless client's session by its credentials, and only for that client", () => {
    const store = new InMemorySessionStore({ ttlMs: 60_000 });
    const key = credentialKey("chat", "jan.novak", "pw");
    store.create(user("chat"), key);
    assert.equal(store.getByCredentials(key, "chat")?.session.eaUser, "jan.novak");
    assert.equal(store.getByCredentials(key, "assistant"), null);
    assert.equal(store.getByCredentials(credentialKey("chat", "jan.novak", "other"), "chat"), null);
    assert.notEqual(credentialKey("assistant", "u", "p"), credentialKey("chat", "u", "p"));
  });

  it("end on logout, drop the secrets with them, and make room by evicting the oldest", () => {
    let now = 0;
    const store = new InMemorySessionStore({ ttlMs: 60_000, maxSessions: 2, now: () => now });
    const first = store.create(user());
    now = 1; const second = store.create(user());
    now = 2; store.create(user());
    assert.equal(store.get(first.sessionId, "assistant"), null, "the oldest made room");
    assert.equal(store.delete(second.sessionId, "chat"), false, "not another client's to end");
    assert.equal(store.delete(second.sessionId, "assistant"), true);
    assert.equal(second.session.pcsToken, "");
    assert.equal(second.session.sqlPassword, undefined);
  });

  it("take user names PCS and SQL Server take, and put the domain in front for SQL", () => {
    for (const ok of ["jan.novak", "CORP\\jan.novak", "jan.novak@example.com", "svc_modeller"]) assert.ok(validUserName(ok), ok);
    for (const bad of ["", "a;b", "a b", "x\\y\\z", "a'--", "a".repeat(129)]) assert.ok(!validUserName(bad), bad);
    assert.equal(sqlUserFor("jan.novak", "CORP"), "CORP\\jan.novak");
    assert.equal(sqlUserFor("OTHER\\jan", "CORP"), "OTHER\\jan");
    assert.equal(sqlUserFor("jan@realm", "CORP"), "jan@realm");
    assert.equal(sqlUserFor("jan", undefined), "jan");
  });
});

describe("sign-in throttle", () => {
  it("lets a few failures through, then makes the user wait, doubling, and forgets a success", () => {
    let now = 0;
    const t = new LoginThrottle({ freeAttempts: 3, baseDelayMs: 1000, windowMs: 60_000, now: () => now });
    for (let i = 0; i < 2; i++) t.failed("assistant", "Jan");
    assert.equal(t.waitMs("assistant", "jan"), 0, "two failures are free; the name is case-blind");
    t.failed("assistant", "jan");
    assert.equal(t.waitMs("assistant", "jan"), 1000);
    t.failed("assistant", "jan");
    assert.equal(t.waitMs("assistant", "jan"), 2000);
    assert.equal(t.waitMs("chat", "jan"), 0, "counted per client");
    t.succeeded("assistant", "jan");
    assert.equal(t.waitMs("assistant", "jan"), 0);
    for (let i = 0; i < 20; i++) t.failed("assistant", "x");
    assert.ok(t.waitMs("assistant", "x") <= 60_000, "never longer than the window");
    now = 61_000 + 60_000;
    assert.equal(t.waitMs("assistant", "x"), 0, "forgotten after the window");
  });
});

describe("application tokens", () => {
  const hex = (s: string) => createHash("sha256").update(s).digest("hex");
  const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

  it("name the calling application by its own token, refuse any other, and stay open when none is set", () => {
    const clients = parseMcpClients(`assistant:${hex("app-secret-token-0001")}, chat:${hex("chat-secret-token-0002")}`)!;
    assert.equal(mcpClientOf(headers({ authorization: "Bearer app-secret-token-0001" }), { clients }), "assistant");
    assert.equal(mcpClientOf(headers({ authorization: "Bearer chat-secret-token-0002" }), { clients }), "chat");
    assert.equal(mcpClientOf(headers({ authorization: "Bearer guess" }), { clients }), null);
    assert.equal(mcpClientOf(headers({}), { clients }), null);
    assert.equal(mcpClientOf(headers({ authorization: "Bearer single-shared-token" }), { token: "single-shared-token", clients }), "default");
    assert.equal(mcpClientOf(headers({}), {}), "anonymous");
  });

  it("refuse a malformed or repeated EA_MCP_CLIENTS entry at start-up, without echoing the digest", () => {
    assert.equal(parseMcpClients(undefined), undefined);
    assert.throws(() => parseMcpClients("assistant:notahash"), /"assistant:…" is not name:<sha256 hex/);
    assert.throws(() => parseMcpClients(`assistant:${hex("a")},assistant:${hex("b")}`), /listed twice/);
  });
});

describe("db bridge connection string", () => {
  const python = ["python3", "python"].find(p => spawnSync(p, ["--version"]).status === 0);
  const bridge = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db_bridge.py");

  it("braces every value, so a password cannot add a keyword of its own", { skip: !python && "no python" }, () => {
    const script = [
      "import importlib.util, sys, json",
      "sys.modules['pyodbc'] = type(sys)('pyodbc')",
      `spec = importlib.util.spec_from_file_location('b', ${JSON.stringify(bridge)})`,
      "b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)",
      "print(b.build_conn_str('srv', 1433, 'DemoModel', 'CORP\\\\jan', 'p;Trusted_Connection=yes}x', 'SQL Server'))",
    ].join("\n");
    const out = spawnSync(python!, ["-I", "-c", script], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout.trim(),
      "DRIVER={SQL Server};SERVER=srv,1433;DATABASE={DemoModel};UID={CORP\\jan};PWD={p;Trusted_Connection=yes}}x};");
  });
});
