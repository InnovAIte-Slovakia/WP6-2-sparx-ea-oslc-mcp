# Architecture

> 🇸🇰 Slovenská verzia: [ARCHITECTURE.sk.md](ARCHITECTURE.sk.md)

The software has three parts:

- **ea-mcp** is an MCP server. It lets an AI agent read and change a Sparx Enterprise Architect model
  through the Pro Cloud Server (PCS).
- **The knowledge base** holds the modelling methodology, the platform catalogue, the layout policy and
  the assistant's prompts. It lives in Neo4j.
- **The modelling assistant** is a web application that talks to a person in a chat and works on the model
  through ea-mcp. It changes nothing without that person's approval.

ea-mcp can be used without the assistant, from any MCP client (Claude Desktop, Claude Code, Cursor,
LibreChat). The assistant needs ea-mcp.

## 1. Components

```mermaid
flowchart LR
  user([Architect])
  subgraph clients["Clients"]
    ui["Assistant UI<br/>React, browser"]
    api["Assistant API<br/>FastAPI, LangChain agent"]
    mcpc["Any MCP client<br/>Claude Desktop, Claude Code, Cursor"]
  end
  llm["LLM<br/>through LiteLLM or any<br/>OpenAI-compatible endpoint"]
  subgraph server["ea-mcp (Node.js, TypeScript)"]
    tr["Transport<br/>stdio or Streamable HTTP<br/>bearer token, request isolation"]
    tools["Tools in toolsets<br/>status, discovery, read,<br/>write, db, rules, raw"]
    oslc["OSLC client<br/>ea-client, ea-oslc"]
    cat["Platform catalogue<br/>and write checks"]
    lay["Layout engine<br/>ELK, dagre, rows, sequence,<br/>scorecard"]
    ren["Diagram render<br/>SVG and PNG"]
    db["SQL client<br/>db-client, db-writes,<br/>pyodbc bridge"]
    rules["Knowledge-base access<br/>guidance, prompts, resources"]
  end
  pcs["Sparx EA<br/>Pro Cloud Server<br/>OSLC REST"]
  sql[("EA repository<br/>SQL Server")]
  kb[("Neo4j<br/>knowledge base")]

  user --> ui --> api
  user --> mcpc
  api <--> llm
  mcpc <--> llm
  api -- "MCP, read tools<br/>and approved writes" --> tr
  mcpc -- MCP --> tr
  tr --> tools
  tools --> oslc --> pcs --> sql
  tools --> cat
  tools --> lay
  tools --> ren
  lay --> db
  ren --> db
  tools --> db -- "optional, db toolset" --> sql
  tools --> rules --> kb
  cat --> kb
```

| Part | Technology | Where |
|---|---|---|
| ea-mcp | Node.js 20+, TypeScript, MCP SDK 1.27, zod, elkjs, neo4j-driver | [`src/`](../src) |
| SQL bridge | Python 3 with pyodbc, started by the server as a child process | [`src/db_bridge.py`](../src/db_bridge.py) |
| Knowledge base | Neo4j 5 with seed files in JSON, or a single Cypher script | [`rules-seed/`](../rules-seed), [`kb/`](../kb) |
| Assistant API | Python 3.11+, FastAPI, LangChain and LangGraph, langchain-mcp-adapters | [`assistant/api/`](../assistant/api) |
| Assistant UI | React 19, Vite 8, served by nginx in the container | [`assistant/web/`](../assistant/web) |
| Deployment | Dockerfiles, Docker Compose, Kubernetes manifests | [`docker-compose.yml`](../docker-compose.yml), [`k8s/`](../k8s) |

## 2. ea-mcp server

| Module | Responsibility | Files |
|---|---|---|
| Entry and transport | Reads the configuration, starts stdio or Streamable HTTP (`POST/GET/DELETE /mcp`), registers tools, prompts and resources | `index.ts`, `config.ts` |
| Access and isolation | Optional bearer token on `/mcp`, one shared or one per application (`EA_MCP_CLIENTS`). Headers `X-EA-Model`, `X-EA-Token` and `X-EA-Isolated` give one request its own model and token, so callers on one server do not affect each other. User sessions (`ea_login` → `X-EA-Session`) run a request with the signed-in user's rights; `X-EA-Write-Scope` limits writes to chosen package subtrees | `http-auth.ts`, `request-context.ts` |
| Tools | 86 tools in seven toolsets. 54 are on by default. `EA_TOOLSETS` and read-only mode choose the rest | `tools.ts` |
| OSLC client | Login, the PCS token, reading and creating resources, RDF/XML for creation factories, URL checks (only the configured PCS) | `ea-client.ts`, `ea-oslc.ts` |
| Platform catalogue | The element, connector, diagram and profile types this PCS declares, read from its OSLC shapes and kept in the knowledge base. Write tools accept only these types | `oslc-api.ts`, `platform-catalog.ts`, `platform-source.ts` |
| Write checks | The checks a write runs before PCS sees it (type exists, name not taken). `ea_check_write` runs them without writing | `write-checks.ts` |
| SQL access | What OSLC cannot do: diagram geometry, styles, model roots, profile views. Writes only to an allow-listed set of tables, and only with parameterised statements | `db-client.ts`, `db-writes.ts`, `db_bridge.py` |
| Layout engine | Detects the kind of diagram from its elements and picks an engine: ELK for nested frames and lanes, rows for ArchiMate layers, a sequence layout, flat engines for the rest. A scorecard measures overlaps, containment and crossings | `layout/` |
| Diagram render | A schematic picture of a diagram from the repository's own geometry, so the agent and the user can see what was built | `render/` |
| Knowledge base access | Step-by-step methodology guidance, rules, MCP prompts and resources, server texts. Neo4j, with a JSON-file or Mongo store as alternatives | `rules/`, `server-texts.ts` |

How a write travels:

1. The agent asks `ea_rules_guidance` which step it is on, which types it may use and which rules apply.
2. A write tool validates its arguments against its schema and the platform catalogue. A wrong type or a
   taken name is refused with the reason.
3. The OSLC client sends the resource to PCS with the PCS token. PCS writes it to the repository.
4. When OSLC has no way to do a change (coordinates, styles), the db toolset does it in SQL, in the tables
   EA uses for it.
5. `auto_layout_diagram` computes the positions. `ea_db_render_diagram` draws the result for checking.

## 3. Knowledge base

The knowledge base is a graph with one root and three branches:

- **Platform:** what this PCS accepts (types and the rules about them). Generated from the PCS shapes.
- **Layout:** how diagrams are drawn (profiles, sizes, spacing).
- **Methodologies:** workflows made of steps, each step with its rules, allowed types, diagram type and
  layout profile.

The public methodologies are ArchiMate 3.1, TOGAF 10 ADM (applied with ArchiMate), the C4 model and a short
example. An organisation adds its own as a folder that stays out of the repository.

`ea_rules_guidance` returns one step at a time. The agent never reads the whole methodology at once, so
the context it gets is what the current step needs. Details, sources and loading:
[KNOWLEDGE-BASE.md](KNOWLEDGE-BASE.md).

## 4. Modelling assistant

| Module | Responsibility | Files |
|---|---|---|
| HTTP API | `/api/chat` (one turn, streamed as Server-Sent Events), `/api/actions` (run one approved change), `/api/prompts`, `/api/health` | `api/app/main.py` |
| Agent | A tool-calling loop over the selected ea-mcp read tools and two terminal tools, `propose_change` and `ask_options` | `api/app/agent.py`, `api/app/chat.py` |
| ea-mcp tools | Loads ea-mcp's tools for each turn. Read tools go to the agent; write tools do not | `api/app/ea_tools.py` |
| Proposals | Checks a proposed change against the write tool's schema and `ea_check_write`, signs it, and shows it as a card | `api/app/proposals.py` |
| Prompts | The system prompt and task prompts come from ea-mcp's knowledge base as MCP prompts; a short built-in prompt is the fallback | `api/app/prompts.py` |
| UI | Chat, diagram pictures, approval cards, option buttons. The conversation is kept in the browser | `web/src/` |

The API keeps no state between requests. The browser sends the recent history with every turn, so the
service scales by adding replicas.

## 5. Designing from a specification, with approval

```mermaid
sequenceDiagram
  actor A as Architect
  participant UI as Assistant UI
  participant API as Assistant API
  participant LLM
  participant M as ea-mcp
  participant P as PCS and repository
  A->>UI: Specification and "Design from requirements"
  UI->>API: POST /api/chat (history, model, focus)
  API->>M: prompts/get (system and task prompt from the knowledge base)
  loop until the answer is complete
    API->>LLM: messages and read tools
    LLM-->>API: tool call
    API->>M: ea_rules_guidance, ea_list_*, ea_db_render_diagram ...
    M->>P: OSLC or SQL read
    M-->>API: result
  end
  LLM-->>API: propose_change(tool, arguments, summary)
  API->>M: ea_check_write
  API-->>UI: card, signed with HMAC
  A->>UI: Approve
  UI->>API: POST /api/actions (card and signature)
  API->>M: the write tool
  M->>P: OSLC create
  M-->>UI: result with the new identifiers
```

A refused proposal never becomes a card. The model receives the reason and corrects the proposal. This is
the repeated prompting the design relies on.

## 6. Security model

- **Nothing is written without a person.** The assistant's agent has no write tool. It can only propose,
  and an approved card runs once. A prompt injection hidden in model content cannot change the model on its
  own.
- **Signed proposals.** Each card carries an HMAC of its id, tool and arguments. `/api/actions` runs only
  what was proposed and shown, and refuses a replay with 409.
- **Allowed writes only.** A proposal must name one of ten write tools and match its input schema. The SQL
  toolset writes only to listed tables, with parameters, never with values spliced into SQL text.
- **Secrets stay out of output.** Passwords and tokens are kept out of tool results, logs and errors. The
  SQL password reaches the bridge on stdin, not on the command line.
- **The network edge.** A bearer token on `/mcp` (`EA_MCP_AUTH_TOKEN`). Docker Compose publishes on
  `127.0.0.1` only. URLs that do not point to the configured PCS are refused.
- **Isolation per request.** Concurrent conversations cannot switch each other's model or reuse each
  other's token.
- **The user's own rights.** With user sessions (`EA_REQUIRE_SESSION=true`) every call into EA runs as the
  signed-in user, never as the service account; the application receives only an opaque session id, never
  the PCS token or the password. An audit log records application, user, tool and outcome.
- **Write scope.** `X-EA-Write-Scope` or `EA_WRITE_SCOPE` lets writes through only inside chosen package
  subtrees, e.g. a TO-BE model next to a customer's AS-IS model; a write whose target cannot be determined is
  refused.
- **Untrusted XML.** A response with a DOCTYPE or ENTITY declaration is refused before parsing, and a
  response that cannot be read is an error, not an empty result.

Hardening a shared installation: [DEPLOYMENT.md, section 6](DEPLOYMENT.md#6-hardening-a-shared-installation).

## 7. Deployment variants

| Variant | Use | Guide |
|---|---|---|
| stdio on a workstation | One person, a local MCP client | [DEPLOYMENT.md §3](DEPLOYMENT.md#3-on-a-workstation) |
| Docker Compose | ea-mcp, Neo4j and the assistant on one machine | [DEPLOYMENT.md §4](DEPLOYMENT.md#4-with-docker-compose) |
| Kubernetes | A shared server for a team, with a seed job for the knowledge base | [DEPLOYMENT.md §5](DEPLOYMENT.md#5-on-kubernetes) |

Every variant needs a Sparx EA Pro Cloud Server with OSLC enabled and an account with rights on the model.
SQL Server access is needed only for the db toolset (geometry, layout, rendering).

## 8. Tests

- **Server:** 455 unit tests (`npm test`), with layout fixtures taken from real diagrams.
- **Assistant API:** 73 tests (`pytest`), with a scripted model in place of the LLM.
- **CI:** both suites run on every push ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)).
- **Live scenarios and the P1 and P2 evaluations** run against a real PCS:
  [TEST-SCENARIOS.md](TEST-SCENARIOS.md), [EVALUATION.md](EVALUATION.md).
