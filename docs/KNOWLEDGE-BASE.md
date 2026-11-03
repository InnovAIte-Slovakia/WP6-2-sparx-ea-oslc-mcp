# The knowledge base: methodologies, and how to load them

ea-mcp keeps everything it *knows* in a Neo4j graph. That covers which element and connector
types this Pro Cloud Server accepts, how diagrams are laid out, the assistant's prompts and the
modelling methodologies. The code only carries the mechanisms. An agent asks
`ea_rules_guidance` for the step it is on and gets back that step's goal, its rules, the
element, connector and diagram types it may use, and the next step. The whole methodology is
never sent at once.

The graph is built from the JSON files under [`rules-seed/`](../rules-seed). Without Neo4j the
server falls back to those files for platform facts and layout, but `ea_rules_guidance` then
has no methodology to hand out.

## What ships with this repository

| Methodology | Key | Steps | Rules | Source | Licence of the source |
|---|---|---|---|---|---|
| ArchiMate 3.1 (views of the enterprise architecture) | `archimate_3_1` | 10 | 15 | ArchiMate 3.1 Specification, The Open Group (C197) | The Open Group's terms; not redistributed here |
| TOGAF, the Architecture Development Method | `togaf_10` | 11 | 15 | The TOGAF Standard, 10th Edition, The Open Group | The Open Group's terms; not redistributed here |
| C4 model (context, containers, components, code) | `c4_model` | 5 | 7 | c4model.com, Simon Brown | CC BY 4.0 |
| Example: minimal UML modelling | `example_minimal` | 1 | 1 | written for this repository | as this repository |

Beside the methodologies, every load also carries the **platform** branch (what PCS accepts,
2 rules plus the type catalogue), the **layout** branch (9 rules: profiles, the engine policy,
container rules) and the **assistant** pack (5 prompts and server texts).

None of the methodologies quotes its source. Each one is the project's own encoding: the
steps a modeller walks, what each step is for, and how its concepts are created in Enterprise
Architect through this server. The rule `C4-EA-001` is an example: a C4 *Person* is an Actor
with the stereotype `Person`, and a *Container* is a Component, or a DataStore for a
database. For the concepts themselves, read the originals:

- **C4 model**: <https://c4model.com>. Free to read; the site's content is CC BY 4.0.
- **ArchiMate**: The Open Group publishes the specification in its library
  (<https://www.opengroup.org/archimate-forum/archimate-overview>); a copy needs a free
  registration and is under The Open Group's terms.
- **TOGAF**: the standard is available from The Open Group
  (<https://www.opengroup.org/togaf>), also after registration and under its terms.

The methodologies can be combined. Asking for a TOGAF phase "with ArchiMate principles" returns
the TOGAF step together with the ArchiMate steps on the same layers.

## Loading the knowledge base into Neo4j

You need a Neo4j 5 database, a local one or a shared one. Every node the knowledge base writes
carries a label starting with `EaMcp`, and loading touches those nodes only. Anything else in
the database is left as it is.

### Option A: from the seed files (when you have this repository)

```bash
export EA_RULES_NEO4J_URI=bolt://localhost:7687
export EA_RULES_NEO4J_USER=neo4j
export EA_RULES_NEO4J_PASSWORD=...        # required: there is no fallback to Neo4j's default password

npm ci && npm run build                            # the seed script uses the compiled server (dist/)
node scripts/seed-kb.mjs --verify                  # platform, layout, assistant and every methodology
node scripts/seed-kb.mjs --only c4 --verify        # one methodology, plus platform, layout and assistant
node scripts/seed-kb.mjs --no-methodology          # platform, layout and assistant only
```

`--verify` walks the graph afterwards and lists each methodology's workflow and steps.
`--no-methodology` adds no methodology. It does not delete a methodology loaded earlier.

### Option B: from the Cypher file (Neo4j only, no Node.js)

[`kb/ea-mcp-kb.cypher`](../kb/ea-mcp-kb.cypher) holds the same knowledge base as one script. It
contains platform, layout, assistant, ArchiMate 3.1, TOGAF, C4 and the example:

```bash
cypher-shell -a bolt://localhost:7687 -u neo4j -p '...' -f kb/ea-mcp-kb.cypher
```

The script deletes the `EaMcp*` nodes first and then recreates them, so running it again gives
the same graph. It runs about a thousand statements one by one, so expect a few minutes. A check afterwards, in Neo4j Browser or `cypher-shell`:

```cypher
MATCH (m:EaMcpMethodology)-[:HAS_WORKFLOW]->(:EaMcpWorkflow)-[:HAS_STEP]->(s:EaMcpStep)
RETURN m.key AS methodology, count(s) AS steps ORDER BY methodology;
```

Then point the server at the database (`EA_RULES_NEO4J_URI`, `_USER`, `_PASSWORD`) and restart
it. `ea_rules_guidance` with no argument returns the map of the methodologies.

## Adding your own methodology

1. Copy [`rules-seed/methodology/example/`](../rules-seed/methodology/example) to
   `rules-seed/methodology/<yours>/` and rename the `key`.
2. `methodology.json` describes the workflow. Each step has a `key`, a `goal`, `aliases` (the
   words a user would ask with), the `rules` that govern it, and the `elements`, `connectors`
   and diagram type (`produces`) it may use. Those types are referenced by key from the platform
   branch, so a step can only offer what this PCS can create. `next` chains the steps.
3. `rules.json` holds the rules. Each has a `rule_code`, a `priority` (`binding` or
   `recommended`) and free-form `rule_data`, which is what the agent reads. Write it as you would
   brief a colleague: what to model, how, and when the step is done.
4. Load it with `node scripts/seed-kb.mjs --only <yours> --verify`.
5. Set `classification` honestly. `.gitignore` keeps every methodology directory out of git
   except the four above, because a methodology is often an organisation's own intellectual
   property.

To hand your knowledge base to someone who has only Neo4j, export it as a Cypher file:

```bash
node scripts/export-kb-cypher.mjs > kb/ea-mcp-kb.cypher
```
