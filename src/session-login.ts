/**
 * Signing a user in, and attaching a session to an HTTP request (user-session.ts holds them).
 *
 * signIn() signs in to Pro Cloud Server with the user's own credentials, checks their SQL login
 * when the db toolset is on, and opens a session. attachSession() runs before every HTTP request:
 * it finds the session the request names (X-EA-Session) or signs in a stateless client from its
 * X-EA-User / X-EA-Password, and puts the user's token and SQL login into the request's context,
 * where ea-client.ts and createEaDbClient take them from.
 */
import type { ServerConfig } from "./config.js";
import type { EaLoginResult, EaPcsClient } from "./ea-client.js";
import { createEaDbClient, redactDbSecrets } from "./db-client.js";
import { NO_SESSION_MESSAGE, runInRequestContext, type RequestContext } from "./request-context.js";
import {
  credentialKey, InMemorySessionStore, LoginThrottle, sqlUserFor, validUserName,
  type SessionStore, type UserSession,
} from "./user-session.js";

let store: SessionStore | null = null;
let throttle: LoginThrottle | null = null;

export function sessionStore(config: Pick<ServerConfig, "sessionTtlMs">): SessionStore {
  store ??= new InMemorySessionStore({ ttlMs: config.sessionTtlMs });
  return store;
}

function loginThrottle(): LoginThrottle {
  throttle ??= new LoginThrottle();
  return throttle;
}

/** For tests: start from an empty store and throttle. */
export function resetSessions(next?: { store?: SessionStore; throttle?: LoginThrottle }): void {
  store = next?.store ?? null;
  throttle = next?.throttle ?? null;
}

export interface SignInResult {
  sessionId: string;
  session: UserSession;
  /** What the SQL login check found: "ok", "not configured", or why SQL Server refused. */
  db: string;
  /** PCS's login answer, for the callers that still read their token from it (eed7a64). */
  login: EaLoginResult;
}

/** The message of an OSLC error body, if there is one. */
function oslcMessage(data: unknown): string | null {
  const m = typeof data === "string" ? /<oslc:message>([^<]*)<\/oslc:message>/i.exec(data) : null;
  return m?.[1]?.trim() || null;
}

/** The display name in a PCS login answer (<foaf:name>), if any. */
function serviceFullName(login: EaLoginResult): string | null {
  const data = login.response?.data;
  return typeof data === "string" ? /<foaf:name>\s*([^<]+?)\s*<\/foaf:name>/i.exec(data)?.[1] ?? null : null;
}

/**
 * "sql-gated" sign-in: the user is proven by signing in to SQL Server with their domain password,
 * and that login's rights on the model (read / write) bound what OSLC may do. OSLC itself runs
 * through the service account — the mechanism — so the user gets no more than their SQL login
 * already allows. No EA password is needed. Used until PCS offers Windows/OpenID sign-in for OSLC.
 */
async function signInSqlGated(
  deps: { client: EaPcsClient; config: ServerConfig },
  context: RequestContext,
  input: { user: string; password: string; sqlUser?: string | undefined; sqlPassword?: string | undefined; credentialKey?: string | undefined },
  clientId: string,
  user: string,
): Promise<SignInResult> {
  const { client, config } = deps;
  if (!config.db || !config.toolsets.has("db")) throw new Error("sql-gated sign-in needs the db toolset (EA_DB_*).");
  const model = context.model ?? client.getModelName();
  if (!model) throw new Error("Sign in with a model (X-EA-Model): sql-gated access is per model.");
  const sqlUser = input.sqlUser?.trim() || sqlUserFor(user, config.db.domain);
  const sqlPassword = input.sqlPassword || input.password;
  if (!validUserName(sqlUser)) throw new Error("That is not a SQL Server login name.");

  // 1. Prove the user and learn their rights: sign in to the model's database AS them.
  let access: { login: string; canRead: boolean; canWrite: boolean; fullName: string | null };
  try {
    access = await runInRequestContext({ isolated: true, model, dbUser: sqlUser, dbPassword: sqlPassword }, async () => {
      const dbClient = createEaDbClient(config.db!, config.db!.database || model);
      if (!dbClient) throw new Error("The db toolset is not configured.");
      try {
        const rights = await dbClient.probeAccess();
        // The person's EA display name, for the fields PCS checks against EA users (a test's Run By).
        const fullName = rights.canRead ? await dbClient.eaUserFullName([sqlUser, user]).catch(() => null) : null;
        return { ...rights, fullName };
      } finally { await dbClient.close(); }
    });
  } catch (error) {
    loginThrottle().failed(clientId, user);
    throw new Error(`SQL Server refused ${sqlUser} on ${model}: ${redactDbSecrets(error instanceof Error ? error.message : String(error), sqlPassword)}`);
  }
  if (!access.canRead) { loginThrottle().failed(clientId, user); throw new Error(`${sqlUser} has no access to ${model}.`); }
  loginThrottle().succeeded(clientId, user);

  // 2. The service account's OSLC token for this model — the mechanism, bounded by step 1.
  const svc = await runInRequestContext({ isolated: true, model }, () => client.login());
  if (!svc.token) throw new Error(`The service account could not sign in to ${model} for OSLC (HTTP ${svc.response?.status ?? "?"}).`);

  const opened = sessionStore(config).create({
    clientId, eaUser: user, pcsToken: svc.token,
    ...(svc.sessionCookie ? { sessionCookie: svc.sessionCookie } : {}),
    // The person's EA display name for PCS creator/runby fields (the token stays the service account's);
    // without one in EA security, the service account's own name, which PCS accepts.
    userFullName: access.fullName ?? serviceFullName(svc) ?? sqlUser,
    sqlUser, sqlPassword,
    oslcMode: "sql-gated", model, oslcRead: access.canRead, oslcWrite: access.canWrite,
  }, input.credentialKey);
  return { sessionId: opened.sessionId, session: opened.session, db: access.canWrite ? "ok (read/write)" : "ok (read only)", login: svc };
}

/**
 * Sign a user in and open a session for the calling client. Throws with a message fit for the
 * user when PCS refuses, or when this user has failed too often lately.
 */
export async function signIn(
  deps: { client: EaPcsClient; config: ServerConfig },
  context: RequestContext,
  input: { user: string; password: string; sqlUser?: string | undefined; sqlPassword?: string | undefined; credentialKey?: string | undefined },
): Promise<SignInResult> {
  const { client, config } = deps;
  const clientId = context.clientId ?? "local";
  const user = input.user.trim();
  if (!validUserName(user)) throw new Error("That is not an EA user name (letters, digits, . _ - @ and an optional DOMAIN\\).");
  if (!input.password) throw new Error("A password is required.");
  const wait = loginThrottle().waitMs(clientId, user);
  if (wait > 0) throw new Error(`Too many failed sign-ins for ${user}. Try again in ${Math.ceil(wait / 1000)} s.`);

  if (config.oslcAuth === "sql-gated") return signInSqlGated(deps, context, input, clientId, user);

  // The PCS login runs in a context of its own, so the token lands there and nowhere shared.
  const scope: RequestContext = { isolated: true, ...(context.model ? { model: context.model } : {}) };
  const result = await runInRequestContext(scope, () => client.login(user, input.password));
  if (!result.token) {
    loginThrottle().failed(clientId, user);
    const status = result.response?.status;
    // PCS answers a wrong user or password with 422 and <ss:validuser>false; it checks the
    // password EA keeps for the user (EA security), not the Windows domain one.
    const invalidUser = typeof result.response?.data === "string" && /<ss:validuser>\s*false/i.test(result.response.data);
    const why = oslcMessage(result.response?.data) ??
      (invalidUser ? "unknown user name or wrong password — PCS checks the user's EA password, not the domain password" : null);
    throw new Error(`EA refused the sign-in for ${user}${status ? ` (HTTP ${status})` : ""}${why ? `: ${why}` : ""}.`);
  }
  loginThrottle().succeeded(clientId, user);

  let db = "not configured";
  let sqlUser: string | undefined;
  let sqlPassword: string | undefined;
  if (config.db && config.toolsets.has("db")) {
    sqlUser = input.sqlUser?.trim() || sqlUserFor(user, config.db.domain);
    sqlPassword = input.sqlPassword || input.password;
    if (!validUserName(sqlUser)) throw new Error("That is not a SQL Server login name.");
    const check: RequestContext = { ...scope, dbUser: sqlUser, dbPassword: sqlPassword };
    db = await runInRequestContext(check, async () => {
      const dbClient = createEaDbClient(config.db!, config.db!.database || client.getModelName() || undefined);
      if (!dbClient) return "not configured";
      try {
        await dbClient.testConnection();
        return "ok";
      } catch (error) {
        // Kept: OSLC tools still work, and the user learns why the db tools will not.
        return `refused: ${redactDbSecrets(error instanceof Error ? error.message : String(error), sqlPassword)}`;
      } finally {
        await dbClient.close();
      }
    });
  }

  const opened = sessionStore(config).create({
    clientId,
    eaUser: user,
    pcsToken: result.token,
    ...(result.sessionCookie ? { sessionCookie: result.sessionCookie } : {}),
    ...(scope.userFullName ? { userFullName: scope.userFullName } : {}),
    ...(sqlUser ? { sqlUser, sqlPassword } : {}),
  }, input.credentialKey);
  return { ...opened, db, login: result };
}

/** Put a session's identity into a request's context. */
export function attachSignedIn(context: RequestContext, session: UserSession, sessionId: string | undefined): void {
  context.isolated = true;
  context.token = session.pcsToken;
  context.sessionCookie = session.sessionCookie;
  context.userFullName = session.userFullName;
  context.user = session.eaUser;
  context.dbUser = session.sqlUser;
  context.dbPassword = session.sqlPassword;
  context.oslcMode = session.oslcMode;
  context.oslcRead = session.oslcRead;
  context.oslcWrite = session.oslcWrite;
  if (session.model) context.model = session.model;
  if (sessionId) context.sessionId = sessionId;
}

/**
 * Before a request is handled: attach the user's session to its context, or record why there is
 * none. Never throws — a request without a session is refused by the tools that need one.
 */
export async function attachSession(
  deps: { client: EaPcsClient; config: ServerConfig },
  context: RequestContext,
  headers: { get(name: string): string | null },
): Promise<void> {
  const { config } = deps;
  context.requireSession = config.requireSession;
  if (config.requireSession) context.isolated = true;
  const clientId = context.clientId ?? "anonymous";

  if (config.requireSession && context.token) {
    // A bare PCS token is not tied to a client or a session; under required sessions it is not taken.
    context.token = undefined;
    context.sessionError = "X-EA-Token is not accepted here. " + NO_SESSION_MESSAGE;
  }

  const sessionId = headers.get("x-ea-session")?.trim();
  if (sessionId) {
    const session = sessionStore(config).get(sessionId, clientId);
    if (!session) { context.sessionError = "Your EA session has expired or is unknown. Sign in again with ea_login."; return; }
    // A sql-gated session is tied to the model its SQL rights were read for.
    if (session.oslcMode === "sql-gated" && context.model && context.model !== session.model) {
      context.sessionError = `This session is for model ${session.model}; sign in again to use ${context.model}.`;
      return;
    }
    attachSignedIn(context, session, sessionId);
    return;
  }

  const user = headers.get("x-ea-user")?.trim();
  const password = headers.get("x-ea-password") ?? "";
  if (!user) return;
  if (!password) {
    context.sessionError = "X-EA-User came without X-EA-Password.";
    return;
  }
  const sqlPassword = headers.get("x-ea-db-password") ?? undefined;
  const key = credentialKey(clientId, user, password, sqlPassword ?? "");
  const known = sessionStore(config).getByCredentials(key, clientId);
  if (known) {
    attachSignedIn(context, known.session, undefined);
    return;
  }
  try {
    const opened = await signIn(deps, context, {
      user, password, credentialKey: key,
      sqlUser: headers.get("x-ea-db-user") ?? undefined, sqlPassword,
    });
    attachSignedIn(context, opened.session, undefined);
  } catch (error) {
    context.sessionError = error instanceof Error ? error.message : String(error);
  }
}
