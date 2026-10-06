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
import { registerEnabledTools } from "./tools.js";
import { registerRulesResources } from "./rules/resources.js";
import { contextFromHeaders, runInRequestContext } from "./request-context.js";

const config = loadConfig();

/**
 * Methodology instructions.
 *
 * The knowledge base is ea-mcp's own — a Neo4j graph reached through `ea_rules_guidance`
 * (see src/rules/). Earlier revisions delegated this to a KB search tool in a *different*
 * MCP server, which meant the server could neither call it nor verify it existed, and the
 * methodology silently went unconsulted whenever that server was down. Owning the store
 * removes the indirection: the lookup is a tool this server answers itself.
 *
 * Emitted only when the "rules" toolset is enabled — without it the tool is not
 * registered, and instructing an agent to call a tool it cannot see is worse than saying
 * nothing.
 */
const METHODOLOGY_INSTRUCTIONS = config.toolsets.has("rules")
  ? `

Methodology — consult it BEFORE you model:
This server carries the modelling methodology as a navigable knowledge base. Before calling any tool
that **creates or updates** EA model content (ea_create_*, ea_update_resource, ea_add_element*_to_diagram,
ea_place_on_diagram_raw), call \`ea_rules_guidance\` with the task you are about to perform — e.g.
"application architecture", "data model", "sequence diagram".

It returns only what that step needs: the step's goal, the rules that govern it, the element and
connector types it may use, and pointers to the adjacent steps. Walk it step by step rather than
pulling the whole methodology in at once. Call it with no arguments first to see the workflow.

Apply what it returns — naming conventions, stereotypes, which connector types this PCS can actually
create, which diagram type fits — and cite the rule_code you applied so the user can verify it.

If the knowledge base is unreachable, say so plainly, proceed using the conventions already present in
the target model, and flag that the methodology could not be consulted. Do not stall the task.`
  : "";

const SERVER_INSTRUCTIONS = `You are connected to ea-mcp, an MCP server for Sparx Enterprise Architect
via Pro Cloud Server (OSLC), with optional direct SQL access for what OSLC cannot express.

Start by calling \`ea_status\` (connection, active model, enabled toolsets) and, when you intend to work
with diagrams, \`ea_get_capabilities\` — diagram geometry requires the "db" toolset because OSLC exposes
no coordinates. Read-only tools (ea_get_*, ea_list_*, ea_query_*, ea_search_*) are always safe to call
first to understand the model before changing it.${METHODOLOGY_INSTRUCTIONS}`;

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
      instructions: SERVER_INSTRUCTIONS
    }
  );

  const { enabledTools } = registerEnabledTools(server, { client: sharedClient, config });

  // Rules resources ride along with the "rules" toolset: same store, second surface.
  // Tools are model-invoked; resources are client-attachable, which is what a methodology
  // the agent is meant to follow actually needs.
  if (config.toolsets.has("rules")) {
    registerRulesResources(server);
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

      logger.info("MCP request received");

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
        return await runInRequestContext(contextFromHeaders(request.headers), () =>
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
    { host: config.host, port: config.port },
    "EA MCP Streamable HTTP server listening (Bun)"
  );
}

async function runServer(activeConfig: ServerConfig): Promise<void> {
  switch (activeConfig.transportMode) {
    case TransportMode.STDIO:
      await startStdioServer();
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
