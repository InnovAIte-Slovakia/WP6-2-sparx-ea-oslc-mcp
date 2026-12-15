/**
 * User sessions: ea-mcp works in EA and in SQL Server as the user who signed in, never as the
 * service account, whatever application calls it.
 *
 * An application signs a user in with ea_login(username, password). ea-mcp signs in to Pro Cloud
 * Server as that user, keeps the resulting PCS token and the user's SQL credentials here, and
 * hands back only an opaque session id. Every later call sends X-EA-Session: <id>; the token and
 * the password never leave the server. A client that cannot hold an id (a chat front end sends the same
 * headers on every call) sends X-EA-User / X-EA-Password instead, and gets the same session back
 * through a key derived from them.
 *
 * A session belongs to the application that opened it: the same id presented by another client
 * is unknown. It expires after the idle time (EA_SESSION_TTL_MS, 30 minutes by default) and after
 * eight hours whatever the activity; then the user signs in again. Sessions live in this process
 * only, so a restart signs everyone out — the safe direction. SessionStore is the seam for a shared
 * store (Redis) should ea-mcp ever run with more than one replica.
 */
import { createHash, randomBytes } from "node:crypto";

export interface UserSessionData {
  /** The application that opened it (http-auth.ts). */
  clientId: string;
  /** The EA user name it was opened with. */
  eaUser: string;
  /** The user's PCS token. Never returned to a caller. */
  pcsToken: string;
  sessionCookie?: string | undefined;
  /** Display name from the PCS login, for the creator/runby fields PCS wants. */
  userFullName?: string | undefined;
  /** DOMAIN\user and password for the db toolset, when it is configured. */
  sqlUser?: string | undefined;
  sqlPassword?: string | undefined;
  /** "user": pcsToken is the user's own; "sql-gated": it is the service account's, bounded below. */
  oslcMode?: "user" | "sql-gated" | undefined;
  /** In "sql-gated" mode: the model this session is for, and what its SQL login may do there. */
  model?: string | undefined;
  oslcRead?: boolean | undefined;
  oslcWrite?: boolean | undefined;
}

export interface UserSession extends UserSessionData {
  createdAt: number;
  expiresAt: number;
}

export interface SessionStore {
  /** Open a session; returns the id to hand to the client (shown once, stored only as a digest). */
  create(data: UserSessionData, credentialKey?: string): { sessionId: string; session: UserSession };
  /** The live session for this id and client, its idle time renewed; null when unknown or expired. */
  get(sessionId: string, clientId: string): UserSession | null;
  /** The live session opened with these credentials by this client (stateless clients). */
  getByCredentials(credentialKey: string, clientId: string): { sessionId: string; session: UserSession } | null;
  /** End a session. True when there was one. */
  delete(sessionId: string, clientId: string): boolean;
  size(): number;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * The key a stateless client's credentials map to. Salted per process: the key is never stored
 * anywhere a password hash could be attacked offline, and it differs after every restart.
 */
const KEY_SALT = randomBytes(32).toString("hex");
export function credentialKey(clientId: string, user: string, password: string, sqlPassword = ""): string {
  return sha256(`${KEY_SALT}\u0000${clientId}\u0000${user}\u0000${password}\u0000${sqlPassword}`);
}

/** A user name as PCS and SQL Server take it: letters, digits, . _ - @ and one DOMAIN\ prefix. */
export function validUserName(user: string): boolean {
  return user.length > 0 && user.length <= 128 && /^(?:[A-Za-z0-9._-]+\\)?[A-Za-z0-9._@-]+$/.test(user);
}

/** DOMAIN\user for SQL Server's NTLM login; a name that already carries a domain or realm is kept. */
export function sqlUserFor(user: string, domain: string | undefined): string {
  if (!domain || user.includes("\\") || user.includes("@")) return user;
  return `${domain}\\${user}`;
}

interface Stored { session: UserSession; credentialKey?: string | undefined }

export class InMemorySessionStore implements SessionStore {
  private readonly byId = new Map<string, Stored>();
  private readonly byCredentials = new Map<string, string>();

  constructor(private readonly opts: {
    ttlMs: number;
    maxAgeMs?: number;
    maxSessions?: number;
    now?: () => number;
  }) {}

  private now(): number { return this.opts.now?.() ?? Date.now(); }
  private get maxAgeMs(): number { return this.opts.maxAgeMs ?? 8 * 3_600_000; }

  private live(stored: Stored | undefined, clientId: string): Stored | null {
    if (!stored || stored.session.clientId !== clientId) return null;
    const now = this.now();
    if (now >= stored.session.expiresAt || now - stored.session.createdAt >= this.maxAgeMs) return null;
    return stored;
  }

  private renew(stored: Stored): void {
    const s = stored.session;
    s.expiresAt = Math.min(this.now() + this.opts.ttlMs, s.createdAt + this.maxAgeMs);
  }

  private prune(): void {
    const now = this.now();
    for (const [key, stored] of this.byId) {
      if (now >= stored.session.expiresAt || now - stored.session.createdAt >= this.maxAgeMs) this.remove(key);
    }
  }

  private remove(key: string): void {
    const stored = this.byId.get(key);
    if (!stored) return;
    if (stored.credentialKey && this.byCredentials.get(stored.credentialKey) === key) this.byCredentials.delete(stored.credentialKey);
    // Drop the secrets with the entry rather than leaving them to the collector.
    stored.session.pcsToken = "";
    stored.session.sqlPassword = undefined;
    this.byId.delete(key);
  }

  create(data: UserSessionData, credentialKey?: string): { sessionId: string; session: UserSession } {
    this.prune();
    const max = this.opts.maxSessions ?? 5000;
    if (this.byId.size >= max) {
      // The oldest goes first: a flood of sign-ins must not keep everyone else out.
      const oldest = [...this.byId.entries()].sort((a, b) => a[1].session.createdAt - b[1].session.createdAt)[0];
      if (oldest) this.remove(oldest[0]);
    }
    const sessionId = randomBytes(32).toString("base64url");
    const key = sha256(sessionId);
    const now = this.now();
    const session: UserSession = { ...data, createdAt: now, expiresAt: Math.min(now + this.opts.ttlMs, now + this.maxAgeMs) };
    if (credentialKey) {
      const previous = this.byCredentials.get(credentialKey);
      if (previous) this.remove(previous);
      this.byCredentials.set(credentialKey, key);
    }
    this.byId.set(key, { session, credentialKey });
    return { sessionId, session };
  }

  get(sessionId: string, clientId: string): UserSession | null {
    if (!sessionId) return null;
    const key = sha256(sessionId);
    const stored = this.live(this.byId.get(key), clientId);
    if (!stored) {
      const expired = this.byId.get(key);
      if (expired && expired.session.clientId === clientId) this.remove(key);
      return null;
    }
    this.renew(stored);
    return stored.session;
  }

  getByCredentials(credentialKey: string, clientId: string): { sessionId: string; session: UserSession } | null {
    const key = this.byCredentials.get(credentialKey);
    if (!key) return null;
    const stored = this.live(this.byId.get(key), clientId);
    if (!stored) { this.remove(key); return null; }
    this.renew(stored);
    // The id of a stateless client's session is never handed out; it signs in by its headers.
    return { sessionId: "", session: stored.session };
  }

  delete(sessionId: string, clientId: string): boolean {
    const key = sha256(sessionId);
    const stored = this.byId.get(key);
    if (!stored || stored.session.clientId !== clientId) return false;
    this.remove(key);
    return true;
  }

  size(): number { return this.byId.size; }
}

/**
 * Slows repeated failed sign-ins for one user from one application, so a script cannot try
 * passwords against a domain account — and a misconfigured client cannot lock that account out.
 * After `freeAttempts` failures within the window every further attempt waits, doubling.
 */
export class LoginThrottle {
  private readonly failures = new Map<string, { count: number; first: number; blockedUntil: number }>();

  constructor(private readonly opts: { freeAttempts?: number; windowMs?: number; baseDelayMs?: number; now?: () => number } = {}) {}

  private now(): number { return this.opts.now?.() ?? Date.now(); }
  private key(clientId: string, user: string): string { return `${clientId}\u0000${user.toLowerCase()}`; }

  /** Milliseconds this user must still wait before another sign-in from this client, 0 if none. */
  waitMs(clientId: string, user: string): number {
    const entry = this.failures.get(this.key(clientId, user));
    if (!entry) return 0;
    const now = this.now();
    if (now - entry.first > (this.opts.windowMs ?? 15 * 60_000)) {
      this.failures.delete(this.key(clientId, user));
      return 0;
    }
    return Math.max(0, entry.blockedUntil - now);
  }

  failed(clientId: string, user: string): void {
    const key = this.key(clientId, user);
    const now = this.now();
    const entry = this.failures.get(key);
    const window = this.opts.windowMs ?? 15 * 60_000;
    const current = entry && now - entry.first <= window ? entry : { count: 0, first: now, blockedUntil: 0 };
    current.count += 1;
    const free = this.opts.freeAttempts ?? 5;
    if (current.count >= free) {
      const delay = (this.opts.baseDelayMs ?? 30_000) * 2 ** Math.min(current.count - free, 10);
      current.blockedUntil = now + Math.min(delay, window);
    }
    this.failures.set(key, current);
  }

  succeeded(clientId: string, user: string): void {
    this.failures.delete(this.key(clientId, user));
  }
}
