# Deployment

This guide covers ea-mcp, its knowledge base and the optional modelling assistant: what to
prepare, three ways to run them (workstation, Docker Compose, Kubernetes), how to harden a
shared installation, and how to check that it works.

## 1. What runs where

```
 MCP client (Claude, an agent, the assistant) ──HTTP POST /mcp──▶ ea-mcp :3003
                                                                     │
                     ┌───────────────────────────────┬───────────────┼────────────────────┐
                     ▼                               ▼               ▼                    ▼
        Pro Cloud Server (OSLC, HTTPS)     SQL Server (EA repository,   Neo4j :7687        (stdio instead
        reads, creates, updates             db toolset: layout,         knowledge base      of HTTP for a
                                            preview, geometry)                              local client)

 Browser ──▶ assistant-web :80 (nginx) ──/api──▶ assistant-api :8000 ──▶ ea-mcp
                                                       └──▶ LLM through an OpenAI-compatible proxy
```

| Component | Required | Port | Notes |
|---|---|---|---|
| ea-mcp | yes | 3003 | Bun; `/mcp` (MCP Streamable HTTP, POST), `/health` |
| Pro Cloud Server | yes | 443 or 1804 | verified on PCS 6.1; OSLC enabled for the model |
| Neo4j 5 | for methodology guidance | 7687 | the knowledge base; may be shared with other applications |
| SQL Server with the EA repository | for the `db` toolset | 1433 | layout write-back, diagram preview, geometry; OSLC has no coordinates |
| assistant (API + web) | no | 8000 / 80 | a chat UI that proposes changes as cards a person approves |
| LLM proxy | for the assistant | — | any OpenAI-compatible endpoint (LiteLLM, for example); the model must support tool calls |

## 2. Before you start

- **A PCS service account.** It needs read and write rights on the model; ea-mcp creates
  elements, connectors, diagrams and packages through it. For a read-only installation, set
  `EA_READ_ONLY_MODE=true` and a read-only account is enough.
- **The model's name**, as PCS shows it in the OSLC URL (`https://host/<model>/oslc/am/…`).
- **For the `db` toolset**, a SQL Server account on the repository database. It reads the EA
  tables and writes diagram geometry (`t_diagramobjects`, `t_diagramlinks`) and the few element
  properties OSLC cannot set. Every statement goes through a table whitelist and is
  parameterised. Windows domain accounts work through NTLM (`EA_DB_DOMAIN`). Direct database
  writes are not approved by Sparx Systems and may affect your Sparx support agreement; enable
  the toolset knowingly, back up the repository and try it on a test repository first
  ([details](../README.md#sparx-systems-trademarks-and-direct-database-access)).
- **The PCS edition.** With the shared service account or `EA_OSLC_AUTH=sql-gated` many people
  work through one OSLC account, so use a Team Server or Enterprise edition (unlimited users).
  With `EA_OSLC_AUTH=user` each person has their own OSLC session. Tested with PCS 6.1.165 and
  6.1.168; test another version before relying on it, especially the `db` toolset.
- **Neo4j 5** (Community is enough) and a password for it. There is no fallback to Neo4j's
  default password.
- **Network**: ea-mcp has to reach PCS, SQL Server and Neo4j; clients have to reach ea-mcp on
  3003.

## 3. On a workstation

```bash
npm ci
cp .env.example .env        # fill in PCS, and optionally SQL Server and Neo4j
npm start                   # stdio, for a local MCP client
# or, for HTTP:
STREAMABLE_HTTP=true npm start
```

The server needs Bun, while the scripts and tests run on Node.js 22.

Bun reads `.env` itself and expands `$NAME` inside values. A password that contains `$` then
arrives shortened, and every login fails with 401 or 422. Escape the `$` as `\$`, or pass the
variable through the process environment instead of `.env`.

Load the knowledge base once (see [KNOWLEDGE-BASE.md](KNOWLEDGE-BASE.md)). The seed script uses
the compiled server, so build first. On Windows, run the build from Git Bash, because it uses `cp`:

```bash
npm run build
node scripts/seed-kb.mjs --verify
```

A local MCP client over stdio (Claude Desktop, Claude Code, Cursor, …):

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "command": "bun",
      "args": ["run", "/path/to/repo/src/index.ts"],
      "env": { "EA_PCS_BASE_URL": "https://your-procloud-host:1804", "EA_PCS_MODEL": "DemoModel",
               "EA_PCS_USERNAME": "your-username", "EA_PCS_PASSWORD": "your-password" }
    }
  }
}
```

## 4. With Docker Compose

`docker-compose.yml` starts ea-mcp and a local Neo4j (data in a volume). Both publish their ports
on `127.0.0.1` only. Neo4j's password is `eamcplocal` unless `NEO4J_PASSWORD` is set in the same
`.env`; it is meant for a workstation, so set your own on any shared machine.

```bash
cp .env.example .env
# in .env:  EA_PCS_*, optionally EA_DB_*, and
#   EA_RULES_NEO4J_URI=bolt://neo4j:7687
#   EA_RULES_NEO4J_USER=neo4j
#   NEO4J_PASSWORD=<your password>          # used by the Neo4j container
#   EA_RULES_NEO4J_PASSWORD=<the same>        # used by ea-mcp
docker compose up --build -d
docker compose exec ea-mcp bun scripts/seed-kb.mjs --verify     # load the knowledge base once
curl http://localhost:3003/health
```

Instead of the seed script, the knowledge base can also be loaded from the Cypher file:

```bash
docker compose exec -T neo4j sh -c 'cypher-shell -u neo4j -p "${NEO4J_AUTH#neo4j/}"' < kb/ea-mcp-kb.cypher
```

**With the assistant.** `assistant/docker-compose.yml` includes the file above and adds the
assistant's API and web UI:

```bash
cd assistant
cp .env.example .env        # LITELLM_BASE_URL, LITELLM_API_KEY, LITELLM_MODEL, EA_MODEL
docker compose up --build -d
# http://localhost:8080 (published on 127.0.0.1 only)
```

The assistant's settings are listed in [assistant/README.md](../assistant/README.md). In a
real installation, set `APPROVAL_SECRET` (it signs every proposed change) and, when ea-mcp
requires a token, `EA_MCP_AUTH_TOKEN`.

## 5. On Kubernetes

The manifests in [`k8s/`](../k8s) deploy ea-mcp into the namespace `ea-mcp`. Neo4j is not part
of them: use one you already run, or deploy one separately. In both cases,
`EA_RULES_NEO4J_URI` points to it.

### 5.1 Build and publish the image

```bash
docker build -t registry.example.com/ea-mcp:<version> .
docker push registry.example.com/ea-mcp:<version>
```

Build images in CI rather than on a workstation, so that every running version maps to a
commit. Then deploy by digest (`image: registry.example.com/ea-mcp@sha256:…`) rather than by
tag. Set the image in `k8s/deployment.yaml` and `k8s/seed-job.yaml`.

### 5.2 Configuration and secrets

- `k8s/configmap.yaml`: everything that is not a secret. That covers the model, toolsets,
  timeouts, `HOST=0.0.0.0`, `STREAMABLE_HTTP=true`, the Neo4j URI and user, and
  `EA_RULES_READ_ONLY=true`. In a cluster the knowledge base changes through the seed, not
  through an agent.
- The Secret `ea-mcp-secret`: PCS address and credentials, SQL Server credentials,
  `EA_RULES_NEO4J_PASSWORD` and `EA_MCP_AUTH_TOKEN`. Copy `k8s/secret.example.yaml` to
  `k8s/secret.yaml` and fill it in. Never commit the filled copy. Alternatively, create the
  Secret directly:

```bash
kubectl create namespace ea-mcp
kubectl -n ea-mcp create secret generic ea-mcp-secret \
  --from-literal=EA_PCS_BASE_URL=https://your-procloud-host:1804 \
  --from-literal=EA_PCS_USERNAME=ea-service --from-literal=EA_PCS_PASSWORD='…' \
  --from-literal=EA_DB_SERVER=sql.example.local --from-literal=EA_DB_DATABASE=DemoModel \
  --from-literal=EA_DB_USER=ea-reader --from-literal=EA_DB_PASSWORD='…' \
  --from-literal=EA_RULES_NEO4J_PASSWORD='…' \
  --from-literal=EA_MCP_AUTH_TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
```

### 5.3 Apply

```bash
kubectl apply -k k8s/                          # namespace, ConfigMap, Deployment, Service, Ingress, HPA
kubectl -n ea-mcp rollout status deployment/ea-mcp
```

On Windows, `k8s/deploy.ps1 -Image registry.example.com/ea-mcp:<version>` does the same and
applies `k8s/secret.yaml`.

### 5.4 Load the knowledge base

The seed runs as a Job, inside the cluster, where the Neo4j service address resolves. It is not
part of `kubectl apply -k`, because it writes to a database that may be shared:

```bash
kubectl apply -f k8s/seed-job.yaml
kubectl -n ea-mcp logs job/ea-mcp-seed-kb -f
kubectl -n ea-mcp delete job/ea-mcp-seed-kb
```

It writes only `EaMcp*` nodes and can be run again. To load from the Cypher file instead, run
`cypher-shell … -f kb/ea-mcp-kb.cypher` against the same database.

### 5.5 Ingress, scaling

- `k8s/ingress.yaml` publishes ea-mcp under a host name (`ea-mcp.example.internal`), with long
  proxy timeouts for slow layouts. Leave it out when the only clients run in the cluster.
- `k8s/hpa.yaml` scales from 1 to 5 replicas on CPU. Every request is independent (stateless
  JSON responses; model and token per request through `X-EA-*` headers), so replicas need no
  shared state. Only the layout cache is kept per pod. User sessions (`ea_login` → `X-EA-Session`) are the
  exception: they live in the memory of the pod that created them, so with sessions run one replica (or
  sticky routing) until a shared session store exists.

## 6. Hardening a shared installation

| Measure | How |
|---|---|
| Direct database writes only on purpose | leave `db` out of `EA_TOOLSETS` unless you need geometry, layout or the other `db` tools. Sparx Systems does not approve direct database writes and they may affect your support agreement; the server warns at start-up when the toolset is on |
| Only known clients may call `/mcp` | set `EA_MCP_AUTH_TOKEN`; clients send `Authorization: Bearer <token>`. Switch it on together with the clients, otherwise they get 401. Without it ea-mcp warns at start-up when it listens beyond loopback. |
| Each application with its own token | `EA_MCP_CLIENTS=assistant:<sha256>,chat:<sha256>` instead of one shared token; the server keeps only hashes, and a session belongs to the application that created it |
| EA work under the user's own rights | `EA_REQUIRE_SESSION=true`: every call into EA needs a user session (`ea_login` → `X-EA-Session`, or `X-EA-User`/`X-EA-Password`); the service account is never used for users. `EA_OSLC_AUTH=sql-gated` proves the user through a SQL Server login when people have no EA password. The bundled assistant does not sign users in yet, so keep `false` for it. |
| Writes only where they belong | `EA_WRITE_SCOPE` (or `X-EA-Write-Scope` per request) limits writes to chosen package subtrees |
| Only known pods may reach the port | a NetworkPolicy, see below |
| `X-EA-*` headers come from a trusted client | they choose the model and the PCS token per request; they are not authentication |
| No secrets in logs | keep `EA_LOG_HTTP=false`; even when on, the token in a URL is logged as `***` |
| Secrets in a Secret | PCS, SQL and Neo4j passwords and the auth token never in the ConfigMap or the image |
| Least privilege | the PCS account only on the models it serves; a SQL account only on the repository database; drop the `db` and `raw` toolsets from `EA_TOOLSETS` when they are not needed |
| Knowledge base changed on purpose only | `EA_RULES_READ_ONLY=true` in the cluster; changes go through `rules-seed/` and the seed Job |
| Traceable images | built in CI, deployed by digest |

A NetworkPolicy that lets only the client pods in, and lets ea-mcp out only to PCS, SQL Server,
Neo4j and DNS. Adapt the labels and addresses:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: ea-mcp
  namespace: ea-mcp
spec:
  podSelector:
    matchLabels: { app: ea-mcp }
  policyTypes: [Ingress, Egress]
  ingress:
    - from:
        - podSelector: { matchLabels: { ea-mcp-client: "true" } }
          namespaceSelector: {}
      ports: [{ port: 3003, protocol: TCP }]
  egress:
    - to: [{ ipBlock: { cidr: 10.0.0.10/32 } }]        # Pro Cloud Server
      ports: [{ port: 443, protocol: TCP }, { port: 1804, protocol: TCP }]
    - to: [{ ipBlock: { cidr: 10.0.0.20/32 } }]        # SQL Server
      ports: [{ port: 1433, protocol: TCP }]
    - to: [{ podSelector: { matchLabels: { app: neo4j } }, namespaceSelector: {} }]
      ports: [{ port: 7687, protocol: TCP }]
    - to: [{ namespaceSelector: {}, podSelector: { matchLabels: { k8s-app: kube-dns } } }]
      ports: [{ port: 53, protocol: UDP }, { port: 53, protocol: TCP }]
```

## 7. Connecting a client over HTTP

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "type": "streamable-http",
      "url": "http://ea-mcp.ea-mcp.svc.cluster.local:3003/mcp",
      "headers": { "Authorization": "Bearer <EA_MCP_AUTH_TOKEN>" }
    }
  }
}
```

An application that serves several users on one ea-mcp sends `X-EA-Model` and, to act as the
user, either signs the user in with `ea_login` and sends the returned `X-EA-Session`, or sends
`X-EA-Token` with that user's own PCS token. See "Request isolation" and "User sessions" in the README.

## 8. Checking the installation

| Check | Expected |
|---|---|
| `curl http://<host>:3003/health` | `{"status":"healthy",…}` |
| `POST /mcp` without the token, when one is set | 401 |
| tool `ea_status` | connected to PCS, the active model, the enabled toolsets |
| tool `ea_rules_guidance` without arguments | the map of the methodologies; with no Neo4j: "No rules store configured" |
| server log at start-up | `rules store configured` (backend `neo4j`), `platform catalogue loaded` |
| tool `auto_layout_diagram` on a test diagram, then `ea_db_render_diagram` | the diagram laid out, the picture returned |

## 9. Upgrading

- **ea-mcp**: a new image. The configuration stays; read the changelog for new settings.
- **The knowledge base**: run the seed Job again, or load the new Cypher file. Only `EaMcp*`
  nodes are replaced.
- **Pro Cloud Server**: re-read what the new version declares (`node scripts/sync-oslc-api.mjs`,
  then load the knowledge base again). The element, connector and diagram types ea-mcp offers
  come from that declaration. A PCS upgrade can change authentication and stop existing HTTP
  ports, so check the login first.

## 10. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| every login 401/422, writes fail with "Missing useridentifier token" | wrong PCS password, or a `$` in it expanded by Bun (section 3) |
| `POST /mcp` answers 401 | `EA_MCP_AUTH_TOKEN` is set and the client does not send the same bearer token |
| "No rules store configured" | no `EA_RULES_NEO4J_URI`; or the URI is set without `EA_RULES_NEO4J_PASSWORD` (logged as a warning) |
| "The knowledge base has no steps yet" | Neo4j reached, but no methodology loaded: run the seed |
| db tools: "Python interpreter not found" or ODBC errors | on Windows set `EA_DB_PYTHON=python` and `EA_DB_ODBC_DRIVER="SQL Server"`; the image has python3, FreeTDS and pyodbc |
| "Refusing https://…: only URLs on the PCS" | a tool was given an absolute URL on another host; pass a path or a resource identifier |
| the assistant answers that it can only read | ea-mcp has no knowledge base: the assistant's tools and prompts come from it |
