# Test scenarios

ea-mcp is tested on three levels. Each level answers a different question.

| Level | Question it answers | Needs PCS / database | Where |
|---|---|---|---|
| Unit tests | Does each mechanism do what it says? | no | `npm test`, `uv run pytest` |
| Live scenarios S1–S5 | Does the server work against a real Pro Cloud Server, for every diagram type and tool? | yes | [EVALUATION.md](EVALUATION.md) |
| End-to-end scenarios P1, P2 | Can an AI assistant turn a specification into a model that follows a methodology, and how much does the knowledge base change that? | yes, plus an LLM | this document |

## 1. Unit tests

Unit tests use no Pro Cloud Server, no SQL Server and no Neo4j. PCS responses, the database
bridge and `fetch` are stubbed, and the layout engines run on in-memory graphs. CI runs both
suites on every push and pull request (`.github/workflows/ci.yml`).

```bash
npm ci
npm run typecheck
npm test                       # the MCP server: 392 tests

cd assistant/api
uv run pytest -q               # the assistant's API: 72 tests
```

| Area | Files | What is checked |
|---|---|---|
| OSLC client | `ea-oslc`, `oslc-api`, `request-context`, `resource-path`, `pcs-login` | parsing PCS responses, per-request model and token, the 401 retry, the single login form PCS accepts and that a refused password ends the login |
| Security | `http-auth`, `pcs-login`, `resource-path`, `db-client`, `rules-store-config` | the bearer token on `POST /mcp`, the token kept out of URLs in logs, errors and tool results, absolute URLs off the PCS refused, the SQL password redacted from errors (tested with a canary password), no fallback to Neo4j's default password |
| Platform catalogue | `platform-catalog`, `write-checks`, `tool-annotations` | element, connector, diagram and profile types read from what PCS declares; a write checked before it is sent; tool schemas offering only declared values (diagram identifiers, connector directions) |
| Direct SQL | `db-client`, `db-client-for`, `db-writes` | table whitelist, parameterised statements, batching, transactions, diagram geometry, links |
| Knowledge base | `prompts`, `server-texts`, `rules-store-config` | prompts and server texts served from the knowledge base, which store the configuration selects |
| Layout | `layout/__tests__/*` | engine and direction per diagram type (from the knowledge base), artifact detection, containers and frames, BPMN lanes, ArchiMate rows by layer and aspect, text sizing, connector ends, the scorecard |
| Diagram preview | `diagram-render` | the PNG/SVG preview: shapes, connectors drawn as EA draws them (end offsets), text measured as the layout measures it |
| Assistant API | `assistant/api/tests/*` | the chat stream, proposals signed and checked before they are shown, the step budget per answer, which tools the assistant may use, the LLM gateway settings |

Many tests carry the case that found the defect as a comment. An example is the C4 run whose
container boundary label ran over the first container.

## 2. Live scenarios S1–S5

[EVALUATION.md](EVALUATION.md) describes S1 to S5 and their results:

- S1: every diagram type and every tool;
- S2: integration with a client application;
- S3: layout quality;
- S4: the knowledge base;
- S5: several users on one server.

They need a Pro Cloud Server with a model you may write to. Every test object goes into one new
root package created for the test, so nothing in an existing model is touched.

## 3. Scenario P1: from a specification to a model, through the assistant

**Purpose.** The assistant gets a written specification and has to produce a model of it that
follows a named methodology: packages, elements, relationships and diagrams. A person only
approves or dismisses the changes the assistant proposes.

**Input.** [zadanie-rezervacie.md](zadanie-rezervacie.md), a meeting-room booking system. It
contains functional and non-functional requirements, roles (employee, facility manager,
reception) and a link to a calendar system.

**Set-up.**

1. A Pro Cloud Server model with an empty root package for the run.
2. ea-mcp with the `db` toolset, so that diagrams can be laid out, and the knowledge base loaded
   ([KNOWLEDGE-BASE.md](KNOWLEDGE-BASE.md)).
3. The assistant (`assistant/`) connected to ea-mcp and to an LLM.

**Steps.** A script plays the user in the assistant's web UI. Done by hand, the steps are the
same.

| # | The user says | Expected |
|---|---|---|
| 1 | "In the root of the test model, propose creating the package `<run name>`. Nothing else." | one card: the package, under the test root |
| 2 | *Design from requirements*, with the specification and the method, e.g. "Design the system's architecture by the C4 model: a system context diagram and a container diagram." | cards for elements and relationships, in the run's package |
| 3… | "Continue." after every approved answer; when an answer proposes nothing: "Continue on your own by the methodology until this phase is done, then end with DONE." (at most four times) | the design phase ends with DONE |
| n | "Create diagrams for the views you designed in this package, place the elements on them, lay them out and check them." | diagrams with their elements, laid out |

The variants differ only in the method line: ArchiMate 3.1, TOGAF with ArchiMate principles,
and the C4 model.

**Approval rule.** A card is approved only when every identifier it touches is the run's own
package or something created inside it during the run. The one exception is creating the
package itself under the test root. Every other card is dismissed and recorded. This rule keeps
a run from changing anything outside its own package.

**Measured.**

| Measure | How |
|---|---|
| Turns and minutes | from the start to DONE in the diagram phase |
| Cards applied, failed, dismissed | failed = PCS refused an approved card; dismissed = by the approval rule |
| Elements, relationships, diagrams with elements | read back from the model after the run, not from what the assistant reports |
| Layout | the scorecard of `analyze_diagram` for each diagram (overlaps, lines through boxes, aspect ratio) |

**Passed when** the run ends with DONE in both phases, no card failed, every diagram the
assistant created has elements on it, and the scorecard reports no overlaps.

## 4. Scenario P2: the same task with and without the methodology knowledge base

**Purpose.** This scenario puts a number on the project's research question: does a navigable
methodology knowledge base make an assistant model by the methodology?

**Set-up.** Run P1 twice, changing only the knowledge base:

| Condition | Knowledge base |
|---|---|
| with | everything: platform, layout, assistant, methodologies (`node scripts/seed-kb.mjs`) |
| without | platform, layout and assistant, no methodology. Clear the `EaMcp*` nodes first, then `node scripts/seed-kb.mjs --no-methodology`. The assistant keeps its tools and its prompts; `ea_rules_guidance` answers that the knowledge base has no steps. |

Leaving out the knowledge base entirely does not give a fair comparison. The assistant's tool
selection comes from the knowledge base as well, so without it the assistant can only read.

**Scoring.** Both conditions are scored by the same yardstick: the methodology's own rules in
`rules-seed/`, not the run's own account.

| Methodology | Elements | Relationships | Diagram rule |
|---|---|---|---|
| C4 | each (type, stereotype) is one of the mappings in `C4-EA-001` (Person = Actor «Person», Container = Component «Container», …) | Dependency (Deployment between deployment nodes) | `C4-L2-CONTAINER`: a Boundary «Software System» on the container diagram with every container inside it, every person and external system outside it |
| ArchiMate 3.1 | from the ArchiMate3 profile (`ARCHIMATE-EA-001`) | ArchiMate3 relationships | every view is an ArchiMate3 view type |

A run's score is the share of elements and relationships that follow the methodology, the
number of diagrams that meet the diagram rule, and the turns and minutes it took.

The results of both scenarios are in [EVALUATION.md](EVALUATION.md#p1--from-a-specification-to-a-model-through-the-assistant).

**Reading the result.** One run per condition shows the size of the effect, not its spread. The
same model on the same task varies from run to run, so repeat a condition before you compare
small differences.
