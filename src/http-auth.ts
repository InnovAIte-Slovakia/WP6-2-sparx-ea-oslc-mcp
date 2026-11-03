/**
 * Who may call POST /mcp over HTTP.
 *
 * The endpoint runs every tool with the service account's PCS token (or the X-EA-Token a caller
 * sends) and, with the db toolset, with the SQL account — so whoever reaches the port acts with
 * those rights. With EA_MCP_AUTH_TOKEN set, a request must carry it as a bearer token; the
 * calling application (the calling application, the assistant) holds it as a secret. Without it the server
 * stays open as before, and says so at start-up unless it listens on loopback only.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value: string) => createHash("sha256").update(value).digest();

/** True when no token is configured, or the request carries exactly the configured one. */
export function mcpRequestAuthorized(
  headers: { get(name: string): string | null },
  expected: string | undefined
): boolean {
  if (!expected) return true;
  const given = /^Bearer\s+(.+)$/i.exec(headers.get("authorization")?.trim() ?? "")?.[1]?.trim();
  // Compared as digests: equal length for timingSafeEqual, and no early exit on the first byte.
  return !!given && timingSafeEqual(digest(given), digest(expected));
}

/** The start-up warning for an endpoint anyone on the network can call, or null. */
export function openEndpointWarning(host: string, token: string | undefined): string | null {
  if (token) return null;
  if (["127.0.0.1", "localhost", "::1"].includes(host.trim().toLowerCase())) return null;
  return `POST /mcp on ${host} accepts any caller: set EA_MCP_AUTH_TOKEN, ` +
    "or restrict who reaches the port (a NetworkPolicy in Kubernetes).";
}
