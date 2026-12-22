# Changelog

## 0.6.1 — 2026-12-22

### Added

- **Sparx Systems notice**: the README states that the project is not affiliated with, endorsed or
  certified by Sparx Systems, that Sparx Systems, Enterprise Architect and Pro Cloud Server are its
  trademarks, and that direct database writes (`db` toolset) are not approved by Sparx Systems and
  may affect the operator's support agreement. With the `db` toolset on, the server says so at
  start-up, in `ea_get_capabilities` (`db.notice`) and in the description of `ea_db_status`.
- **[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)**: the components the server, the container
  image and the assistant use, with their licences, and the DejaVu font licence in full.

### Documentation

- README and DEPLOYMENT: which Pro Cloud Server edition the multi-user modes need (Team Server or
  Enterprise for the shared service account and `sql-gated`), and that only PCS 6.1.165 and
  6.1.168 were tested; the `db` toolset relies on the unpublished repository schema.
- `k8s/configmap.yaml` no longer enables the `db` and `raw` toolsets; `.env.example` explains
  what enabling `db` means.

## 0.6.0 — 2026-12-15

### Added

User sessions instead of the service account:

- **`ea_login` opens a session for the user** when an application signs them in over HTTP with their
  own user name and password: ea-mcp signs in to Pro Cloud Server as that user, checks their SQL
  login (`DOMAIN\user`), and returns only a `sessionId`. Every later call sends `X-EA-Session` and
  runs in EA and SQL Server with that user's rights. A session belongs to the application that
  opened it, lapses after 30 minutes idle and after 8 hours at most; the new **`ea_logout`** ends it.
  A client that keeps no state (a chat front end) sends `X-EA-User` / `X-EA-Password` and gets the
  same session.
- **`EA_MCP_CLIENTS`**: one bearer token per calling application, kept as sha256 digests; the
  application's name is recorded with each call and binds its sessions.
- **`EA_OSLC_AUTH=sql-gated`**: the interim way to run per user without EA passwords. The user is
  proven by signing in to SQL Server with their domain password, their role on the model
  (read/write) is read, and OSLC runs through the service account but only within that — no more
  than their SQL login already allows, and only on the model they signed in for. DB tools run as
  the user (SQL enforces). The default stays `user` (the user's own PCS token). Until PCS offers
  Windows or OpenID sign-in for OSLC.
- **`EA_REQUIRE_SESSION=true`**: a call without the user's session is refused by every tool except
  sign-in, status and the methodology; the service account, auto-login and Windows integrated SQL
  authentication are never used in its place. A refusal for missing rights says so ("ask EA
  support"). Repeated wrong passwords are slowed down, so a domain account is not locked out.
  Every tool call goes to the audit log (application, user, tool, outcome), never a secret.
  Off by default; the bundled assistant does not sign users in yet and needs it off.

Reading an existing model back from EA:

- **Relationship ends** in `ea_db_get_element_connectors`: `sourceEnd` and `targetEnd` with
  multiplicity, role, aggregation (`none`, `shared`, `composite`) and navigability, and
  `connectorDirection` as EA stores it. Navigability comes from the end's style; a relationship
  created over OSLC has none, and there the older `*IsNavigable` column decides.
- **`ea_db_get_element_features`**: attributes, operations and enumeration values of many elements
  in one call, from `t_attribute`, `t_attributetag`, `t_operation` and `t_operationparams`: bounds,
  length, precision, default, `AllowDuplicates`, tags, and operations with their parameters. Values
  are raw; reading a table's NOT NULL or its «PK»/«FK» keys out of them is left to the caller.
- **Modification dates**: `ea_db_get_elements` and `ea_db_find_elements` return `created`,
  `modified`, `version` and `status`. Dates are ISO 8601 in the repository's local time, as EA
  stores them, without a zone.
- **`ea_db_get_package_changes`**: counts, the newest modification date and a checksum for a
  package and everything under it; with `since`, the elements changed after a given time. EA keeps
  no date for relationships, so a changed or deleted one shows in the checksum.
- **`ea_db_find_elements`** reads a whole subtree (`packageSubtree`) page by page: `after` takes
  the previous page's `nextCursor`.
- **Package path**: `ea_db_get_elements` and `ea_db_find_elements` with `includePackagePath: true`
  give each element its `packagePath`, the packages from the model root (`mr_`) down to its own
  (`pk_`), also on every page of a subtree. One query per page however many elements share a
  package. Off by default, since it adds about as much as the rest of an element.
- **`ea_db_get_use_case_scenarios`**: the structured scenarios of many use cases, in the order EA
  lists them, each with its steps in order: text, actor or system step, the alternate and exception
  paths branching off a step (`extensions`), and the step's other attributes raw. It reads back
  exactly what `ea_db_set_use_case_scenarios` writes. Scenario XML with a DOCTYPE is not read.

Writing:

- **Write scope**: with `X-EA-Write-Scope: pk_{…},…` on a request, or `EA_WRITE_SCOPE` for the
  server, a write passes only when what it changes lies under one of those packages. What each
  tool changes is decided per tool: placing an existing element on a new diagram writes only the
  diagram, and a relationship belongs to its source. A write whose target cannot be told is
  refused, and so is every write under an unreadable header.
- **`ea_db_set_connector_properties`** writes the ends too: `sourceEnd` and `targetEnd` with
  multiplicity, role and aggregation, in the shape `ea_db_get_element_connectors` returns.
  Navigability is not written.

### Changed

- `ea_raw_request` counts as a write tool: it sends POST, PUT and DELETE too. `EA_READ_ONLY_MODE`
  now hides it, and under a write scope only its GET passes.

### Fixed

- The assistant showed one option button per character when the model sent its options as a string.
  Buttons now come only from a list, and an option repeated in the list shows once.
- A C4 system context, mostly people, was laid out as an actor catalogue: the people in a row, every
  label crossing above the system. An actor catalogue now has no Components in it.
- The container engine ignored the caller's `direction`: a diagram with Components asked for LR came
  out top-down.
- The db bridge put the SQL user and password into the ODBC connection string as they came, so a
  password with `;` could add a keyword of its own. Every value is now braced.
- With Neo4j down, each knowledge-base query was retried for 30 s before the offline snapshot took
  over: start-up took a minute and every guidance call waited. The retry now stops after 5 s.
- An isolated HTTP request (`X-EA-Isolated` / `X-EA-Model` / `X-EA-Token`) that calls `ea_login`
  with its own user name and password gets its token back again, to send as `X-EA-Token`; it
  received `***`, and every read after the sign-in failed with 401. The service account's token, and
  any login over stdio or the shared session, still stay in the server.
- `ea_db_set_use_case_scenarios` wrote every scenario with the same `EValue`, which is what EA
  orders a use case's scenarios by, so their order was lost. It now writes 0, 1,000,000,
  2,000,000, … as EA does. A line break in a step is kept instead of turning into a space.
- A knowledge-base read now and then failed with "Connection was closed by server" after the Neo4j
  connection had been idle: the rules fell back to the offline snapshot and the platform catalogue
  refresh was skipped. A pooled connection idle for more than 30 s is now checked before use, none
  lives longer than 15 minutes, and queries run in managed transactions, which the driver retries
  on such an error.
- A write PCS refused was reported as done: the write tools handed back PCS's 4xx/5xx answer as
  an ordinary result. `ea_delete_resource` on a relationship, which PCS cannot delete over OSLC
  (HTTP 400), looked successful while the relationship stayed. Such a call is now an error with
  PCS's own message. `ea_raw_request` still returns whatever PCS answers.
- `ea_create_resource_allocation` let role, start and end date be left out, and PCS refuses an
  allocation without any of them; they are now required.
- Under a write scope, `ea_update_resource` was always refused in the form its own description
  gives: it posts to `/{model}/oslc/am/pu/resource/` and names the resource in the body, so the
  path held no identifier to check. The scope now takes the resource from the body's
  `dcterms:identifier`, and also checks `ss:parentresourceidentifier`, so moving an element into a
  package outside the scope is refused.
- The db bridge read its request in the system's encoding, so on Windows every db write and query
  parameter with diacritics was garbled ("Základný" became "ZĂˇkladnĂ˝"). It now reads UTF-8.
  A Linux container with a UTF-8 locale was not affected.
- An OSLC response with more than 1,000 `&lt;`, `&gt;`, `&quot;` or `&apos;` — a few elements
  whose notes are HTML are enough — came back with no items and no error: fast-xml-parser stops
  at 1,000 entity replacements per document, and the failure was swallowed. The limit no longer
  applies (a document with a DOCTYPE, the only way to define entities, is refused instead), and a
  response that cannot be read — broken, cut off, an HTML error page — is now an error naming the
  HTTP status. After a create the write is still reported, with the raw body, even if the echoed
  resource cannot be read.
- `ea_db_get_element_connectors` failed for about 700 elements or more: every GUID went into the
  query three times, past SQL Server's 2,100 parameters. It now reads in batches.

### Documentation

- [ARCHITECTURE](docs/ARCHITECTURE.md) (components, modules, flows, security model) and
  [USER-GUIDE](docs/USER-GUIDE.md) (the assistant and an MCP client, with screenshots), in English and
  Slovak.
- README, ARCHITECTURE and DEPLOYMENT: user sessions, write scope, `EA_MCP_CLIENTS`, and passwords
  with `$` in `.env`.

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
