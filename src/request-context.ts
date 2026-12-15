/**
 * Per-request EA context for the HTTP transport.
 *
 * The server keeps ONE EaPcsClient for the whole process, so the active model and the OSLC
 * token used to be process-wide: a caller running `ea_set_model` switched the model for
 * every other caller in flight, and the db tools (whose database follows the model) went
 * with it. Two concurrent exports could write into each other's model.
 *
 * A request becomes ISOLATED when it carries any of these headers:
 *
 *   X-EA-Model: DemoModel           the model for this request only
 *   X-EA-Token: <oslc token>    the caller's own OSLC token for this request only
 *   X-EA-Isolated: true         isolate without overriding anything
 *   X-EA-Write-Scope: pk_{…},…  writes only into these packages' subtrees (write-scope.ts)
 *   X-EA-Session: <id>          the user session ea_login opened (user-session.ts)
 *   X-EA-User / X-EA-Password   sign in as this user on this request (a client that keeps no state)
 *
 * Inside an isolated request, `ea_set_model` and an explicit-credential `ea_login` change
 * only that request's context — never the shared client. Without the headers everything
 * behaves as before (shared state), which is what single-user agents over STDIO or a chat
 * front-end rely on.
 *
 * An isolated request without its own token still uses the shared service-account token:
 * that identity is the same for everyone, so sharing it leaks nothing.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { parseWriteScope, type WriteScope } from "./write-scope.js";

export interface RequestContext {
  isolated: boolean;
  model?: string | undefined;
  token?: string | undefined;
  sessionCookie?: string | undefined;
  /** Display name of the user the request's own token belongs to (from its login). */
  userFullName?: string | undefined;
  /** The packages this request may write into; an unreadable header refuses every write. */
  writeScope?: WriteScope | undefined;
  /** The calling application, from its bearer token (http-auth.ts); unset over STDIO. */
  clientId?: string | undefined;
  /**
   * EA_REQUIRE_SESSION: nothing on this request may fall back to the service account — no shared
   * token, no auto-login, no configured SQL account. Without a session a tool is refused.
   */
  requireSession?: boolean | undefined;
  /** The signed-in user (user-session.ts), once a session is attached. */
  user?: string | undefined;
  /** The X-EA-Session id this request came with, for ea_logout. */
  sessionId?: string | undefined;
  /** The user's SQL login for the db toolset, from the session. */
  dbUser?: string | undefined;
  dbPassword?: string | undefined;
  /** "sql-gated": token is the service account's, allowed only within the SQL entitlement below. */
  oslcMode?: "user" | "sql-gated" | undefined;
  oslcRead?: boolean | undefined;
  oslcWrite?: boolean | undefined;
  /** Why the request has no session although it asked for one (expired, sign-in refused). */
  sessionError?: string | undefined;
  /** Where a tool call is recorded: who, which tool, write or read, outcome — never a secret. */
  audit?: ((entry: { tool: string; write: boolean; ok: boolean }) => void) | undefined;
}

/** What a tool refused for want of a session says. */
export const NO_SESSION_MESSAGE =
  "No EA session: sign in with ea_login (your own EA user name and password) and send the returned " +
  "sessionId as X-EA-Session on every later call.";

const storage = new AsyncLocalStorage<RequestContext>();

export function runInRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** Build the context for one HTTP request from its headers. */
export function contextFromHeaders(headers: { get(name: string): string | null }): RequestContext {
  const model = headers.get("x-ea-model")?.trim() || undefined;
  const token = headers.get("x-ea-token")?.trim() || undefined;
  const flagged = headers.get("x-ea-isolated")?.trim().toLowerCase() === "true";
  const writeScope = parseWriteScope(headers.get("x-ea-write-scope"), "X-EA-Write-Scope");
  const sessionId = headers.get("x-ea-session")?.trim() || undefined;
  const signsIn = !!headers.get("x-ea-user")?.trim();
  return {
    isolated: flagged || !!model || !!token || !!writeScope || !!sessionId || signsIn,
    ...(sessionId ? { sessionId } : {}),
    ...(model ? { model } : {}),
    ...(token ? { token } : {}),
    ...(writeScope ? { writeScope } : {}),
  };
}
