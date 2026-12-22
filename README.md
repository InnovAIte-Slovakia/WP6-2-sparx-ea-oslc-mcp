# Sparx EA OSLC MCP Server

> 🇸🇰 Slovenská verzia: [README.sk.md](README.sk.md)

An MCP server for Sparx Enterprise Architect through the Pro Cloud Server (PCS) OSLC API. It lets AI agents read and create EA model content — packages, elements, diagrams, connectors, attributes, operations, tagged values, tests, discussions and other project content — over the **OSLC HTTP API**. Optionally it also connects directly to the MS SQL Server database for operations the OSLC API does not support (repositioning diagram objects, creating model roots, profile stereotypes), and it serves modelling guidance from a Neo4j knowledge base.

Not affiliated with or endorsed by Sparx Systems; direct database writes are not approved by Sparx — see
[Sparx Systems: trademarks and direct database access](#sparx-systems-trademarks-and-direct-database-access).

## Contents

- [Motivation and approach](#motivation-and-approach)
- [Related tools](#related-tools)
- [Architecture](#architecture)
- [Sparx Systems: trademarks and direct database access](#sparx-systems-trademarks-and-direct-database-access)
- [Requirements](#requirements)
- [Install and build](#install-and-build)
- [Configuration](#configuration)
- [Running](#running)
- [Docker](#docker)
- [Kubernetes](#kubernetes)
- [MCP client configuration](#mcp-client-configuration)
- [Tools — overview](#tools--overview)
- [Auto Layout](#auto-layout)
- [Agent workflow](#agent-workflow)
- [OSLC API notes](#oslc-api-notes)
- [Project context](#project-context)
- [License](#license)

Further documents:
[User guide](docs/USER-GUIDE.md) (the assistant and an MCP client, step by step, with screenshots) ·
[Architecture](docs/ARCHITECTURE.md) (components, modules, flows, security model) ·
[Deployment](docs/DEPLOYMENT.md) (workstation, Docker Compose, Kubernetes, hardening) ·
[Knowledge base](docs/KNOWLEDGE-BASE.md) (the ArchiMate, TOGAF and C4 methodologies, loading them into Neo4j, adding your own) ·
[Test scenarios](docs/TEST-SCENARIOS.md) (unit tests, live scenarios, P1 and P2) ·
[Evaluation](docs/EVALUATION.md) (live scenarios, P1 and P2 results) ·
[Changelog](CHANGELOG.md) ·
[Modelling assistant](assistant/README.md).

---

## Motivation and approach

### Why an MCP server, and why this way

Sparx Enterprise Architect is the modelling tool of choice in many large organisations, but it was built for a
person sitting at a Windows desktop. Its only official automation surface, the COM Automation Interface, needs a
running, licensed EA on Windows with an interactive desktop session. That rules out the way AI agents are deployed
today: a stateless service on Linux, scaled in Kubernetes, called by many users at once.

The project started from a different question: **what can an agent do with an EA model without any EA
installation at all?** The answer is this server. It needs only two things that already exist wherever EA is
used in a team: the Pro Cloud Server (PCS) with its OSLC REST API, and the SQL Server database behind it.
The server itself is a Bun/Node process in a Debian container. No EA licence, no Windows, no desktop.

Along the way it also became a research instrument for a second question of the project: **how should an
agent be told how to model**, so that it follows an organisation's methodology instead of inventing one.

### Finding the edges of the OSLC API

The OSLC API covers reading and creating model content well, but it was never meant to drive a whole modelling
workflow. Most of the engineering here went into measuring exactly where it stops and what to do about it.
Every limitation below was verified against a live PCS 6.1 and is written into the code as a comment next to
the code that handles it, so a later reader knows which behaviour was observed and which was assumed. Where OSLC
has no operation at all, the optional `db` toolset writes the operator's own repository database instead; see
[Sparx Systems: trademarks and direct database access](#sparx-systems-trademarks-and-direct-database-access).

| OSLC behaviour (measured) | What the server does |
|---|---|
| The login token must be the **first** query parameter, otherwise 401. Tokens expire mid-session. | URLs are built by hand with the token first; one narrow retry on 401 re-logs and swaps the token inside the RDF body too. |
| A stereotype is settable at create time and read-only afterwards. | Tool descriptions say "set it here or never"; the DB toolset can bind a real profile stereotype later. |
| Six connector types return HTTP 400 (`Abstraction`, `Composition`, `Include`, `Extend`, `Realization`, `Trace`). `Realisation` with British spelling works. | The closed list is enforced before the request; the DB toolset retypes a supported connector into the wanted one. The same facts live in the knowledge base as `FALLS_BACK_TO` edges. |
| Creating a connector returns the **source element's** URL, not the connector's. | With the DB toolset the server reads the newest connector between the two ends back by `Connector_ID`; without it, it says the id is unknown instead of guessing. |
| `cf/diagramobject/` refuses any element already shown on **any** diagram (409), even onto an empty diagram, and silently discards the coordinates it is given. | With the `db` toolset, placement inserts into `t_diagramobjects` directly, with a proper DUID. 401/403 are never routed around. |
| OSLC exposes no geometry, no z-order, no connector direction (`linkedresources` is symmetric), and lists no package objects on a diagram. | Direction and geometry are read from `t_connector` and `t_diagramobjects`. |
| A diagram built over OSLC has no drawn links; EA draws them only when a person drags elements onto a canvas. | The layout engine writes `t_diagramlinks` rows with the leaving edge and bend points. |
| Model roots, use-case scenarios, element ownership and composite diagrams have no OSLC path at all. | Dedicated DB tools (`ea_db_create_model_root`, `ea_db_set_use_case_scenarios`, `ea_db_set_element_properties`, `ea_db_set_diagram_properties`). |
| Collections come back whole (a diagram listing of 247 kB), with about half the rows duplicated. | Server-side paging and de-duplication by GUID, keeping the richest row. |

### Direct SQL, kept on a short leash

Direct database access is the only way to finish a diagram, and also the largest attack surface of the
deployment. It is therefore confined to one module, `src/db-writes.ts`, which is pure (no I/O, fully unit
tested) and enforces the rules for every write tool rather than trusting each tool to behave:

- seven whitelisted tables; a statement against any other table is refused before it leaves the process;
- parameterised statements only, from fixed templates; a value is never spliced into SQL text;
- one tool call is one transaction (`SET XACT_ABORT ON`), so a diagram is either fully updated or untouched;
- per-item outcomes come back from a table variable in the same round trip, so the agent is told "3 of 4 applied";
- the Windows credentials travel to the Python/pyodbc bridge over stdin, never argv, because argv is visible
  in the process list.

### Layout as a first-class problem

An agent can create a correct model in seconds and still produce a diagram nobody can read. EA's own layout
is only reachable through COM, so the server computes layout itself, and treats it as an engineering problem
with measurable output rather than a cosmetic step:

- **The artifact type is detected from element composition**, not from the EA diagram type, because in the
  reference model not one diagram had a stereotype and requirement diagrams were typed `Custom`.
- **Nesting is derived from two signals** with a defined precedence: an explicit model relationship
  (Aggregation, Composition, Nesting) beats overlapping rectangles, because on a diagram the server already
  laid out the rectangles are its own previous output, and deferring to them would cement a bad run.
- **Compound graphs and swimlanes** use ELK, the only engine that handles both with one mechanism;
  ArchiMate views use a deterministic rows-by-layer engine because force and Sugiyama layouts put elements
  of one layer on four different heights.
- **Overlap is a hard defect.** The layout is scored before it is written; if two leaves overlap, the whole
  layout is recomputed with wider spacing (1.5x, 2x, 2.5x). Boxes are never nudged apart afterwards,
  because that can push a child out of its container.
- **A scorecard** (`overlappingPairs`, `aspectRatio`, `gapVariance`, `linesThroughBoxes`) is computed from
  the same bounds that are written back, so "readable and uncluttered" becomes numbers that can be compared
  between runs.
- **Policy is data, protocol is code.** Spacing, sizes, z-order bands and the engine per profile live in the
  knowledge base and change without a release. How EA stores a DUID or an `EDGE=` value stays in code,
  because a wrong value there would corrupt a write.

### A methodology the agent can walk, not read

The second research question was how to make an agent model the way an organisation models. The first
attempt, a flat list of rules, failed in a predictable way: to find the three rules that govern the step it is
on, the agent had to read all of them, and usually did not. The knowledge base is therefore a **graph with one
root** in Neo4j:

- **Three branches, two of them public.** *Platform* (which element, connector and diagram types this PCS
  accepts, generated from the PCS resource shapes so it cannot drift), *layout* (how diagrams are drawn), and
  *methodology* (how your organisation models). A methodology step references types from the platform
  branch; it does not declare its own. This is what makes it possible to publish the server with full
  platform and layout knowledge and no proprietary methodology, and to drop a private methodology in
  without a code change.
- **Progressive disclosure.** `ea_rules_guidance()` returns step names and goals only. With a task phrase it
  returns exactly one step: its rules, allowed types, diagram type, layout profile and the next step. No call
  ever returns the whole graph.
- **Multilingual aliases.** Step keys are English; analysts prompt in Slovak. Both sides are normalised
  (diacritics dropped, stopwords removed), so "potrebujem datovy model" reaches `data_model`.
- **Two consumers.** The agent reads prose rules; the layout engine reads numeric rules. The layout path
  never depends on whether the agent read anything, so it stays deterministic.
- **The methodology cannot be silently skipped.** An earlier design delegated the knowledge base to another
  MCP server, and whenever that server was down the methodology simply went unconsulted. Now every
  create tool description starts with `[METHODOLOGY REQUIRED]`, the server instructions say the same, and
  the rules are also exposed as MCP resources the client can load without the model deciding to call a tool.

### One server, many users

A single process holds one PCS client. That is right for one agent in a chat, and wrong for an application
calling the server on behalf of many users at once: one caller's `ea_set_model` switched the model for every
other call in flight. Requests that carry `X-EA-Model`, `X-EA-Token` or `X-EA-Isolated` therefore run in
their own context (via `AsyncLocalStorage`), and a rejected caller token is surfaced as 401 rather than
silently replaced by the service account.

Requests that should run as a named person go one step further: the application signs the user in with
`ea_login`, receives an opaque session id and sends it back as `X-EA-Session`. PCS and SQL Server then see
that user's rights, not the service account's; with `EA_REQUIRE_SESSION=true` nothing reaches EA without
such a session ([User sessions](#user-sessions-ea_require_session)).

### In numbers

| | |
|---|---|
| MCP tools | 86 in seven toolsets (54 enabled by default; `db`, `raw` and `rules` toolsets opt-in) |
| Source | about 18,200 lines of TypeScript (13,800 without comments and blank lines), of which 3,000 in the layout engine and 2,800 in the knowledge base; the assistant about 2,000 (Python API and React UI) |
| Tests | 455 for the server and 73 for the assistant, run without a database, a PCS or an LLM |
| Verified against | Sparx Pro Cloud Server 6.1.165 and 6.1.168 |
| Live evaluation | 16 diagram types and every tool against a live PCS; 18 defects found and fixed; the assistant with and without the methodology knowledge base (P1, P2) — [docs/EVALUATION.md](docs/EVALUATION.md) |

## Related tools

As of October 2026 there are several MCP servers for Sparx Enterprise Architect. They differ
mainly in where they run and how they reach the model.

| | This server | [Sparx Systems Japan MCP](https://www.sparxsystems.jp/en/MCP/) | [AI Power Tools for EA](https://sparxservices.com/ai-power-tools/) | `.qea` / database readers ([1](https://github.com/mm6502/enterprise-architect-mcp), [2](https://github.com/knglumt/sparxea-mcp-server)) |
|---|---|---|---|---|
| Runs | as a service (Docker, Kubernetes); Streamable HTTP or stdio | inside a running EA on Windows; stdio | next to a running EA on Windows (COM); stdio | anywhere; stdio |
| Reaches the model through | Pro Cloud Server OSLC API, optionally SQL Server | EA add-in | COM | `.qea` file or ODBC |
| Needs | a licensed PCS with OSLC | EA (not 17.2) on Windows | EA on Windows | a file export or database access |
| Several users on one server | yes, model and token per request | no | no | no |
| Writes to the model | yes | yes (opt-in) | yes | no |
| Automatic layout | own engines with a quality scorecard | the agent routes connectors | EA's built-in layout | no |
| Diagram image for the agent | no | yes | yes | no |
| Methodology guidance | graph knowledge base, one step at a time | prompts for UML, SysML, BPMN, ArchiMate | skills, ArchiMate rule set | no |
| Licence | free for research, commercial by agreement | free, including commercial use | proprietary | EUPL-1.2 / MIT |

Which one fits:

- **One architect in their own EA on Windows** — a desktop add-in. The Sparx Systems Japan
  server is official and free.
- **Read-only questions over an exported model** — a `.qea` reader.
- **A team, a web agent, or an application that models on behalf of its users** against the
  shared repository — this server. It needs neither EA nor Windows next to the agent, and it is
  the only one of these that writes to the model while serving several users.

The two kinds complement each other: the desktop add-ins act on what the architect has open in
EA, this server acts on the shared repository behind it.

What was tested against a live server, and the results, are in [docs/EVALUATION.md](docs/EVALUATION.md).

---

## Architecture

```
AI Agent (Claude / GPT / ...)
        │ MCP (stdio or streamable-http)
        ▼
  EA MCP Server (this project)
        │ HTTPS OSLC REST
        ▼
  Sparx EA Pro Cloud Server
        │
        ▼
  EA Model (MS SQL Server) ◄── optionally also directly, through a pyodbc bridge
```

Components, modules, the knowledge base, the assistant and the security model in detail:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

The server talks to PCS primarily **through the OSLC REST API**. The direct SQL connection (`db` toolset) is optional and activates when `EA_DB_SERVER` and `EA_DB_DATABASE` are set.

### Verified PCS version

`6.1.165.3040` / `6.1.168.3080` (Sparx Pro Cloud Server)

Only these versions were tested. The OSLC part relies on the published OSLC interface. The `db`
toolset relies on the repository schema, which Sparx does not publish, and on direct access to SQL
Server, which a hosted repository may not offer; test it before using it with another version of
Enterprise Architect or Pro Cloud Server.

### Supported transports

| Transport | Description |
|-----------|-------------|
| `stdio` | Default — for local MCP clients (Claude Desktop, OpenCode, Cursor) |
| `streamable-http` | For K8s deployment — `POST/GET/DELETE /mcp` |

---

## Sparx Systems: trademarks and direct database access

This project is not affiliated with, endorsed, supported or certified by Sparx Systems Pty Ltd.
Sparx Systems, Enterprise Architect and Pro Cloud Server are trademarks of Sparx Systems Pty Ltd;
they are used here only to say which product the server works with.

The server works through the Pro Cloud Server OSLC API, which Sparx offers for this kind of access.
It does not run Enterprise Architect and contains no Sparx software.

The optional `db` toolset reads and writes the repository database directly (SQL Server).
**Direct database writes are not approved by Sparx Systems and may affect your Sparx support
agreement.** The repository schema is not a published interface and may change between versions.
The toolset is therefore off by default. Whoever operates the server decides whether to enable it,
and does so at their own risk: back up the repository and try it on a test repository first. When
the toolset is on, the server repeats this notice at start-up, in `ea_get_capabilities` and in the
description of `ea_db_status`.

---

## Requirements

- Node.js 20+ or Bun 1.x
- Access to a Sparx EA Pro Cloud Server with the OSLC endpoint enabled
- An OSLC account (username + password) with read/write rights on the model
- *(optional)* MS SQL Server access for the `db` toolset
- *(optional)* Neo4j 5.x for the knowledge base (`rules` toolset); `docker-compose.yml` starts one

### Pro Cloud Server edition

- With user sessions in `user` mode (`EA_OSLC_AUTH=user`) every person signs in to OSLC with
  their own account, one OSLC session each. This works with any PCS edition that offers OSLC.
- The shared service account and `EA_OSLC_AUTH=sql-gated` carry many people through one OSLC
  account. Use them with a **Team Server or Enterprise** edition of PCS, which license an unlimited
  number of users; a per-session (Token) licence would count them as one. Sparx no longer offers
  the Token edition.
- Team Server allows up to seven models with Pro features (OSLC, WebEA); Enterprise has no limit.
- Editions and their limits are Sparx's to set; check the current terms with Sparx Systems or
  your reseller.

---

## Install and build

```bash
npm install
npm run build
```

Or with Bun:

```bash
bun install
bun run build
```

---

## Configuration

Create `.env` from `.env.example`:

```bash
cp .env.example .env
```

### Required variables

| Variable | Description | Example |
|----------|-------------|---------|
| `EA_PCS_BASE_URL` | PCS base URL (no trailing slash) | `https://ea.example.com` |
| `EA_PCS_MODEL` | Model name in PCS | `DemoModel` |
| `EA_PCS_USERNAME` | OSLC user name | `your-username` |
| `EA_PCS_PASSWORD` | OSLC password | `your-password` |

> **Put passwords containing `$` in single quotes** (`EA_PCS_PASSWORD='ab$cd'`). Bun — the runtime of
> `npm start` and of the Docker image — reads `.env` itself and expands `$NAME` in unquoted and
> double-quoted values, so `ab$cd` reaches the server as `ab` and the PCS login fails (422, then 401 on
> every read). Node with `dotenv` does not do this, so the tests do not catch it. Variables injected from a
> Kubernetes secret are not affected.

### Optional variables — OSLC

| Variable | Default | Description |
|----------|---------|-------------|
| `EA_PCS_TOKEN` | — | Pre-existing OSLC token (skips login) |
| `EA_AUTO_LOGIN` | `true` | Log in automatically before the first request |
| `EA_READ_ONLY_MODE` | `false` | `true` = disables every write tool |
| `EA_WRITE_SCOPE` | — | Default write scope: `pk_{GUID},…`. A write goes through only when what it changes lies in the subtree of one of these packages. A request with `X-EA-Write-Scope` follows its header. An unreadable value stops the start. Needs the `db` toolset. See [Request isolation](#request-isolation-several-clients-on-one-server). |
| `EA_TOOLSETS` | `status,discovery,read,write` | Active toolsets. `all` also enables `raw` and `db`. |
| `EA_REQUEST_TIMEOUT_MS` | `30000` | HTTP timeout in ms |
| `EA_WEBEA_BASE_URL` | — | WebEA base URL for generating links |
| `EA_WEBEA_ITEM_URL_TEMPLATE` | — | WebEA link template; placeholders: `{guid}`, `{resourceUrl}`, `{title}` |
| `STREAMABLE_HTTP` | `false` | `true` = HTTP transport |
| `HOST` | `127.0.0.1` | Bind address for the HTTP transport |
| `PORT` | `3003` | Port for the HTTP transport |
| `EA_MCP_AUTH_TOKEN` | — | Bearer token every `POST /mcp` must carry (at least 16 characters); without it any caller is accepted. See [Deployment, hardening](docs/DEPLOYMENT.md#6-hardening-a-shared-installation). |
| `EA_MCP_CLIENTS` | — | Applications allowed to call `POST /mcp`, each with its own token: `assistant:<sha256 of its token>,chat:<sha256>`. The server keeps only the hashes. See [User sessions](#user-sessions-ea_require_session). |
| `EA_REQUIRE_SESSION` | `false` | `true`: every call into EA must carry a user session (`X-EA-Session` or `X-EA-User`/`X-EA-Password`); the service account is never used for user calls. The bundled assistant does not sign users in yet — leave `false` for it. |
| `EA_OSLC_AUTH` | `user` | How a session proves the user to PCS: `user` (the user's own EA password) or `sql-gated` (proved by a SQL Server login, OSLC through the service account within the user's SQL rights). See [User sessions](#user-sessions-ea_require_session). |
| `EA_SESSION_TTL_MS` | `1800000` | Session lifetime without activity (at most 8 h in total) |
| `EA_LOG_HTTP` | `false` | `true` = log every PCS request (method, URL with the token as `***`, status) |

### Optional variables — direct DB connection (`db` toolset)

Activates automatically when `EA_DB_SERVER` + `EA_DB_DATABASE` are set. Add `db` to `EA_TOOLSETS`.

| Variable | Default | Description |
|----------|---------|-------------|
| `EA_DB_SERVER` | — | MS SQL Server hostname or IP |
| `EA_DB_PORT` | `1433` | SQL Server port |
| `EA_DB_DATABASE` | — | EA database name |
| `EA_DB_USER` | — | SQL login (omit for Windows Integrated Auth) |
| `EA_DB_PASSWORD` | — | SQL password |
| `EA_DB_DOMAIN` | — | Windows domain for NTLM auth (e.g. `CORP`) — does not work in a Linux container |
| `EA_DB_TRUST_SERVER_CERTIFICATE` | `true` | Trust a self-signed certificate |
| `EA_DB_CONNECT_TIMEOUT_MS` | `15000` | Connection timeout |
| `EA_DB_REQUEST_TIMEOUT_MS` | `30000` | Query timeout |

### Optional variables — knowledge base (`rules` toolset)

| Variable | Default | Description |
|----------|---------|-------------|
| `EA_RULES_NEO4J_URI` | — | Bolt URI, e.g. `bolt://localhost:7687`. Preferred backend. |
| `EA_RULES_NEO4J_USER` / `EA_RULES_NEO4J_PASSWORD` | — | Neo4j credentials |
| `EA_RULES_NEO4J_DATABASE` | `neo4j` | Neo4j database name |
| `EA_RULES_MONGO_URI` | — | MongoDB fallback backend |
| `EA_RULES_PATH` | — | Directory of JSON rule files (file backend) |
| `EA_RULES_READ_ONLY` | `false` | `true` = `ea_rules_upsert` / `ea_rules_delete` refuse |
| `EA_RULES_TTL_MS` | `30000` | Rule cache TTL |

### CLI arguments

CLI arguments take precedence over `.env`:

```bash
node dist/index.js \
  --base-url=https://ea.example.com \
  --model=DemoModel \
  --username=your-username \
  --password="your-password" \
  --toolsets=status,discovery,read,write,db
```

All CLI arguments: `--base-url`, `--model`, `--token`, `--username`, `--password`, `--auto-login`, `--read-only`, `--toolsets`, `--host`, `--port`, `--streamable-http`, `--webea-base-url`, `--webea-item-url-template`, `--request-timeout-ms`, `--db-server`, `--db-port`, `--db-database`, `--db-user`, `--db-password`, `--db-domain`, `--db-trust-cert`, `--db-connect-timeout-ms`, `--db-request-timeout-ms`

---

## Running

```bash
# stdio (default)
node dist/index.js

# Streamable HTTP
STREAMABLE_HTTP=true node dist/index.js

# Development with live reload (Bun)
bun run dev
```

---

## Docker

```bash
# Build
docker build -t ea-mcp:latest .

# Run
docker run --rm -it --env-file .env -p 3003:3003 ea-mcp:latest

# Docker Compose
docker compose up -d --build
docker compose logs -f ea-mcp
```

`docker-compose.yml` also starts a local Neo4j for the knowledge base with a default password
(`NEO4J_AUTH`). Change it for anything beyond local development.

---

## Kubernetes

Manifests live in `k8s/`, default namespace `ea-mcp`. Replace the image reference
(`registry.example.com/ea-mcp:0.5.0`) and the Neo4j URI in `configmap.yaml` with your own.

| File | Description |
|------|-------------|
| `namespace.yaml` | Namespace definition |
| `configmap.yaml` | Non-sensitive configuration (model, toolsets, transport, Neo4j URI) |
| `secret.example.yaml` | Secret template (credentials) — **must not be committed** |
| `deployment.yaml` | Deployment definition |
| `service.yaml` | ClusterIP service |
| `ingress.yaml` | Ingress rules |
| `hpa.yaml` | Horizontal Pod Autoscaler |
| `kustomization.yaml` | Kustomize overlay |
| `seed-job.yaml` | One-off Job that seeds the knowledge base from inside the cluster (not part of the kustomization) |

### Deploying

```bash
# 1. Prepare the secret (copy and fill in credentials)
cp k8s/secret.example.yaml k8s/secret.yaml
# Set EA_PCS_USERNAME, EA_PCS_PASSWORD (and EA_RULES_NEO4J_PASSWORD) in secret.yaml

# 2. Deploy via PowerShell
./k8s/deploy.ps1 -Image "ea-mcp:latest" -SecretFile "k8s/secret.yaml"

# Or via kubectl + kustomize
kubectl apply -f k8s/secret.yaml
kubectl apply -k k8s

# Seed the knowledge base (on purpose, not on every deploy)
kubectl apply -f k8s/seed-job.yaml

# Tear down
./k8s/undeploy.ps1
```

---

## MCP client configuration

### Stdio (local)

For Claude Desktop, OpenCode, Cursor — add to the MCP client configuration:

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "command": "node",
      "args": ["/path/to/ea-mcp/dist/index.js"],
      "env": {
        "EA_PCS_BASE_URL": "https://ea.example.com",
        "EA_PCS_MODEL": "DemoModel",
        "EA_PCS_USERNAME": "your-username",
        "EA_PCS_PASSWORD": "your-password",
        "EA_AUTO_LOGIN": "true",
        "EA_TOOLSETS": "status,discovery,read,write"
      }
    }
  }
}
```

### Streamable HTTP (K8s / remote)

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "type": "streamable-http",
      "url": "http://ea-mcp.ea-mcp.svc.cluster.local:3003/mcp"
    }
  }
}
```

### Request isolation (several clients on one server)

The server holds one EA client for the whole process. Without extra headers the active model and the OSLC token
are **shared** by every caller — one client's `ea_set_model` switches the model for everyone (and the DB tools,
whose database follows the model, with it). For a single agent (stdio, chat) that is fine; for an application
that calls the server concurrently on behalf of several users it is not.

A request becomes **isolated** when it carries any of these headers:

| Header | Meaning |
|---|---|
| `X-EA-Model: DemoModel` | model for this request only |
| `X-EA-Token: <oslc token>` | the caller's own OSLC token for this request only |
| `X-EA-Isolated: true` | isolate without overriding anything |
| `X-EA-Write-Scope: pk_{GUID},pk_{GUID}` | write only into the subtrees of these packages (e.g. a TO-BE model next to the customer's AS-IS) |
| `X-EA-Session: <id>` | the user session returned by `ea_login` (see below) |
| `X-EA-User` / `X-EA-Password` | sign in as this user (for a client that does not keep a session, e.g. a chat front end) |

**Write scope.** With `X-EA-Write-Scope` (or `EA_WRITE_SCOPE`) the server checks every write first: it works
out which package the tool writes into (element and attribute → the element's package, diagram → its
package, connector → the source element's package, creation → the parent) and refuses the write when that
package is not in the subtree of an allowed root. Placing an AS-IS element on a TO-BE diagram goes through,
because only the diagram is written. When the target cannot be determined (unknown identifier, raw RDF in
`ea_create_resource`, `ea_raw_request` with a method other than GET, no `db` toolset) the write is refused.
An unreadable header refuses every write.

In an isolated request `ea_set_model` and `ea_login` with explicit credentials change **only that request**,
never the shared state. An isolated request without its own token uses the shared service-account token.
When PCS rejects the caller's token (401), the server does **not** log in with the service account instead —
it returns 401 so the caller logs in again (otherwise the identity would silently change).

`X-EA-*` headers are not authentication — the server works with whoever sends them. Only a trusted client
that proves itself with a bearer token (`EA_MCP_AUTH_TOKEN` or `EA_MCP_CLIENTS`) should send them.

### User sessions (`EA_REQUIRE_SESSION`)

The user signs in to EA themselves, in whichever application, and the server then works in PCS and SQL
Server **with that user's rights**, not with a technical account. The flow is the same for every client:

1. The application proves itself with its own bearer token (`EA_MCP_CLIENTS`).
2. It calls `ea_login(username, password)` with what the user entered. The server signs in to PCS, also tries
   a SQL login `DOMAIN\name` (`EA_DB_DOMAIN`) and returns **only** a `sessionId`. Neither the PCS token nor
   the password leaves the server.
3. Every later call sends `X-EA-Session: <sessionId>`. A session belongs to the application that created it,
   lasts 30 minutes from the last activity (at most 8 h) and ends with `ea_logout`.
4. A client that keeps no state (a chat front end with per-user variables) sends `X-EA-User`/`X-EA-Password`
   instead; the server turns them into the same session and signs in only once.

With `EA_REQUIRE_SESSION=true` a call without a session is refused by every tool except `ea_login`,
`ea_logout`, `ea_status`, `ea_get_capabilities` and the methodology reads — no fallback to the service
account, auto-login or `Trusted_Connection`. When the user lacks a right, the tool says so ("Your EA account
has no permission for this. Ask EA support"); rights are granted by whoever administers EA. Repeated wrong
passwords are slowed down so that a domain account is not locked out. Passwords and tokens appear neither in
results nor in the log; an audit log records the application, the user, the tool and the outcome. Sessions
live in process memory (a restart signs everyone out); several replicas would need a shared store.

Migration: with `EA_REQUIRE_SESSION=false` sessions work alongside the earlier way (`X-EA-Token`, service
account) — switch the clients over first, then turn the option on.

**How the user proves themselves to PCS (`EA_OSLC_AUTH`).** Over OSLC, PCS accepts only a name and an EA
password (no Windows SSO or OpenID), and most people do not know theirs because they sign in to the desktop
client through Windows. Hence two modes:
- `user` — the user sends their EA password and OSLC runs as them. Clean, but needs EA passwords.
- `sql-gated` — **SQL Server proves** the identity (the domain password people do have). `ea_login` signs the
  user in to SQL, derives the scope from their role on that model (read or write) and runs OSLC through the
  service account **only within that scope and model** — never more than their own SQL login already allows.
  No EA password. A stop-gap until PCS offers Windows or OpenID sign-in for OSLC; needs the `db` toolset.

In `sql-gated` the DB tools run as the user (SQL enforces the rights), and an OSLC write through the service
account is refused when the user has no SQL write access to the model. PCS records such writes under the
service account; the real user is carried by the author field and the audit log. A session is bound to one
model.

---

## Tools — overview

Tools are grouped into toolsets, selected through `EA_TOOLSETS`. The `raw` and `db` toolsets are off by default.

### Status toolset

| Tool | Description |
|------|-------------|
| `ea_status` | Connection state, active model, token, enabled toolsets. Call first to verify the configuration. |
| `ea_get_capabilities` | What the server can and cannot do — OSLC natively + DB toolset state. Check before diagram operations. |
| `ea_set_model` | Switches the active model. Use when `EA_PCS_MODEL` is not set. In an isolated request (`X-EA-*`, see [Request isolation](#request-isolation-several-clients-on-one-server)) it applies to that request only. |
| `ea_build_webea_link` | Builds a clickable WebEA link for a package/element/diagram. |
| `ea_login` | Logs in and obtains an OSLC token. Call when `EA_AUTO_LOGIN=false` or after the token expires (HTTP 401). From an application with its own client token it signs the user in and returns a session id instead (see [User sessions](#user-sessions-ea_require_session)). |
| `ea_logout` | Ends the user session the request carries (`X-EA-Session`). |

### Discovery toolset

| Tool | Description |
|------|-------------|
| `ea_get_service_provider` | Raw OSLC Service Provider XML — for debugging. |
| `ea_get_service_provider_summary` | Overview of available OSLC endpoints and creation factory paths. |
| `ea_get_resource_shape` | The OSLC Resource Shape PCS publishes, as JSON: every property it accepts, whether it is required or read-only, its allowed values. Check it before writing a value you are unsure of. |

### Read toolset

#### Search and lists

| Tool | Description |
|------|-------------|
| `ea_find_model_roots` | Finds model root packages (`mr_{GUID}`). **Required before creating root packages.** |
| `ea_list_packages` | Lists packages. Filter: `dcterms:title="My Package"` or `ss:parentresourceidentifier="mr_..."` |
| `ea_list_elements` | Lists elements. Filter: `dcterms:type="Class"`, `ss:parentresourceidentifier="pk_..."` |
| `ea_list_diagrams` | Lists diagrams. Returns `dg_{GUID}` needed for adding elements. |
| `ea_search_items` | Generic OSLC search across all resource types. |

#### Single record

| Tool | Description |
|------|-------------|
| `ea_get_package_details` | Details of one package by resource path. |
| `ea_get_element_details` | Details of one element — type, stereotype, description, parent. |
| `ea_get_diagram_details` | Details of one diagram. |
| `ea_get_item_details` | Universal get for any resource type. |
| `ea_get_diagram_objects` | Elements placed on a diagram (`el_{GUID}` and title), read before adding more to avoid a 409. |

#### Sub-resource read

| Tool | Endpoint | Description |
|------|----------|-------------|
| `ea_get_linked_resources` | `linkedresources/{el}/` | All connectors of an element (incoming and outgoing). |
| `ea_get_nested_resources` | `nestedresources/{id}/` | Direct children of a package/element (hierarchy). |
| `ea_get_element_attributes` | `attributes/{el}/` | Element attributes (`at_{GUID}`). |
| `ea_get_element_operations` | `operations/{el}/` | Element operations (`op_{GUID}`). |
| `ea_get_tagged_values` | `taggedvalues/{id}/` | Tagged values on a package/element/attribute/operation. |
| `ea_get_tests` | `tests/{id}/` | Test records. |
| `ea_get_discussions` | `discussions/{id}/` | Review comments and discussions. |
| `ea_get_resource_allocations` | `resourceallocations/{id}/` | Resource allocations (who/time/percent). |
| `ea_get_maintenance_items` | `changes/`, `defects/`, `issues/`, `tasks/`, ... | Maintenance items by type. |
| `ea_get_project_management_items` | `efforts/`, `risks/`, `metrics/` | PM items — efforts, risks, metrics. |
| `ea_list_link_types` | `lt/` | All connector types available on this PCS. |
| `ea_get_element_features` | `features/{el}/` | Attributes and operations of an element in one call. |

### Write toolset

#### Model structure

| Tool | Description | Returns |
|------|-------------|---------|
| `ea_create_package` | Creates a package (layer/module). Parent: `mr_...` or `pk_...` | `pk_{GUID}` |
| `ea_create_element` | Creates an element (Class, Component, Actor, UseCase, Interface, ...). Parent: `pk_...` | `el_{GUID}` |
| `ea_create_diagram` | Creates a diagram (Class, Use Case, Sequence, Component, ...). Parent: `pk_...` | `dg_{GUID}` |
| `ea_create_basic_resource` | Low-level create with explicit `dctermsType` and `resourceTypeUri`. | — |
| `ea_check_write` | Runs a write tool's own checks on its arguments without writing: the profile type exists, the name is not taken under the parent. | — |

#### Connectors

| Tool | Endpoint | Description |
|------|----------|-------------|
| `ea_create_connector` | `cf/resourcelink/` | Creates a connector between two elements. **Verified on PCS 6.1.** PCS does not return the new connector's identity; with the `db` toolset the server reads it back (highest `Connector_ID` between the two ends of that type) and returns `connector.connectorGuid` = `con_{GUID}`. |

**Supported connector types (HTTP 201):**
`Aggregation`, `Assembly`, `Association`, `Collaboration`, `CommunicationPath`, `Connector`, `ControlFlow`, `Delegate`, `Dependency`, `Deployment`, `ERLink`, `Extension`, `Generalization`, `InformationFlow`, `Instantiation`, `InterruptFlow`, `Manifest`, `Nesting`, `NoteLink`, `ObjectFlow`, `Package`, `ProtocolConformance`, `ProtocolTransition`, `Realisation` (**not** Realization!), `Sequence`, `StateFlow`, `Substitution`, `Usage`, `UseCase`

**Unsupported (HTTP 400):** `Abstraction`, `Composition`, `Include`, `Extend`, `Realization`, `Trace` — create the
closest supported type and retype it with `ea_db_set_connector_properties`: `Dependency` → `Abstraction` + «trace»,
`UseCase` + SubType `Includes`/`Extends` → «include»/«extend», `Aggregation` + SubType `Strong` → composition.

#### Element detail

| Tool | Endpoint | Returns | Description |
|------|----------|---------|-------------|
| `ea_create_attribute` | `cf/attribute/` | `at_{GUID}` | Attribute on an element (name: String). |
| `ea_create_operation` | `cf/operation/` | `op_{GUID}` | Operation/method on an element. |
| `ea_create_operation_parameter` | `cf/operationparameter/` | `pr_{GUID}` | Operation parameter. Requires `op_{GUID}`. |
| `ea_create_tagged_value` | `cf/taggedvalue/` | `tv_{GUID}` | Tagged value on a package/element/`at_`/`op_`. |

#### Diagrams — placing elements

| Tool | Description |
|------|-------------|
| `ea_place_on_diagram_raw` | OSLC-only placement through `pu/resource/`. **Not functional on PCS 6.1** (the endpoint rejects `ss:linkedresources`); kept for other PCS versions. |
| `ea_add_element_to_diagram` | Adds one element to a diagram through `cf/diagramobject/`. Verified on PCS 6.1. |
| `ea_add_elements_to_diagram` | Bulk add — more efficient than calling in a loop. An element OSLC refuses (409 — already on another diagram; 400/422 — e.g. from another package) is placed through the `db` toolset. `forceDb=true` places everything through the DB and keeps coordinates (OSLC discards them). On 401/403 the DB is not used — a write must never bypass permissions. |

#### Project content

| Tool | Endpoint | Description |
|------|----------|-------------|
| `ea_create_discussion` | `cf/discussion/` | Review comment. Requires: creator, status, priority. |
| `ea_create_discussion_reply` | `cf/reply/` | Reply to an existing discussion. |
| `ea_create_test` | `cf/test/` | Test record. Requires: testType, classType, status, runBy. |
| `ea_create_resource_allocation` | `cf/resourceallocation/` | Allocation of a person/role to an element. Role, start and end are required; PCS refuses the allocation without them. |
| `ea_create_maintenance_item` | `cf/maintenanceitem/` | Change/Defect/Issue/Task/Event/Decision/Document/Feature. |
| `ea_create_project_management_item` | `cf/projectmanagementitem/` | Effort/Risk/Metric. |

### DB toolset (requires `EA_DB_SERVER`; database = `EA_DB_DATABASE`, otherwise the active model)

Direct SQL operations — for things the OSLC API does not support. Every tool addresses items by
`el_`/`dg_`/`con_`/`pk_{GUID}`; the older `do_{Diagram_ID}_{Object_ID}` form is still accepted.

#### Reading

| Tool | Description |
|------|-------------|
| `ea_db_status` | Verifies the SQL connection and returns the server version. |
| `ea_db_get_diagram_stats` | Object and link counts on a diagram by `dg_{GUID}`. |
| `ea_db_get_diagram_objects` | Positions of all elements on a diagram (`t_diagramobjects`) + owner (`parentGuid`, `parentType` — e.g. the lane owning a step) and classifier (`classifierGuid`, `classifierName` — e.g. the role a lane represents). |
| `ea_db_get_diagram_links` | Links drawn on a diagram (`t_diagramlinks`) with Geometry/Style/Path/SeqNo. |
| `ea_db_get_element_connectors` | All connectors of elements with real direction, type, stereotype and SeqNo, with both ends (multiplicity, role, aggregation, navigability) and the direction EA records. Any number of elements (read in batches). |
| `ea_db_get_element_features` | Attributes, operations and enumeration values of many elements at once: type, classifier, multiplicity, length, default value, `AllowDuplicates`, tags; operations with their stereotype (e.g. «PK»/«FK») and parameters. Values are raw; interpreting the data model is up to the caller. |
| `ea_db_get_elements` | Element facts by GUID: type, stereotype, alias, package, owner (`ParentID`), classifier, whether it owns a diagram, created and modified dates, version, status. OSLC exposes none of the ownership. With `includePackagePath` also `packagePath`: the package path from the model root (`mr_`) to the element's package. |
| `ea_db_get_package_changes` | Change probe for a package subtree: counts of elements, packages, diagrams, connectors and attributes, `lastModified` and a checksum that also catches deletions and connector changes. With `since` also the elements changed after that time. |
| `ea_db_find_elements` | Search by packages / sibling packages (`siblingsOfPackage`) / package subtree (`packageSubtree`) / type / stereotype / `nameLike`. A subtree is read in pages: `after` = the previous page's `nextCursor`, ordered by `Object_ID`. `includePackagePath` as in `ea_db_get_elements`. |
| `ea_db_get_use_case_scenarios` | Reads use case scenarios (`t_objectscenarios`) in EA's order: type, notes and steps in order (text, actor or system step, alternative branches `extensions`, other attributes raw). Reads exactly what `ea_db_set_use_case_scenarios` writes. |
| `ea_db_render_diagram` | A schematic picture (PNG or SVG) of a diagram from the repository's geometry: frames, lanes, connector routes and labels as EA reads them. Read-only. |

#### Writing

| Tool | Description |
|------|-------------|
| `ea_db_create_model_root` | Creates a model root package directly in the DB (`t_package`, `Parent_ID=0`). The OSLC API cannot. |
| `ea_db_set_diagram_geometry` | Places / moves / orders (z-order) / colours elements on a diagram **in one transaction**. Missing elements are inserted with a new DUID (`placeMissing`). For a layout the caller computed itself. |
| `ea_db_move_diagram_objects` / `ea_db_move_diagram_object` | Move (bulk in one transaction) — by `elementGuid` + `diagramGuid` or `do_…`. |
| `ea_db_style_diagram_objects` | Fill/border/font colour (`#RRGGBB` → EA COLORREF). `ObjectStyle` is merged, the DUID survives. One read + one write per call. |
| `ea_db_draw_diagram_links` | Draws model connectors between elements on a diagram (no moves); elements without a DUID get one. Already drawn links are left alone (manual routing), `redraw=true` recomputes them. |
| `ea_db_set_element_properties` | **Profile** stereotype that EA actually binds (`t_object.Stereotype` + `t_xref` FQName — OSLC stores it as plain text, so BPMN2.0/ArchiMate/EAREQ shapes would not render), owner (`ParentID`) and classifier. |
| `ea_db_set_connector_properties` | Type (e.g. `Abstraction`), SubType (`Includes`/`Extends`/`Strong`), Name, profile stereotype (`BPMN2.0::SequenceFlow`) and end multiplicity, role and aggregation of connectors. Selection: `connectorGuids`, `between` (end pairs) or `amongElements` (+ `matchType`/`matchName`). |
| `ea_db_set_diagram_properties` | Diagram type and nesting under an element (composite child diagram — e.g. a BPMN diagram under a «BusinessProcess»); the diagram moves into the element's package. |
| `ea_db_set_use_case_scenarios` | Use case scenarios into the Scenarios tab (`t_objectscenarios`): Basic Path / Alternate / Exception with actor and system steps. Replaces existing ones. |

#### Rules for DB writes

Direct SQL is the most sensitive part of the server, so the write tools (`ea_db_set_*`, `ea_db_draw_diagram_links`,
move/style by GUID) go through one layer (`src/db-writes.ts`) that enforces the rules — not each tool on its own:

- **Table whitelist:** `t_object`, `t_xref`, `t_connector`, `t_diagram`, `t_diagramobjects`, `t_diagramlinks`,
  `t_objectscenarios`. A statement against any other table is refused before it reaches the database.
- **Parameterised statements only**, from fixed templates — a value is never interpolated into SQL text. No free-form SQL.
- **One call = one transaction** (`SET XACT_ABORT ON`, `BEGIN`/`COMMIT`). Exception: input above the SQL Server limit
  (2100 parameters) is split into batches at item boundaries, each batch its own transaction — the result reports it (`transactions`).
- The result reports per item what was written and what was not (a non-existent element changes 0 rows, it does not abort the transaction).
- Older tools (`ea_db_create_model_root` → `t_package`, `auto_layout_diagram` write-back) use their own statements.

### Rules toolset — knowledge base

The knowledge base is **not baked into the image** — it lives in Neo4j as a navigable graph. The reason is
concrete: a flat array of rules means the agent must read all of them to find the three that apply to the
step it is on. The graph hands it exactly that step.

#### Three branches — and why

```
(:EaMcpRoot {key:"ea_mcp"})                     ← ONE root node
   ├─[:HAS_PLATFORM]→    (:EaMcpPlatform)       what this PCS accepts
   │     ├─HAS_ELEMENT_TYPE→   (:EaMcpElementType)     81
   │     ├─HAS_CONNECTOR_TYPE→ (:EaMcpConnectorType)   23
   │     ├─HAS_DIAGRAM_TYPE→   (:EaMcpDiagramType)     15
   │     └─DEFINES→            (:EaMcpRule)     PCS-CONN-001, PCS-DIAG-001
   │
   ├─[:HAS_LAYOUT]→      (:EaMcpLayoutPack)     how diagrams are drawn
   │     ├─HAS_LAYOUT_PROFILE→ (:EaMcpLayoutProfile)   6
   │     └─DEFINES→            (:EaMcpRule)     LAYOUT_*, LAYOUT_ENGINE_POLICY
   │
   └─[:HAS_METHODOLOGY]→ (:EaMcpMethodology)    0..N, removable
         ├─HAS_WORKFLOW→ (:EaMcpWorkflow)─HAS_STEP→(:EaMcpStep)─NEXT→(:EaMcpStep)
         │                                         ├─GOVERNED_BY→   (:EaMcpRule)
         │                                         ├─USES_ELEMENT→  (:EaMcpElementType)
         │                                         ├─USES_CONNECTOR→(:EaMcpConnectorType)
         │                                         ├─PRODUCES→      (:EaMcpDiagramType)
         │                                         └─LAYOUT_PROFILE→(:EaMcpLayoutProfile)
         ├─HAS_LAYER→    (:EaMcpLayer)
         └─DEFINES→      (:EaMcpRule)
```

The split is not cosmetic. **Platform and layout are product knowledge** — they hold no matter who models
on that server, and they are published. **A methodology is intellectual property** and is often classified.
While everything hung off one methodology node, removing the methodology also removed the type catalogue
and the whole layout — the server would have been published with no knowledge at all.

A methodology step **references** types from the platform and a profile from the layout; it does not
declare its own. A second methodology therefore shares the same catalogue instead of repeating it.

#### Source data

```
rules-seed/
  platform/      platform.json + rules.json      generated from PCS shapes — PUBLISHED
  layout/        layout.json   + rules.json      layout policy — PUBLISHED
  assistant/     assistant.json + rules.json     assistant prompts, server texts — PUBLISHED
  methodology/
    example/     methodology.json + rules.json   minimal worked example — PUBLISHED
    archimate/   methodology.json + rules.json   ArchiMate 3.1 (open standard) — PUBLISHED
    togaf/       methodology.json + rules.json   TOGAF 10 ADM, applied with ArchiMate — PUBLISHED
    c4/          methodology.json + rules.json   the C4 model — PUBLISHED
    <yours>/     …                               gitignored
```

Methodologies are **discovered**, not listed — every subdirectory is loaded. Your own methodology needs no
code change: copy `example/`, rename it, write your steps and rules. `.gitignore` keeps it out of the
repository and `.dockerignore` keeps it out of the image.

```bash
docker compose up -d neo4j          # Neo4j browser: http://localhost:7474
npm run build

node scripts/sync-catalog.mjs       # type catalogue from the shapes the PCS publishes
node scripts/seed-kb.mjs            # everything present
node scripts/seed-kb.mjs --no-methodology   # platform + layout only
node scripts/seed-kb.mjs --only archimate --verify
```

`sync-catalog.mjs` reads the allowed values straight from `rs/cfresource/`. It is deliberately conservative:
**it adds and corrects, never deletes** — curated notes are written by people. And it refuses to overwrite
the catalogue when a shape comes back empty, so a network outage cannot wipe the content.

#### Tools

| Tool | Description |
|------|-------------|
| `ea_rules_guidance` | **Call BEFORE creating anything.** Without an argument it returns the map — methodologies, workflows, step names. With a phrase it returns *one step*: its goal, rules, allowed element and connector types, diagram type, layout profile and the key of the next step. |
| `ea_rules_list` | Lists rules, optionally by category. |
| `ea_rules_get` | Returns one rule including the whole `rule_data`. |
| `ea_rules_upsert` | Creates or overwrites a rule. Takes effect without a restart. |
| `ea_rules_delete` | Removes a rule. |

**Progressive disclosure is the whole point.** No single call returns the entire graph:

```
ea_rules_guidance()                          → step names + principles, no bodies
ea_rules_guidance("application architecture") → one step: rules, types, diagram,
                                               layout profile, nextStep
```

Phrases are matched after normalisation and through `aliases`, so a request in another language hits the
English step key (`"potrebujem datovy model"` → `data_model`). When nothing matches, it returns `didYouMean`.

Without a methodology the server **keeps running**: platform and layout apply, and `ea_rules_guidance`
says so instead of failing.

#### Invariants worth checking

```cypher
MATCH (n) WHERE NOT (n)--() RETURN n          // must return 0 rows
MATCH (root:EaMcpRoot {key:'ea_mcp'}) MATCH (n) WHERE n <> root
WITH root, n, EXISTS { MATCH (root)-[*1..4]-(n) } AS ok
RETURN ok, count(*)                            // must be TRUE only
```

The `EaMcp*` namespace on every node is a production necessity: the graph may share a database with other
knowledge bases, and without the prefix `MATCH (r:Rule)` would pull foreign rules into the layout engine and
the unique constraint on `rule_code` would collide with their data.

The backend is chosen by configuration: `EA_RULES_NEO4J_URI` (preferred) → `EA_RULES_MONGO_URI`
→ `EA_RULES_PATH` (directory of JSON files) → built-in defaults.

### Layout toolset

| Tool | Description |
|------|-------------|
| `auto_layout_diagram` | Lays out a diagram — recognises the artifact type, nests elements into the frames that contain them, draws missing links and returns a readability scorecard. `membership` (`{container: [elements]}`) says what belongs to which frame/lane when the model does not know (BPMN step ↔ lane); `containerOrder` sets lane order left to right. See [Auto Layout](#auto-layout). |
| `analyze_diagram` | Recognises the artifact type and algorithm without writing — to verify the guess beforehand. |
| `cache_stats` | Layout cache statistics. |
| `invalidate_cache` | Invalidates the cached layout for one diagram. |

### Raw toolset (off by default)

| Tool | Description |
|------|-------------|
| `ea_query_resources` | OSLC query with full control over where/select/prefix. |
| `ea_get_resource` | Raw GET on any OSLC resource path. |
| `ea_create_resource` | Raw POST to a creation factory with a custom RDF body. |
| `ea_update_resource` | Raw POST to the `pu/resource/` update endpoint. |
| `ea_delete_resource` | DELETE on any resource. Irreversible. PCS cannot delete a connector over OSLC (HTTP 400); the tool then returns an error. |
| `ea_raw_request` | Fully custom HTTP request. Last resort. |

---

## Auto Layout

`auto_layout_diagram` treats two different classes of diagrams differently — it is not one universal algorithm.

### Why not EA's native layout

EA has its own layout algorithm (`Project.LayoutDiagramEx`), but it is available **only** through the COM
Automation Interface — it needs a running, licensed EA on Windows with an interactive desktop session. OSLC
(the PCS REST API) exposes no layout endpoint (verified: `/oslc/am/ext/layout/` returns the same 405 as a
completely made-up path — a generic router response, not evidence of an endpoint) and `t_diagramobjects` /
`t_diagramlinks` are pure coordinate storage; nothing in the schema computes a layout. The server is deployed
on Linux/Docker, where COM automation does not exist — computing the layout ourselves is the only portable way.

### Artifact type detection

The EA diagram type (`t_diagram.Diagram_Type`) alone is not enough — in the reference model **not one**
diagram had `Stereotype` filled in, and requirement diagrams, for instance, were typed `Custom`. Detection
therefore reads the **element composition**:

| Profile | Signal | Layout |
|---|---|---|
| `business_process` | `ActivityPartition` (lane) or BPMN stereotypes | Pool → lane → nodes, lanes side by side at equal height |
| `use_case` | `Actor` + `UseCase` | System frame with nested use cases |
| `requirement` | mostly `Requirement` elements | Thematic groups (Boundary) |
| `archimate` | ArchiMate stereotype/type | Rows by layer according to the methodology (200×70, gap 15) — **not** the container engine |
| `generic` | none of the above | Flat engines (`dagre`/`d3-force`/`planar`/`sequence`) — original behaviour, zero regression risk |

The container engine (below) runs for **any** diagram with container elements (`Boundary`, `Package`,
`ActivityPartition`, `Component`, `Node`, `ExecutionEnvironment`, `Device`) and a signal of what belongs
in them — not only for recognised profiles. The `diagramType` argument or `artifactProfile` override detection.

### Container engine (ELK)

For profiles with nesting, [elkjs](https://github.com/kieler/elkjs) runs — the only library that natively
handles compound (nested) graphs and swimlanes with one mechanism. Nesting is derived two ways, in this order:

1. **From geometry** — if `Boundary`/`Package`/`ActivityPartition` with existing dimensions are on the diagram,
   an element inside its rectangle is its child (the author's intent, respected). For `Component`/`Node`
   geometry is **not** read — a large component overlapping a small one means nothing (the difference between
   a frame *containing* something and a component *calling* something).
2. **From a model relationship** — `Aggregation`/`Composition` from the container to the element means
   membership. `Dependency`/`Association`/`ControlFlow` never — a call is not ownership.

Write: the container's `Sequence` (z-order) is higher than its children's (EA draws the higher value behind),
transactionally through `ea_db_move_diagram_objects`.

### Text sizing

Box size is computed from the label length (not a constant), with a landscape target aspect ratio — except
for shapes EA draws as glyphs with the label outside the shape (`Event`, `Decision`, `Actor`), which stay
fixed. `preserveElementSizes: false` forces recomputation even for elements that already have a size.

### Links

A diagram built through OSLC has no drawn links — EA creates them only when a person drags connected
elements onto the canvas by hand. `auto_layout_diagram` draws them into `t_diagramlinks`: it picks the side
of the box the line leaves from (`EDGE=`, by direction to the target) and, when ELK computed it, the bend
points (`Path`) around obstacles. Existing, hand-routed links are never overwritten.

### Overlap guard

`overlappingPairs` is a **hard invariant**, not a preference — two overlapping elements make a diagram wrong,
not merely untidy. So it is checked **before writing**:

```
compute layout (ELK, spacing = gap from the rule)
  └─ score leaf overlap (containers excluded — a frame around its members is correct nesting)
       └─ overlap > 0 ?  → recompute with spacing ×1.5, ×2, ×2.5
            └─ only then write to EA
```

The **whole layout** is recomputed; boxes are not nudged apart — nudging a child aside can push it out of its
container, a worse error than the original. The ladder stops at 2.5×: if the overlap did not disappear by
then, spacing was not the cause and a larger number will not find it.

The result is in the response as `overlapGuard` and **shows in `status`**:

| Situation | `status` |
|---|---|
| clean on the first attempt | `Layout applied via DB` |
| resolved by widening | `… (overlap cleared by widening spacing to 68 on attempt 2)` |
| overlap remains | `… — WARNING: 3 overlapping element pair(s) remain after 4 spacing attempt(s).` |

Previously `overlappingPairs` was only counted *after* the write and returned in the scorecard — a bad
diagram was written to EA and nobody had to notice.

### Layout rules in the knowledge base

Layout numbers (`rule_category: "layout"`, one document per profile) live in Neo4j next to the
methodology — `rules-seed/layout/`. Edits apply from the next run, without a redeploy.

Mind the difference between the two consumers:

| | Numeric layout rules | Prose rules |
|---|---|---|
| Read by | **code** through `getLayoutRules()` | **the agent** through `ea_rules_guidance` |
| Category | `layout` | `architecture`, `principles`, `connectors`, … |
| Why | layout must be deterministic — it must not depend on whether the agent read something | the agent should model by the methodology |

Tuning fields: `sizes` (per EA type), `padding`, `gap`, `margin`, `zOrder`, `textSizing` (how box size is
derived from label length) and `blockAspectRatio` (target aspect ratio of a sibling block). Without a rule
the built-in defaults from `src/rules/layout-defaults.ts` apply, measured on a reference model.

### Scorecard

The output includes a `scorecard` — it measures what was actually written, not an ideal picture:

| Field | Kind | Meaning |
|---|---|---|
| `overlappingPairs` | hard | Must be 0. Leaves overlapping without a parent/child relationship. |
| `aspectRatio` | soft | Aspect ratio of the whole drawing. Near 1–2 = a page, not a strip. |
| `gapVariance` | soft | Evenness of gaps between siblings. 0 = ideal. |
| `linesThroughBoxes` | soft | Straight links crossing a box they do not belong to. |

### `auto_layout_diagram` parameters

| Parameter | Description |
|-----------|-------------|
| `diagramIdentifier` | `dg_{GUID}` of the diagram |
| `algorithm` | `auto` (default) or explicit: `dagre`, `d3-force`, `planar`, `sequence` |
| `diagramType` | Hint for profile detection — e.g. `sequence`, `class`, `archimate`, `erd`, `bpmn` |
| `artifactProfile` | `auto` (default) or a forced profile: `requirement`, `use_case`, `actor_catalog`, `business_process`, `archimate`, `generic` |
| `direction` | Direction override: `TB`, `LR`, `BT`, `RL` |
| `nodeSpacing` | Gap between nodes in pixels |
| `preserveElementSizes` | Keep existing sizes (default `true`) |
| `respectExistingContainers` | Nest elements into the containers that hold them (default `true`) |
| `routeConnectors` | Draw missing links (default `true`, requires the `db` toolset) |
| `forceRecompute` | Ignore the cache and recompute |

### Layout tests

```bash
npm test
```

189 tests. They cover the algorithm selector, the individual engines, nesting derivation, ELK container layout, text
sizing and the scorecard.

---

## Agent workflow

### Typical order when building a model

```
1. ea_rules_guidance             → which step am I on, which types and rules apply
2. ea_status                     → verify the configuration
3. ea_find_model_roots           → get the mr_{GUID} of the target model
4. ea_create_package             → create the root package (parent: mr_...)
5. ea_create_package             → create sub-packages (parent: pk_...)
6. ea_create_element             → create elements in packages (parent: pk_...)
7. ea_create_connector           → connect elements
8. ea_create_attribute           → add attributes to Class elements
9. ea_create_operation           → add operations/methods
10. ea_get_element_operations    → get op_{GUID}
11. ea_create_operation_parameter → add parameters to operations
12. ea_create_tagged_value       → add custom metadata
13. ea_create_diagram            → create a diagram (parent: pk_...)
14. ea_add_elements_to_diagram   → place elements on the diagram
15. auto_layout_diagram          → lay out the elements (a diagramType hint is recommended)
```

A worked, fictional specification to try this on — a meeting-room booking system — is in
[docs/zadanie-rezervacie.md](docs/zadanie-rezervacie.md) (Slovak).

### Reading an existing model

```
ea_find_model_roots         → mr_{GUID} of the model
ea_list_packages            → packages in the model
ea_list_elements            → elements in a package
ea_get_linked_resources     → connectors of an element
ea_get_element_attributes   → attributes of an element
ea_get_element_operations   → operations of an element
ea_get_tagged_values        → custom metadata
```

### Resource identifiers

| Prefix | Type |
|--------|------|
| `mr_{GUID}` | Model root |
| `pk_{GUID}` | Package |
| `el_{GUID}` | Element |
| `dg_{GUID}` | Diagram |
| `do_{GUID}` | Diagram object (position of an element on a diagram) |
| `at_{GUID}` | Attribute |
| `op_{GUID}` | Operation |
| `pr_{GUID}` | Operation parameter |
| `tv_{GUID}` | Tagged value |
| `ra_{GUID}` | Resource allocation |
| `ef_{GUID}` | Effort (PM item) |

---

## OSLC API notes

### Token placement — critical

| HTTP method | Token placement |
|-------------|-----------------|
| GET, DELETE | **URL query string as the FIRST parameter**: `?useridentifier=%7BGUID%7D` |
| POST (create) | **In the RDF body**: `<ss:useridentifier>{GUID}</ss:useridentifier>` |

If the token is not the first query parameter on GET, the server returns HTTP 401.

### RDF root elements for creation factories

| Endpoint | Root element |
|----------|--------------|
| `cf/resource/` | `<oslc_am:Resource>` |
| `cf/resourcelink/` | `<oslc_am:Resource>` with `<ss:Association .../>` |
| `cf/diagramobject/` | `<ss:diagramobject>` with `<ss:objectidentifier>` |
| `cf/taggedvalue/` | `<ss:taggedvalue>` |
| `cf/attribute/` | `<ss:attribute>` |
| `cf/operation/` | `<ss:operation>` |
| `cf/operationparameter/` | `<ss:parameter>` + `<ss:operationidentifier>` (not `resourceidentifier`!) |
| `cf/resourceallocation/` | `<ss:resourceallocation>` |
| `cf/projectmanagementitem/` | `<ss:effort>` |
| `cf/maintenanceitem/` | `<ss:issue>`, `<ss:defect>`, `<ss:task>`, ... (lowercase itemType) |
| `cf/test/` | `<ss:test>` + required: `dcterms:type`, `classtype`, `status`, `lastrun`, `runby` |
| `cf/discussion/` | `<ss:discussion>` + required: `creator`, `status`, `priority` |
| `cf/reply/` | `<ss:reply>` |

### Sub-resource read endpoints

`GET /{model}/oslc/am/{type}/{identifier}/`

Available types: `attributes`, `operations`, `taggedvalues`, `tests`, `discussions`, `resourceallocations`, `linkedresources`, `nestedresources`, `changes`, `defects`, `issues`, `tasks`, `events`, `decisions`, `documents`, `features`, `efforts`, `risks`, `metrics`

---

## Versions used

Verified with PCS `6.1.165.3040` and `6.1.168.3080`:

| Package | Version |
|---------|---------|
| `@modelcontextprotocol/sdk` | `1.27.1` |
| `typescript` | `5.9.3` |
| `zod` | `4.3.6` |
| `dotenv` | `17.3.1` |
| `elkjs` | `0.12.0` |
| `neo4j-driver` | `6.2.0` |
| `pino` | `10.3.1` |
| `pino-pretty` | `13.1.3` |

---

## Project context

This software was developed by **Asseco Central Europe, a.s.** within the project
**InnovAIte Slovakia** (call 09I02-03-V2 Transformation and Innovation Consortia),
Work Package 6 "Automating Software Development with AI: Enhancing Efficiency",
task T6.2 "Effective software architecture design", as part of deliverable
D6.2 "Software tools for producing and modifying software models".

Funded by the European Union – NextGenerationEU through the Recovery and Resilience Plan
for Slovakia.

## License

Published under the Public License to Sparx EA OSLC MCP Server, version 1.0, by Asseco Central Europe a.s.
Free for scientific and research purposes. Commercial use of the original Work requires a separate
license agreement (contact: sales@asseco-ce.com); a genuinely derivative work may be used commercially
under the conditions in Article 6. Full text: [LICENSE.md](LICENSE.md).

Third-party components and their licences: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Sparx Systems
trademarks and direct database access: [see above](#sparx-systems-trademarks-and-direct-database-access).
