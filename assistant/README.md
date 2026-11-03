# EA Modelling Assistant

A chat assistant for Sparx Enterprise Architect, built on ea-mcp. It explains a model, reviews
diagrams and proposes improvements, and designs new parts of a model from requirements. It changes
the model only through changes the user approves one by one.

```
Browser (React)  ──►  assistant-api (FastAPI, LangGraph)  ──►  LiteLLM proxy  ──►  LLM
                               │
                               └──►  ea-mcp (MCP, streamable HTTP)  ──►  Pro Cloud Server / SQL Server
                                        └── knowledge base (Neo4j): methodology + the assistant's prompts
```

## What it does

- **Reads the model through ea-mcp** — packages, elements, diagrams, connectors, tagged values — and
  grounds every statement on what it read.
- **Shows diagrams.** `ea_db_render_diagram` draws a schematic picture from the repository's own
  geometry; the user sees it in the chat, the model gets its text summary.
- **Reviews proactively.** Whenever it looks at a diagram it renders it, scores the layout
  (`analyze_diagram`), checks it against the methodology (`ea_rules_guidance`), and proposes a fix for
  each finding.
- **Designs from requirements.** From a specification it proposes the package, elements,
  relationships and diagram step by step, and finishes with a layout and a review.
- **Asks with buttons** when there are a few sensible ways forward.

## How it is safe to let it work on a shared model

- **No write tool.** The agent is bound to read tools only. To change the model it calls
  `propose_change`, which becomes an approval card; nothing runs until the user clicks Approve.
  A prompt injection hidden in model content can therefore change nothing on its own.
- **Validated proposals.** A proposal must name one of ten allowed ea-mcp write tools, and its
  arguments must validate against that tool's own input schema. Otherwise the model is told why and
  can correct itself; no card is shown.
- **Signed, single-use approvals.** Each card carries an id and an HMAC of (id, tool, arguments).
  `/api/actions` runs only a valid signature, so the endpoint executes what the assistant proposed
  and the user saw — not whatever a client sends — and only once: a double click or a replayed
  request is refused with 409. A failed change can be retried.
- **Isolated per request.** Every call to ea-mcp carries `X-EA-Model`, `X-EA-Isolated` (and
  `X-EA-Token` when configured), so concurrent conversations cannot switch each other's model.

## Prompts are knowledge, not code

The assistant's system prompt and the task prompts it offers as starting points ("Review this
diagram", "Design from requirements", "What is in this model?") live in the ea-mcp knowledge base,
next to the methodology (`../rules-seed/assistant/`), and are served as MCP **prompts**. The
assistant asks for them; it has no knowledge base of its own. Changing how it works is an
`ea_rules_upsert` (or a seed edit), not a release — and any other MCP client, such as Claude
Desktop or LibreChat, gets the same instructions.

What to model stays in the methodology; the prompts only say how to work and send the agent to
`ea_rules_guidance` for the rest. When ea-mcp serves no system prompt (its `rules` toolset is off, or
the knowledge base is unreachable) the assistant falls back to a short built-in prompt that keeps the
safety rules.

## Running it

Prerequisites: a LiteLLM proxy (or any OpenAI-compatible endpoint) with a tool-calling model, and
ea-mcp configured as usual in `../.env` (PCS, SQL Server for the `db` toolset, Neo4j).

```bash
cd assistant
cp .env.example .env          # LITELLM_BASE_URL, LITELLM_API_KEY, LITELLM_MODEL, EA_MODEL
docker compose up --build     # UI on http://localhost:8080
```

The compose file includes the repository's own `docker-compose.yml`, so ea-mcp and Neo4j start with
it. Seed the knowledge base once so the assistant has its prompts and the methodology:

```bash
cd .. && npm run build && node scripts/seed-kb.mjs
```

### Development

```bash
# API — Python 3.11+, uv
cd api
uv sync
LITELLM_BASE_URL=… LITELLM_API_KEY=… LITELLM_MODEL=… EA_MCP_URL=http://localhost:3003/mcp \
  uv run uvicorn app.main:create_app --factory --port 8000
uv run pytest

# UI — Node 22.12+ (Vite 8)
cd web
npm install
npm run dev                   # http://localhost:5173, proxies /api to :8000
```

### Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `LITELLM_BASE_URL` | — | OpenAI-compatible endpoint of the proxy, e.g. `https://litellm.example.com/v1` |
| `LITELLM_API_KEY` | — | Proxy key |
| `LITELLM_MODEL` | `gpt-4o-mini` | Model name as the proxy knows it; must support tool calling |
| `LITELLM_VERIFY_SSL` | `true` | `false` only for a proxy with a self-signed certificate |
| `LITELLM_DISABLE_THINKING` | `false` | Ask a reasoning model not to emit `<think>` traces (they are stripped either way) |
| `LITELLM_TIMEOUT_SECONDS` | `120` | Per model call |
| `LITELLM_MAX_TOKENS` | `16000` | Most one model call may write; ends a model that repeats itself |
| `EA_MCP_URL` | `http://ea-mcp:3003/mcp` | ea-mcp endpoint |
| `EA_MCP_AUTH_TOKEN` | — | ea-mcp's `EA_MCP_AUTH_TOKEN`, sent as a bearer token; unset when ea-mcp requires none |
| `EA_MODEL` | — | PCS model until the user picks another in the UI |
| `EA_TOKEN` | — | Act as one PCS user; unset uses ea-mcp's service account |
| `APPROVAL_SECRET` | random per process | HMAC key for approvals. Set it when running several replicas |
| `MAX_MODEL_CALLS` | `30` | Model calls allowed in one answer; the last one gets no tools and says what was done and what is left |
| `TOOL_RESULT_MAX_CHARS` | `12000` | Longest tool result the model sees; longer ones are cut and the model is told to narrow the query (some ea-mcp tools return the raw OSLC document, and one search over a large model can fill a whole context) |

## API

| Endpoint | |
|---|---|
| `POST /api/chat` | One turn: `{message, history[], model?, focus?}` → `text/event-stream` with `token`, `reset`, `tool_start`, `tool_end`, `image`, `proposal`, `choices`, `done`, `error` |
| `POST /api/actions` | Apply an approved proposal: `{id, tool, arguments, signature, model?}` → `{ok, result}`; 403 unsigned, 409 already applied, 422 invalid |
| `GET /api/prompts` | Task prompts from the knowledge base (the system prompt is left out) |
| `POST /api/prompts/{name}` | `{arguments}` → `{text}` |
| `GET /api/health` | Configuration and ea-mcp reachability |

The service is stateless — the browser holds the conversation and sends recent history with every
turn — so it scales by adding replicas. Approvals are single-use per process; with several replicas
use sticky sessions and a shared `APPROVAL_SECRET`. Authentication is not built in: run it behind
the organisation's SSO proxy or ingress, as ea-mcp itself is.

## Layout of this folder

```
api/        FastAPI service
  app/      config, llm (LiteLLM client), ea_tools (ea-mcp tools + image sink), prompts (MCP
            prompts), proposals (validation, signing, ledger), agent, chat (event → SSE), main
  tests/    pytest, no network: scripted model, fake ea-mcp
web/        React + Vite UI, served by nginx (SSE buffering off for /api/chat)
docker-compose.yml   assistant-api + assistant-web, plus ea-mcp and Neo4j from ../docker-compose.yml
```
