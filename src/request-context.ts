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

export interface RequestContext {
  isolated: boolean;
  model?: string | undefined;
  token?: string | undefined;
  sessionCookie?: string | undefined;
  /** Display name of the user the request's own token belongs to (from its login). */
  userFullName?: string | undefined;
}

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
  return {
    isolated: flagged || !!model || !!token,
    ...(model ? { model } : {}),
    ...(token ? { token } : {}),
  };
}
