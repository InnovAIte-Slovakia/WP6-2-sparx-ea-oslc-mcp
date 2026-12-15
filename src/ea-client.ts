import { ServerConfig } from "./config.js";
import { currentRequestContext, RequestContext } from "./request-context.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface EaRequestInput {
  method: HttpMethod;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
}

export interface EaResponse {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  contentType: string;
  data: unknown;
}

export interface EaLoginAttempt {
  strategy: string;
  method: HttpMethod;
  path: string;
  status: number;
  statusText: string;
  tokenDetected: boolean;
  cookieDetected: boolean;
}

export interface EaLoginResult {
  token: string | null;
  sessionCookie: string | null;
  strategy: string | null;
  response: EaResponse | null;
  attempts: EaLoginAttempt[];
}

/** A bare OSLC resource identifier: el_ / pk_ / dg_ / mr_ + {GUID}. */
export const RESOURCE_IDENTIFIER_RE = /^(?:el|pk|dg|mr)_\{[0-9A-Fa-f-]{36}\}$/;

/**
 * A request URL as it may be shown: PCS takes the OSLC token as the `useridentifier` query
 * parameter, and that URL used to reach the HTTP log (EA_LOG_HTTP), error messages and every
 * read tool's result — whoever read any of them could act as the token's user.
 */
export function redactUrlToken(text: string): string {
  return text.replace(/(useridentifier=)[^&#\s"']*/gi, "$1***");
}

/** An absolute URL, or null for a path — so a refusal of the URL is not mistaken for a path. */
function parseAbsoluteUrl(pathOrUrl: string): URL | null {
  try {
    return new URL(pathOrUrl);
  } catch {
    return null;
  }
}

export class EaPcsClient {
  private readonly config: ServerConfig;
  private modelName: string | undefined;
  private token: string | undefined;
  private sessionCookie: string | undefined;
  private userFullName: string | undefined;
  private readonly httpDebugEnabled: boolean;
  private loginPromise: Promise<EaLoginResult> | null = null;

  constructor(config: ServerConfig) {
    this.config = config;
    this.modelName = config.modelName;
    this.token = config.token;
    this.httpDebugEnabled = process.env.EA_LOG_HTTP?.trim().toLowerCase() === "true";
  }

  /**
   * The context of the current HTTP request when it is ISOLATED (X-EA-* headers), else
   * undefined. See request-context.ts — an isolated request never reads another caller's
   * model or writes the shared one.
   */
  private scope(): RequestContext | undefined {
    const ctx = currentRequestContext();
    // A request that must carry a session is always its own: it never reads the shared token.
    return ctx?.isolated || ctx?.requireSession ? ctx : undefined;
  }

  getModelName(): string | undefined {
    const scope = this.scope();
    return scope ? (scope.model ?? this.modelName) : this.modelName;
  }

  setModelName(modelName: string): void {
    const scope = this.scope();
    if (scope) scope.model = modelName.trim();
    else this.modelName = modelName.trim();
  }

  clearModelName(): void {
    const scope = this.scope();
    if (scope) scope.model = undefined;
    else this.modelName = undefined;
  }

  /**
   * The caller's own token in an isolated request, else the shared (service-account) one. A
   * request that must carry a session (EA_REQUIRE_SESSION) gets its own token or none: the
   * service account is never lent to it.
   */
  getToken(): string | undefined {
    const scope = this.scope();
    if (scope?.requireSession) return scope.token;
    return scope?.token ?? this.token;
  }

  /**
   * Display name of the logged-in user ("ea-service ea-service"), read from the login
   * response's <foaf:name>. PCS wants THIS — not the token — wherever a person is named:
   * discussion creator, test runby, change requestedby. Sending the token there was
   * rejected with "XML does not contain all the required Properties".
   */
  getUserFullName(): string | undefined {
    const scope = this.scope();
    return scope?.token ? scope.userFullName : (scope?.userFullName ?? this.userFullName);
  }

  getSessionCookie(): string | undefined {
    const scope = this.scope();
    if (scope?.requireSession) return scope.sessionCookie;
    return scope?.token ? scope.sessionCookie : (scope?.sessionCookie ?? this.sessionCookie);
  }

  getDefaultQueryCapabilityPath(): string {
    return `/${this.requireModelName()}/oslc/am/qc/`;
  }

  getDefaultServiceProviderPath(): string {
    return `/${this.requireModelName()}/oslc/am/sp/`;
  }

  getDefaultConnectorCreationPath(): string {
    return `/${this.requireModelName()}/oslc/am/cf/resourcelink/`;
  }

  getDefaultResourceCreationPath(): string {
    return `/${this.requireModelName()}/oslc/am/cf/resource/`;
  }

  getDefaultTaggedValueCreationPath(): string {
    return `/${this.requireModelName()}/oslc/am/cf/taggedvalue/`;
  }

  getDefaultUpdatePath(): string {
    return `/${this.requireModelName()}/oslc/am/pu/resource/`;
  }

  getDefaultResourcePathByIdentifier(resourceIdentifier: string): string {
    return `/${this.requireModelName()}/oslc/am/resource/${resourceIdentifier}/`;
  }

  async login(username?: string, password?: string): Promise<EaLoginResult> {
    // The configured account must not stand in for a user who left out a name or password.
    if (this.scope()?.requireSession && (!username || !password)) {
      throw new Error("Sign in with your own EA user name and password; the service account is not used here.");
    }
    const effectiveUsername = username ?? this.config.username;
    const effectivePassword = password ?? this.config.password;

    if (!effectiveUsername || !effectivePassword) {
      throw new Error(
        "Missing EA credentials. Provide username/password or configure EA_PCS_USERNAME and EA_PCS_PASSWORD."
      );
    }

    // An explicit-credential login inside an isolated request belongs to that request only;
    // everything else (auto-login with the configured account) refreshes the shared session.
    const scoped = username !== undefined || password !== undefined ? this.scope() : undefined;
    const model = this.getModelName();
    const loginPaths = model
      ? [`/${model}/oslc/am/login/`, "/oslc/am/login/"]
      : ["/oslc/am/login/"];
    const pcsLoginBody = `uid=${effectiveUsername};pwd=${effectivePassword};`;

    const attempts: EaLoginAttempt[] = [];
    let selectedResponse: EaResponse | null = null;
    let selectedStrategy: string | null = null;
    let token: string | undefined;
    let sessionCookie: string | undefined;
    let userFullName: string | undefined;

    // PCS takes exactly this form (measured on 6.1: the first attempt answers 200 with the token).
    // There used to be 38 variants — form fields, Basic auth, GET — and with a wrong password
    // every one of them was another failed login against the account, enough to lock it out.
    const strategies: Array<{
      strategy: string;
      method: HttpMethod;
      path: string;
      headers?: Record<string, string>;
      body?: string;
      contentType?: string;
    }> = loginPaths.map(path => ({
      strategy: `pcs_plaintext_uid_pwd_${path.startsWith("/oslc/") ? "root" : "model"}`,
      method: "POST",
      path,
      headers: {
        Accept: "application/rdf+xml",
        "OSLC-Core-Version": "2.0",
        "Cache-Control": "no-cache"
      },
      body: pcsLoginBody,
      contentType: "text/plain"
    }));

    for (const strategy of strategies) {
      const response = await this.request({
        method: strategy.method,
        path: strategy.path,
        ...(strategy.headers ? { headers: strategy.headers } : {}),
        ...(strategy.body ? { body: strategy.body } : {}),
        ...(strategy.contentType ? { contentType: strategy.contentType } : {})
      });

      const tokenFromHeader = this.extractTokenFromHeaders(response.headers);
      const tokenFromBody = this.extractUserIdentifier(response.data);
      const cookie = this.extractCookie(response.headers);

      attempts.push({
        strategy: strategy.strategy,
        method: strategy.method,
        path: strategy.path,
        status: response.status,
        statusText: response.statusText,
        tokenDetected: Boolean(tokenFromHeader || tokenFromBody),
        cookieDetected: Boolean(cookie)
      });

      if (tokenFromHeader) {
        token = tokenFromHeader;
      } else if (tokenFromBody) {
        token = tokenFromBody;
      }

      if (cookie) {
        sessionCookie = cookie;
      }

      const fullName = typeof response.data === "string"
        ? /<foaf:name>\s*([^<]+?)\s*<\/foaf:name>/i.exec(response.data)?.[1]
        : undefined;
      if (fullName) userFullName = fullName;

      if ((response.status >= 200 && response.status < 300) || token || sessionCookie) {
        selectedResponse = response;
        selectedStrategy = strategy.strategy;
        break;
      }

      selectedResponse = response;
      // The credentials were refused: the next path would only count another failed login.
      if ([401, 403, 422].includes(response.status)) break;
    }

    if (scoped) {
      if (token) scoped.token = token;
      if (sessionCookie) scoped.sessionCookie = sessionCookie;
      if (userFullName) scoped.userFullName = userFullName;
    } else {
      if (token) this.token = token;
      if (sessionCookie) this.sessionCookie = sessionCookie;
      if (userFullName) this.userFullName = userFullName;
    }

    return {
      token: token ?? null,
      sessionCookie: sessionCookie ?? null,
      strategy: selectedStrategy,
      response: selectedResponse,
      attempts
    };
  }

  /**
   * One EA request, retried once if the server rejects the token.
   *
   * PCS tokens expire on their own schedule, and ensureAuthenticated only logs in when
   * there is NO token — so an expired one was never replaced. In practice that meant a
   * long-running agent hit 401 mid-task and lost whatever step it was on; measured five
   * times in a single working session.
   *
   * The retry is deliberately narrow: one attempt, only on 401, only when auto-login is on,
   * and never on the login endpoint itself (which would recurse). A second 401 is returned
   * as-is — that is a credentials problem, not an expiry, and hiding it behind more retries
   * would only delay the real error.
   */
  async request(input: EaRequestInput): Promise<EaResponse> {
    const response = await this.requestOnce(input);

    if (
      response.status !== 401 ||
      !this.config.autoLogin ||
      this.isLoginPath(input.path) ||
      // The caller's own token was rejected: re-logging in as the service account would
      // silently swap identities. Surface the 401 so the caller re-authenticates. The same
      // for a request that must carry a session.
      this.scope()?.token ||
      this.scope()?.requireSession
    ) {
      return response;
    }

    // Drop the rejected credentials so ensureAuthenticated actually logs in again.
    const rejectedToken = this.token;
    this.token = undefined;
    this.sessionCookie = undefined;

    try {
      await this.login();
    } catch {
      return response;   // cannot re-authenticate — surface the original 401
    }

    // Every create tool puts the token INTO the RDF body (<ss:useridentifier>) as well as the
    // header. Retrying with the old body sent the expired token again and failed with the same
    // 401 ("Invalid User Authentication Identifier") — measured live after a token expiry.
    const freshToken = this.token;
    const retry = rejectedToken && freshToken && input.body?.includes(rejectedToken)
      ? { ...input, body: input.body.split(rejectedToken).join(freshToken) }
      : input;
    return this.requestOnce(retry);
  }


  private async requestOnce(input: EaRequestInput): Promise<EaResponse> {
    const headers: Record<string, string> = {
      Accept: "application/json, application/rdf+xml, application/xml, text/plain, */*",
      "OSLC-Core-Version": "2.0",
      ...(input.headers ?? {})
    };

    await this.ensureAuthenticated(input.path);

    const token = this.getToken();
    const sessionCookie = this.getSessionCookie();

    if (token && !headers.Authorization) {
      headers.Authorization = `OSLC ${token}`;
    }

    if (sessionCookie && !headers.Cookie) {
      headers.Cookie = sessionCookie;
    }

    // CRITICAL: For GET and DELETE, useridentifier token MUST be the FIRST query param.
    // URLSearchParams.set() does not guarantee order, so we build the URL manually
    // to ensure the token comes before any oslc.where / oslc.searchTerms params.
    let url: string;
    if (token && (input.method === "GET" || input.method === "DELETE")) {
      url = this.buildUrlWithTokenFirst(input.path, token, input.query);
    } else {
      url = this.buildUrl(input.path, input.query);
    }

    if (input.contentType && !headers["Content-Type"]) {
      headers["Content-Type"] = input.contentType;
    }

    // What leaves this method — logs, error messages, the result a tool shows the model — never
    // carries the token; only the request itself does.
    const shownUrl = redactUrlToken(url);

    if (this.httpDebugEnabled) {
      console.info(
        JSON.stringify({
          component: "ea-client",
          phase: "request-start",
          method: input.method,
          url: shownUrl,
          timeoutMs: this.config.requestTimeoutMs
        })
      );
    }

    const startedAt = Date.now();
    let response: globalThis.Response;
    try {
      response = await fetch(url, {
        method: input.method,
        headers,
        body: input.body ?? null,
        signal: AbortSignal.timeout(this.config.requestTimeoutMs)
      });
    } catch (error) {
      const elapsedMs = Date.now() - startedAt;
      const message = redactUrlToken(error instanceof Error ? error.message : String(error));
      if (this.httpDebugEnabled) {
        console.error(
          JSON.stringify({
            component: "ea-client",
            phase: "request-error",
            method: input.method,
            url: shownUrl,
            timeoutMs: this.config.requestTimeoutMs,
            elapsedMs,
            message
          })
        );
      }

      if (message.toLowerCase().includes("timed out")) {
        throw new Error(
          `EA PCS request timed out after ${this.config.requestTimeoutMs} ms for ${input.method} ${shownUrl}`
        );
      }

      throw new Error(`EA PCS request failed for ${input.method} ${shownUrl}: ${message}`);
    }

    const responseHeaders: Record<string, string> = {};
    for (const [key, value] of response.headers.entries()) {
      responseHeaders[key] = value;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const rawBody = await response.text();

    if (this.httpDebugEnabled) {
      console.info(
        JSON.stringify({
          component: "ea-client",
          phase: "request-end",
          method: input.method,
          url: shownUrl,
          status: response.status,
          elapsedMs: Date.now() - startedAt
        })
      );
    }

    return {
      url: shownUrl,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      contentType,
      data: this.parseBody(contentType, rawBody)
    };
  }

  /**
   * The OSLC token, logging in first when there is none and auto-login is on. Write tools
   * put the token into the RDF body, so they need it BEFORE the request — relying on the
   * request's own auto-login left the first write after a server restart failing with
   * "Missing useridentifier token".
   */
  async ensureToken(): Promise<string | undefined> {
    await this.ensureAuthenticated("");
    return this.getToken();
  }

  private async ensureAuthenticated(pathOrUrl: string): Promise<void> {
    if (!this.config.autoLogin || this.getToken() || this.getSessionCookie() || this.isLoginPath(pathOrUrl) ||
        // Auto-login signs in the service account; a session-bound request never does.
        this.scope()?.requireSession) {
      return;
    }

    if (!this.loginPromise) {
      this.loginPromise = this.login();
    }

    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  private isLoginPath(pathOrUrl: string): boolean {
    const pathname = (() => {
      try {
        return new URL(pathOrUrl).pathname;
      } catch {
        return this.normalizeRelativePath(pathOrUrl);
      }
    })();

    return /\/oslc\/am\/login\/?$/i.test(pathname);
  }

  /**
   * Build a URL with useridentifier as the FIRST query parameter.
   *
   * CRITICAL for Sparx PCS: if oslc.where or other params are added first,
   * the server returns 401. The token must always precede other query params.
   */
  private buildUrlWithTokenFirst(
    pathOrUrl: string,
    token: string,
    extraQuery?: Record<string, string>
  ): string {
    const absolute = parseAbsoluteUrl(pathOrUrl);
    let baseStr: string;
    if (absolute) {
      const u = this.rewriteOsclOriginIfNeeded(absolute);
      baseStr = `${u.origin}${u.pathname}`;
    } else {
      baseStr = `${this.config.baseUrl}${this.normalizeRelativePath(pathOrUrl)}`;
    }

    // URL-encode the token braces: { → %7B, } → %7D
    const encodedToken = token.replace(/\{/g, "%7B").replace(/\}/g, "%7D");
    let qs = `useridentifier=${encodedToken}`;

    if (extraQuery) {
      for (const [key, value] of Object.entries(extraQuery)) {
        qs += `&${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
      }
    }

    return `${baseStr}?${qs}`;
  }

  private buildUrl(pathOrUrl: string, query?: Record<string, string>): string {
    const absolute = parseAbsoluteUrl(pathOrUrl);
    const url = absolute
      ? this.rewriteOsclOriginIfNeeded(absolute)
      : new URL(this.normalizeRelativePath(pathOrUrl), `${this.config.baseUrl}/`);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        url.searchParams.set(key, value);
      }
    }

    return url.toString();
  }

  private rewriteOsclOriginIfNeeded(url: URL): URL {
    const baseUrl = new URL(`${this.config.baseUrl}/`);
    if (url.origin === baseUrl.origin) return url;
    if (this.shouldRewriteToBaseOrigin(url)) return new URL(`${url.pathname}${url.search}${url.hash}`, baseUrl);
    // Any other host would get the request, and the token with it: an absolute URL from a tool
    // argument is the model's choice, and a prompt injection can choose it.
    throw new Error(
      `Refusing ${url.origin}: only URLs on the PCS (${baseUrl.origin}) are requested. ` +
      "Pass a path or a resource identifier instead."
    );
  }

  private shouldRewriteToBaseOrigin(url: URL): boolean {
    const pathname = url.pathname.toLowerCase();
    if (!pathname.includes("/oslc/")) {
      return false;
    }

    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return true;
    }

    const modelName = this.getModelName()?.trim().toLowerCase();
    if (!modelName) {
      return pathname.startsWith("/oslc/");
    }

    return pathname.startsWith(`/oslc/`) || pathname.startsWith(`/${modelName}/oslc/`);
  }

  private normalizeRelativePath(path: string): string {
    // A bare OSLC identifier (el_/pk_/dg_/mr_{GUID}) stands for its resource in the active
    // model, so callers never have to build /{model}/oslc/am/resource/… themselves.
    if (RESOURCE_IDENTIFIER_RE.test(path.trim())) {
      return this.getDefaultResourcePathByIdentifier(path.trim());
    }
    if (path.startsWith("/")) {
      return path;
    }
    return `/${path}`;
  }

  private requireModelName(): string {
    const modelName = this.getModelName()?.trim();
    if (!modelName) {
      throw new Error(
        "EA model is not configured. Set EA_PCS_MODEL in MCP server config or call tool ea_set_model first."
      );
    }
    return modelName;
  }

  private parseBody(contentType: string, bodyText: string): unknown {
    if (!bodyText) {
      return null;
    }

    if (contentType.includes("application/json")) {
      try {
        return JSON.parse(bodyText);
      } catch {
        return bodyText;
      }
    }

    return bodyText;
  }

  private extractUserIdentifier(data: unknown): string | null {
    if (typeof data !== "string") {
      return null;
    }

    const match = /<[^:>]*:?useridentifier>\s*([^<]+)\s*<\/[^:>]*:?useridentifier>/i.exec(data);
    return match?.[1]?.trim() ?? null;
  }

  private extractTokenFromHeaders(headers: Record<string, string>): string | null {
    const tokenHeader =
      headers["authorization"] ??
      headers["Authorization"] ??
      headers["oslc"] ??
      headers["OSLC"] ??
      null;

    if (typeof tokenHeader !== "string") {
      return null;
    }

    const cleaned = tokenHeader.replace(/^OSLC\s+/i, "").trim();
    return cleaned.length > 0 ? cleaned : null;
  }

  private extractCookie(headers: Record<string, string>): string | null {
    const setCookie = headers["set-cookie"] ?? headers["Set-Cookie"] ?? null;
    if (typeof setCookie !== "string" || setCookie.trim().length === 0) {
      return null;
    }

    const firstCookie = setCookie.split(",")[0]?.split(";")[0]?.trim() ?? "";
    return firstCookie.length > 0 ? firstCookie : null;
  }
}










