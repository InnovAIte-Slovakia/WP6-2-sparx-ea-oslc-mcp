# Changelog

## Unreleased

### Fixed

- The assistant showed one option button per character when the model sent its options as a string.
  Buttons now come only from a list, and an option repeated in the list shows once.
- A C4 system context, mostly people, was laid out as an actor catalogue: the people in a row, every
  label crossing above the system. An actor catalogue now has no Components in it.
- The container engine ignored the caller's `direction`: a diagram with Components asked for LR came
  out top-down.

### Documentation

- [ARCHITECTURE](docs/ARCHITECTURE.md) (components, modules, flows, security model) and
  [USER-GUIDE](docs/USER-GUIDE.md) (the assistant and an MCP client, with screenshots), in English and
  Slovak.

## 0.5.0 — 2026-11-05

### Added

- **Modelling assistant** (`assistant/`): a web UI and API that chat with an LLM over ea-mcp.
  Every change the assistant proposes is a card a person approves or dismisses; nothing is
  written without it. Proposals are signed by the API and checked before they are shown.
- **Methodologies in the knowledge base**: TOGAF 10 ADM (applied with ArchiMate) and the C4 model
  beside ArchiMate 3.1. A step can name the steps of other methodologies it pairs with, and
  methodologies combine by layer.
- **`kb/ea-mcp-kb.cypher`**: the whole public knowledge base as one Cypher script, for a Neo4j
  without Node.js (`cypher-shell -f`). See [docs/KNOWLEDGE-BASE.md](docs/KNOWLEDGE-BASE.md).
- **Assistant prompts and server texts** served from the knowledge base, also as MCP prompts.
- **`ea_db_render_diagram`**: a schematic picture of a diagram, so an agent can see what it built.
  Connectors are drawn as EA draws them (end offsets) and text is measured as the layout measures it.
- **`ea_check_write`**: runs a write's own checks without writing.
- **Platform catalogue**: element, connector, diagram and profile types read from what PCS
  declares; create tools accept only those, and a profile type creates a real MDG element,
  relationship or view instead of a look-alike with a text stereotype.
- **Bearer token on `POST /mcp`** (`EA_MCP_AUTH_TOKEN`), with a start-up warning when the endpoint
  listens beyond loopback without one.
- **`EA_LOG_HTTP`**: logs every PCS request with the token replaced by `***`.
- **Layout**: frames wide enough for their name; kept boxes grow until stereotype and name fit;
  ArchiMate layers split into rows by aspect; lines meeting one side of a box end apart; the C4
  system boundary on the container diagram. The numbers behind these live in the knowledge base.
- **Docs**: [KNOWLEDGE-BASE](docs/KNOWLEDGE-BASE.md), [TEST-SCENARIOS](docs/TEST-SCENARIOS.md),
  [DEPLOYMENT](docs/DEPLOYMENT.md), and the P1/P2 results in [EVALUATION](docs/EVALUATION.md).

### Changed

- The diagram preview names a profile's view by its profile type (`ArchiMate3::Application`), read
  from the diagram's `StyleEx`; its `Diagram_Type` stays at the base type.
- PCS login uses the one form PCS accepts and stops at a refused password (401, 403, 422).
- `ea_create_connector` offers only the connector directions PCS declares.
- Docker Compose publishes ea-mcp, Neo4j and the assistant UI on `127.0.0.1` only, and the local
  Neo4j password can be set with `NEO4J_PASSWORD`.

### Fixed

- Passwords and tokens are kept out of tool results, logs and errors: the SQL password is
  redacted from bridge errors, `useridentifier` is masked in every URL shown, and `ea_login` no
  longer returns the token.
- An absolute URL that is not on the configured PCS is refused instead of being called.
- Neo4j is used only with `EA_RULES_NEO4J_PASSWORD` set; there is no fallback to the default password.
- Bun expanded `$` in `.env` secrets; the docs say to single-quote them.
- Every db tool resolves its database the same way.
- `ea_add_elements_to_diagram` reports only placements that happened.

## 0.4.2 — 2026-10-06

First public release.
