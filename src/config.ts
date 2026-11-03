import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export enum TransportMode {
  STDIO = "stdio",
  SSE = "sse",
  STREAMABLE_HTTP = "streamable-http"
}

export const TOOLSETS = ["status", "discovery", "read", "write", "raw", "db", "rules"] as const;
export type ToolsetId = (typeof TOOLSETS)[number];

export interface ServerConfig {
  version: string;
  transportMode: TransportMode;
  host: string;
  port: number;
  /** Bearer token a caller of POST /mcp must send (EA_MCP_AUTH_TOKEN); unset = no check. */
  mcpAuthToken?: string;
  baseUrl: string;
  modelName?: string;
  token?: string;
  username?: string;
  password?: string;
  autoLogin: boolean;
  readOnlyMode: boolean;
  /**
   * Hide the knowledge-base WRITE tools (ea_rules_upsert, ea_rules_delete) while every EA
   * tool keeps working. For a knowledge base shared with others — production Neo4j holds
   * another team's knowledge base beside ours — an agent must read the methodology, not
   * edit it. EA_READ_ONLY_MODE cannot do this: it also stops the agent modelling.
   */
  rulesReadOnly: boolean;
  toolsets: Set<ToolsetId>;
  requestTimeoutMs: number;
  webEaBaseUrl?: string;
  webEaItemUrlTemplate?: string;
  /** MS SQL direct DB connection (optional — enables "db" toolset) */
  db?: {
    server: string;
    port: number;
    database: string;
    /** Optional — omit to use Windows Integrated Authentication */
    user?: string;
    /** Optional — omit to use Windows Integrated Authentication */
    password?: string;
    /**
     * Optional Windows domain for NTLM auth over TCP (e.g. "CORP").
     * Required when connecting to a remote SQL Server with Windows Auth.
     */
    domain?: string;
    trustServerCertificate: boolean;
    connectTimeoutMs: number;
    requestTimeoutMs: number;
  };
}

function parseCliArgs(argv: string[]): Record<string, string> {
  const cliArgs: Record<string, string> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg || !arg.startsWith("--")) {
      continue;
    }

    const [rawKey, inlineValue] = arg.slice(2).split("=", 2);
    if (!rawKey) {
      continue;
    }

    if (inlineValue !== undefined) {
      cliArgs[rawKey] = inlineValue;
      continue;
    }

    const nextArg = argv[index + 1];
    if (nextArg && !nextArg.startsWith("--")) {
      cliArgs[rawKey] = nextArg;
      index += 1;
      continue;
    }

    cliArgs[rawKey] = "true";
  }

  return cliArgs;
}

function getConfigValue(
  cliArgs: Record<string, string>,
  cliKey: string,
  envKey: string,
  defaultValue?: string
): string | undefined {
  return cliArgs[cliKey] ?? process.env[envKey] ?? defaultValue;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) {
    return defaultValue;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  return defaultValue;
}

function parseToolsets(rawValue: string | undefined, readOnlyMode: boolean): Set<ToolsetId> {
  const defaults: ToolsetId[] = readOnlyMode
    ? ["status", "discovery", "read"]
    : ["status", "discovery", "read", "write"];

  if (!rawValue || rawValue.trim().length === 0) {
    return new Set(defaults);
  }

  const normalized = rawValue
    .split(",")
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);

  if (normalized.includes("all")) {
    const all = new Set<ToolsetId>(TOOLSETS);
    if (readOnlyMode) {
      all.delete("write");
    }
    return all;
  }

  const selected = new Set<ToolsetId>();
  for (const candidate of normalized) {
    if ((TOOLSETS as readonly string[]).includes(candidate)) {
      selected.add(candidate as ToolsetId);
    }
  }

  if (selected.size === 0) {
    return new Set(defaults);
  }

  if (readOnlyMode) {
    selected.delete("write");
  }

  return selected;
}

function readPackageVersion(): string {
  const currentFilePath = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFilePath);
  const packageJsonPath = path.resolve(currentDir, "../package.json");

  try {
    if (!fs.existsSync(packageJsonPath)) {
      return "0.1.0";
    }

    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { version?: string };
    return packageJson.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export function loadConfig(argv = process.argv.slice(2)): ServerConfig {
  const cliArgs = parseCliArgs(argv);

  const readOnlyMode = parseBoolean(
    getConfigValue(cliArgs, "read-only", "EA_READ_ONLY_MODE"),
    false
  );
  const rulesReadOnly = parseBoolean(
    getConfigValue(cliArgs, "rules-read-only", "EA_RULES_READ_ONLY"),
    false
  );

  const transportMode = (() => {
    const useStreamableHttp = parseBoolean(
      getConfigValue(cliArgs, "streamable-http", "STREAMABLE_HTTP"),
      false
    );
    if (useStreamableHttp) {
      return TransportMode.STREAMABLE_HTTP;
    }

    const useSse = parseBoolean(getConfigValue(cliArgs, "sse", "SSE"), false);
    if (useSse) {
      return TransportMode.SSE;
    }

    return TransportMode.STDIO;
  })();

  const rawConfig = {
    host: getConfigValue(cliArgs, "host", "HOST", "127.0.0.1"),
    port: getConfigValue(cliArgs, "port", "PORT", "3003"),
    mcpAuthToken: normalizeOptionalString(getConfigValue(cliArgs, "mcp-auth-token", "EA_MCP_AUTH_TOKEN")),
    baseUrl: getConfigValue(cliArgs, "base-url", "EA_PCS_BASE_URL"),
    modelName: normalizeOptionalString(getConfigValue(cliArgs, "model", "EA_PCS_MODEL")),
    token: normalizeOptionalString(getConfigValue(cliArgs, "token", "EA_PCS_TOKEN")),
    username: normalizeOptionalString(getConfigValue(cliArgs, "username", "EA_PCS_USERNAME")),
    password: normalizeOptionalString(getConfigValue(cliArgs, "password", "EA_PCS_PASSWORD")),
    autoLogin: parseBoolean(getConfigValue(cliArgs, "auto-login", "EA_AUTO_LOGIN"), true),
    requestTimeoutMs: getConfigValue(
      cliArgs,
      "request-timeout-ms",
      "EA_REQUEST_TIMEOUT_MS",
      "30000"
    ),
    webEaBaseUrl: normalizeOptionalString(
      getConfigValue(cliArgs, "webea-base-url", "EA_WEBEA_BASE_URL")
    ),
    webEaItemUrlTemplate: normalizeOptionalString(
      getConfigValue(cliArgs, "webea-item-url-template", "EA_WEBEA_ITEM_URL_TEMPLATE")
    ),
    toolsetsRaw: normalizeOptionalString(getConfigValue(cliArgs, "toolsets", "EA_TOOLSETS")),
    // DB direct connection
    dbServer: normalizeOptionalString(getConfigValue(cliArgs, "db-server", "EA_DB_SERVER")),
    dbPort: getConfigValue(cliArgs, "db-port", "EA_DB_PORT", "1433"),
    dbDatabase: normalizeOptionalString(getConfigValue(cliArgs, "db-database", "EA_DB_DATABASE")),
    dbUser: normalizeOptionalString(getConfigValue(cliArgs, "db-user", "EA_DB_USER")),
    dbPassword: normalizeOptionalString(getConfigValue(cliArgs, "db-password", "EA_DB_PASSWORD")),
    dbDomain: normalizeOptionalString(getConfigValue(cliArgs, "db-domain", "EA_DB_DOMAIN")),
    dbTrustCert: getConfigValue(cliArgs, "db-trust-cert", "EA_DB_TRUST_SERVER_CERTIFICATE", "true"),
    dbConnectTimeoutMs: getConfigValue(cliArgs, "db-connect-timeout-ms", "EA_DB_CONNECT_TIMEOUT_MS", "15000"),
    dbRequestTimeoutMs: getConfigValue(cliArgs, "db-request-timeout-ms", "EA_DB_REQUEST_TIMEOUT_MS", "30000")
  };

  const parsed = z
    .object({
      host: z.string().min(1),
      port: z.coerce.number().int().min(1).max(65535),
      mcpAuthToken: z.string().min(16, "EA_MCP_AUTH_TOKEN must be at least 16 characters").optional(),
      baseUrl: z.string().url(),
      modelName: z.string().min(1).optional(),
      token: z.string().min(1).optional(),
      username: z.string().min(1).optional(),
      password: z.string().min(1).optional(),
      autoLogin: z.boolean(),
      requestTimeoutMs: z.coerce.number().int().min(1).max(300_000),
      webEaBaseUrl: z.string().url().optional(),
      webEaItemUrlTemplate: z.string().min(1).optional(),
      toolsetsRaw: z.string().optional(),
      dbServer: z.string().min(1).optional(),
      dbPort: z.coerce.number().int().min(1).max(65535),
      dbDatabase: z.string().min(1).optional(),
      dbUser: z.string().min(1).optional(),
      dbPassword: z.string().min(1).optional(),
      dbDomain: z.string().min(1).optional(),
      dbTrustCert: z.string(),
      dbConnectTimeoutMs: z.coerce.number().int().min(1).max(300_000),
      dbRequestTimeoutMs: z.coerce.number().int().min(1).max(300_000)
    })
    .parse(rawConfig);

  // Build optional DB config only when server is present (database, user/password optional — passed per tool call)
  const dbConfig =
    parsed.dbServer
      ? {
          server: parsed.dbServer,
          port: parsed.dbPort,
          // Fall back to the PCS model name: a Pro Cloud model and the SQL database
          // behind it carry the same name, and the layout write-back path already
          // assumes exactly this (config.db.database || client.getModelName()). Without
          // the fallback the nine db tools answer "Database not specified" on a server
          // where auto_layout_diagram works fine — the inconsistency reads as a bug in
          // whichever tool you happened to call. An explicit `database` argument, or
          // EA_DB_DATABASE, still wins.
          database: parsed.dbDatabase ?? parsed.modelName ?? "",
          ...(parsed.dbUser     ? { user: parsed.dbUser }         : {}),
          ...(parsed.dbPassword ? { password: parsed.dbPassword } : {}),
          ...(parsed.dbDomain   ? { domain: parsed.dbDomain }     : {}),
          trustServerCertificate: parseBoolean(parsed.dbTrustCert, true),
          connectTimeoutMs: parsed.dbConnectTimeoutMs,
          requestTimeoutMs: parsed.dbRequestTimeoutMs
        }
      : undefined;

  return {
    version: readPackageVersion(),
    transportMode,
    host: parsed.host,
    port: parsed.port,
    ...(parsed.mcpAuthToken ? { mcpAuthToken: parsed.mcpAuthToken } : {}),
    baseUrl: parsed.baseUrl.replace(/\/+$/, ""),
    ...(parsed.modelName ? { modelName: parsed.modelName } : {}),
    ...(parsed.token ? { token: parsed.token } : {}),
    ...(parsed.username ? { username: parsed.username } : {}),
    ...(parsed.password ? { password: parsed.password } : {}),
    autoLogin: parsed.autoLogin,
    readOnlyMode,
    rulesReadOnly,
    toolsets: parseToolsets(parsed.toolsetsRaw, readOnlyMode),
    requestTimeoutMs: parsed.requestTimeoutMs,
    ...(parsed.webEaBaseUrl ? { webEaBaseUrl: parsed.webEaBaseUrl.replace(/\/+$/, "") } : {}),
    ...(parsed.webEaItemUrlTemplate ? { webEaItemUrlTemplate: parsed.webEaItemUrlTemplate } : {}),
    ...(dbConfig ? { db: dbConfig } : {})
  };
}


