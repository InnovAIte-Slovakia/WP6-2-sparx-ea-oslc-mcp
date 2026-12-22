#!/usr/bin/env node

try {
  // .env in the working directory first, then the one next to the package. An MCP client
  // launches a stdio server from ITS OWN working directory, where there is no ea-mcp .env —
  // the server then died on a missing EA_PCS_BASE_URL before answering `initialize`.
  // `quiet`: dotenv 17 otherwise prints a banner to stdout, which is the MCP channel.
  const dotenv = await import("dotenv");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  dotenv.config({ path: [resolve(process.cwd(), ".env"), resolve(packageRoot, ".env")], quiet: true });
} catch {
  // Optional in production contexts where dotenv is omitted.
}

import { destination, pino } from "pino";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { loadConfig, ServerConfig, TransportMode } from "./config.js";
import { EaPcsClient } from "./ea-client.js";
import { dbToolsetNotice, registerEnabledTools } from "./tools.js";
import { registerRulesResources } from "./rules/resources.js";
import { registerAssistantPrompts } from "./rules/prompts.js";
import { mcpClientOf, openEndpointWarning } from "./http-auth.js";
import { attachSession } from "./session-login.js";
import { contextFromHeaders, runInRequestContext } from "./request-context.js";
import { keepPlatformCatalogCurrent } from "./platform-source.js";
import { keepServerTextsCurrent, serverInstructions } from "./server-texts.js";
import { getRulesProvider } from "./rules/index.js";

const config = loadConfig();

const loggerOptions =
  config.transportMode === TransportMode.STDIO
    ? { level: process.env.LOG_LEVEL ?? "info" }
    : {
        level: process.env.LOG_LEVEL ?? "info",
        transport: {
          target: "pino-pretty",
          options: {
            colorize: true,
            destination: 2,
            translateTime: "SYS:standard"
          }
        }
      };

// Over stdio, STDOUT is the MCP channel: every line on it must be a JSON-RPC message. pino
// defaults to stdout, so the startup log landed in front of the initialize response and an
// MCP client could reject the server. Logs go to stderr in that mode.
const logger = config.transportMode === TransportMode.STDIO
  ? pino(loggerOptions, destination(2))
  : pino(loggerOptions);
const sharedClient = new EaPcsClient(config);
let startupLogEmitted = false;

function createServerInstance(): McpServer {
  const server = new McpServer(
    {
      name: "ea-mcp",
      version: config.version
    },
    {
      // From the knowledge base (src/server-texts.ts). The methodology part only with the rules
      // toolset: telling an agent to call a tool it cannot see is worse than saying nothing.
      instructions: serverInstructions(config.toolsets.has("rules"))
    }
  );

  const { enabledTools } = registerEnabledTools(server, { client: sharedClient, config });

  // Rules resources and assistant prompts ride along with the "rules" toolset: same store,
  // more surfaces. Tools are model-invoked; resources are client-attachable, which is what a
  // methodology the agent is meant to follow actually needs; prompts are how a client (the
  // bundled assistant, or any other) gets its working instructions from the same knowledge base.
  if (config.toolsets.has("rules")) {
    registerRulesResources(server);
    registerAssistantPrompts(server);
  }

  if (!startupLogEmitted) {
    logger.info(
      {
        transportMode: config.transportMode,
        readOnlyMode: config.readOnlyMode,
        toolsets: Array.from(config.toolsets),
        enabledTools
      },
      "EA MCP server initialized"
    );
    startupLogEmitted = true;
  }

  return server;
}

async function startStdioServer(): Promise<void> {
  const server = createServerInstance();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function getBunRuntime() {
  const bun = (globalThis as { Bun?: { serve: (options: unknown) => unknown } }).Bun;
  if (!bun || typeof bun.serve !== "function") {
    throw new Error(
      "Bun runtime is required for HTTP transport modes. Start with `bun run src/index.ts`."
    );
  }
  return bun;
}

function createJsonRpcInternalError(message: string): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32603,
        message
      },
      id: null
    },
    { status: 500 }
  );
}

async function startBunStreamableHttpServer(): Promise<void> {
  const bun = getBunRuntime();

  bun.serve({
    hostname: config.host,
    port: config.port,
    fetch: async (request: Request) => {
      const requestUrl = new URL(request.url);

      if (requestUrl.pathname === "/health") {
        return Response.json({
          status: "healthy",
          transport: TransportMode.STREAMABLE_HTTP,
          sessions: null,
          version: config.version
        });
      }

      if (requestUrl.pathname !== "/mcp") {
        return new Response("Not Found", { status: 404 });
      }

      if (request.method !== "POST") {
        return new Response("Method not allowed. Use POST /mcp.", { status: 405 });
      }

      const clientId = mcpClientOf(request.headers, { token: config.mcpAuthToken, clients: config.mcpClients });
      if (clientId === null) {
        return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }

      logger.info({ client: clientId }, "MCP request received");

      let transport: WebStandardStreamableHTTPServerTransport;
      transport = new WebStandardStreamableHTTPServerTransport({
        // Stateless JSON response mode is more robust across client reconnect behaviour.
        enableJsonResponse: true
      });

      transport.onclose = () => {
        logger.info("Streamable HTTP transport closed");
      };

      try {
        const server = createServerInstance();
        await server.connect(transport as Parameters<McpServer["connect"]>[0]);
        // X-EA-Model / X-EA-Token / X-EA-Isolated make this request's model and token its
        // own — see request-context.ts. Tool handlers run inside handleRequest, so they
        // inherit the context.
        // X-EA-Session / X-EA-User attach the signed-in user's token and SQL login (session-login.ts).
        const context = { ...contextFromHeaders(request.headers), clientId };
        await attachSession({ client: sharedClient, config }, context, request.headers);
        context.audit = entry => logger.info({ client: clientId, user: context.user ?? null, ...entry }, "tool call");
        return await runInRequestContext(context, () =>
          transport.handleRequest(request));
      } catch (error) {
        logger.error({ err: error }, "Failed to handle Streamable HTTP request");
        return createJsonRpcInternalError(
          error instanceof Error ? error.message : "Internal server error"
        );
      }
    }
  });

  logger.info(
    {
      host: config.host, port: config.port,
      auth: config.mcpClients?.length ? `clients: ${config.mcpClients.map(c => c.id).join(", ")}` : config.mcpAuthToken ? "bearer" : "none",
      userSessions: config.requireSession ? "required" : "optional",
    },
    "EA MCP Streamable HTTP server listening (Bun)"
  );
  const openWarning = openEndpointWarning(config.host, config.mcpAuthToken, config.mcpClients);
  if (openWarning) logger.warn(openWarning);
}

async function runServer(activeConfig: ServerConfig): Promise<void> {
  // What PCS can create comes from the knowledge base (the seed files until it answers); the tool
  // schemas are built from it, so it is read before the first request is served.
  await keepPlatformCatalogCurrent(getRulesProvider(logger), logger);
  await keepServerTextsCurrent(getRulesProvider(logger), logger);
  const dbNotice = dbToolsetNotice(activeConfig.toolsets);
  if (dbNotice) logger.warn(dbNotice);
  switch (activeConfig.transportMode) {
    case TransportMode.STDIO:
      await startStdioServer();
      break;
    case TransportMode.SSE:
      throw new Error("SSE transport is not supported in Bun mode. Use STREAMABLE_HTTP=true.");
      break;
    case TransportMode.STREAMABLE_HTTP:
      await startBunStreamableHttpServer();
      break;
    default: {
      const exhaustiveCheck: never = activeConfig.transportMode;
      throw new Error(`Unsupported transport mode: ${exhaustiveCheck}`);
    }
  }
}

runServer(config).catch(error => {
  // pino serialises an Error only under `err`; under `error` it logged `{}` and every
  // startup failure in the cluster read as an empty object.
  logger.error({ err: error }, "Failed to start ea-mcp");
  process.exit(1);
});
