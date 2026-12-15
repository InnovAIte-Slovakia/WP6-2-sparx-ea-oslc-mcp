/**
 * Who may call POST /mcp over HTTP, and which application it is.
 *
 * Each application that calls ea-mcp (the modelling assistant, a chat front end, another tool)
 * holds its own bearer token. EA_MCP_CLIENTS lists them as "name:sha256-hex", so the server holds
 * only digests; the name becomes the request's client, which a user session is bound to
 * (user-session.ts) and which the audit log records. EA_MCP_AUTH_TOKEN is the older single token,
 * the client "default". With neither set the server stays open as before, and says so at start-up
 * unless it listens on loopback only.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value: string) => createHash("sha256").update(value).digest();

export interface McpClients {
  /** EA_MCP_AUTH_TOKEN: the single shared token, the client "default". */
  token?: string | undefined;
  /** EA_MCP_CLIENTS: one sha256 digest (hex) per named client. */
  clients?: Array<{ id: string; digest: string }> | undefined;
}

/** The bearer token of a request, if it carries one. */
function bearerOf(headers: { get(name: string): string | null }): string | undefined {
  return /^Bearer\s+(.+)$/i.exec(headers.get("authorization")?.trim() ?? "")?.[1]?.trim() || undefined;
}

/**
 * The calling application: its name when the request carries one of the configured tokens,
 * "anonymous" when none is configured (an open server), null when it must be refused.
 * Every configured digest is compared, in constant time each, so the time taken does not tell
 * which client a guessed token came close to.
 */
export function mcpClientOf(headers: { get(name: string): string | null }, config: McpClients): string | null {
  const named = config.clients ?? [];
  if (!config.token && named.length === 0) return "anonymous";
  const given = bearerOf(headers);
  if (!given) return null;
  const givenDigest = digest(given);
  let found: string | null = null;
  if (config.token && timingSafeEqual(givenDigest, digest(config.token))) found = "default";
  for (const client of named) {
    if (timingSafeEqual(givenDigest, Buffer.from(client.digest, "hex")) && found === null) found = client.id;
  }
  return found;
}

/** True when no token is configured, or the request carries exactly the configured one. */
export function mcpRequestAuthorized(
  headers: { get(name: string): string | null },
  expected: string | undefined
): boolean {
  return mcpClientOf(headers, { token: expected }) !== null;
}

/** The start-up warning for an endpoint anyone on the network can call, or null. */
export function openEndpointWarning(host: string, token: string | undefined, clients?: unknown[]): string | null {
  if (token || clients?.length) return null;
  if (["127.0.0.1", "localhost", "::1"].includes(host.trim().toLowerCase())) return null;
  return `POST /mcp on ${host} accepts any caller: set EA_MCP_CLIENTS (or EA_MCP_AUTH_TOKEN), ` +
    "or restrict who reaches the port (a NetworkPolicy in Kubernetes).";
}
