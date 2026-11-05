# Evaluation

> 🇸🇰 Slovenská verzia: [EVALUATION.sk.md](EVALUATION.sk.md)

What was tested, how, and what came out. Unit tests show that the parts of the server do what
they should; they cannot show that an agent using the server produces a correct, readable model
in a real Enterprise Architect repository. That takes live runs, so this document records both.

## Contents

- [Method](#method)
- [Test environment](#test-environment)
- [S1 — Every diagram type, every tool](#s1--every-diagram-type-every-tool)
- [S2 — Integration with a client application](#s2--integration-with-a-client-application)
- [S3 — Layout quality](#s3--layout-quality)
- [S4 — Methodology knowledge base](#s4--methodology-knowledge-base)
- [S5 — Several users on one server](#s5--several-users-on-one-server)
- [P1 — From a specification to a model, through the assistant](#p1--from-a-specification-to-a-model-through-the-assistant)
- [P2 — With and without the methodology knowledge base](#p2--with-and-without-the-methodology-knowledge-base)
- [Unit tests](#unit-tests)
- [Known limitations](#known-limitations)
- [Planned scenarios](#planned-scenarios)

---

## Method

Every result below is one of three kinds, and the tables say which:

| Kind | What it means |
|---|---|
| **unit** | Automated test, runs in CI without a database or a PCS (`npm test`). |
| **live** | Measured against a running Pro Cloud Server and its SQL Server repository through the MCP tools — the return value *and* the rows the call left in the database. |
| **visual** | A modeller opened the result in the Enterprise Architect client and confirmed it looks right. A diagram whose rows are correct can still render wrongly (a missing profile shape, a line attached to the wrong box), so this is a separate check, not a formality. |

A defect found in a live run is fixed, covered by a unit test where the behaviour can be
reproduced without a server, and then re-verified live. "Verified" in this document always means
measured, not inferred from the code.

## Test environment

| | |
|---|---|
| Pro Cloud Server | 6.1.165.3040 and 6.1.168.3080, Enterprise licence, OSLC enabled |
| Repository | Microsoft SQL Server |
| MDG technologies in the model | ArchiMate 3, BPMN 2.0, SysML 1.4, GML, plus EA's built-in requirement and StrategyMap profiles |
| Server runtime | Bun in the Debian image from `Dockerfile`, and Node 22 for development |
| Knowledge base | Neo4j 5.26 (local `docker compose`) |
| Assistant (P1, P2) | `assistant/` with a large general-purpose LLM behind an OpenAI-compatible gateway (LiteLLM) |
| Test data | A dedicated test root in a shared reference model; one package per scenario. No production content was modified. |

---

## S1 — Every diagram type, every tool

**Goal.** Exercise every tool against a live server and build one diagram of every type, so that
no tool ships having only ever been called by its unit test.

**Setup.** One root package with 16 sub-packages, one diagram each: every one of the 15 diagram
types OSLC accepts, plus an ArchiMate layered view.

| # | Diagram type | Content | # | Diagram type | Content |
|---|---|---|---|---|---|
| 01 | Logical (class) | data model, 5 elements | 09 | Analysis | BPMN process with pool and lanes, nested under its process element |
| 02 | Object | instances, 3 | 10 | Sequence | 4 lifelines |
| 03 | Component | application architecture, 5 | 11 | Collaboration | communication, 3 |
| 04 | Deployment | 3 | 12 | InteractionOverview | 5 |
| 05 | Package | package nesting and dependencies | 13 | Statechart | life cycle, 6 states |
| 06 | CompositeStructure | 1 part-whole structure | 14 | Timing | 2 |
| 07 | Use Case | 8 actors and use cases | 15 | Custom | requirements, 3 |
| 08 | Activity | 11 actions and flows | 16 | Logical | ArchiMate layered view, 5 elements |

Elements were given attributes, operations and parameters, tagged values, tests, discussions and
replies, resource allocations, maintenance and project-management items; every diagram was laid
out with `auto_layout_diagram`.

**Result.** All tools were called successfully against the live server and every diagram was
confirmed visually. The run found **18 defects (F1–F18) that unit tests had not caught**; all
were fixed and re-verified live. The final round:

| Defect found live | Fix | Verified |
|---|---|---|
| Creating a discussion or reply returned HTTP 400 | The author goes in `dcterms:creator` as a `foaf:Person`, not in `ss:creator` | live |
| A package that geometrically sat inside another was nested into it although the two were only related by import / merge / access / use | Those relationships no longer imply containment | live, visual |
| Write tools failed after a server restart with "Missing useridentifier token" until `ea_login` was called | Write tools log in on their own (`ensureToken`) | live (reply created without `ea_login` → 201) |
| Feature lists included a row for the collection itself; resource allocations disappeared during de-duplication | The collection row is dropped; allocations get a composite identifier; tagged values, allocations, tests, changes and risks carry their scalar `fields` (`value`, `role` …) | live |
| `ea_build_webea_link` returned nothing when the model was not published to WebEA | It now returns the `reason` | live |
| An empty container kept its old frame after nesting was removed | Both the flat and the ELK path drop it | live, visual |
| Step lookup in the knowledge base failed on Slovak diacritics ("funkčné požiadavky") | Both sides are normalised | live |
| Elements of one type in a parent–child hierarchy (requirement → sub-requirements) were placed as unrelated | The hierarchy is used as an invisible edge for placement | live, visual |

## S2 — Integration with a client application

**Goal.** Verify the server as a back end for an application that calls it on behalf of its
users and generates complete diagrams: BPMN processes with pools and lanes, use cases with
scenarios, and elements carrying MDG profile stereotypes. This is the case a desktop add-in
cannot serve, and the one that drove the direct-SQL toolset.

**Setup.** One test package with a BPMN process diagram nested under its process element and a
use-case overview in a sub-package. 16 checks, each verified in the database and then visually.

| Check | Result | Finding |
|---|---|---|
| Profile stereotype (`BPMN2.0::…`, `EAREQ::…`) set at creation over OSLC | ❌ | OSLC accepts it (201) but stores the qualified name as plain text; no MDG binding is created, so EA draws a UML box with a label instead of the profile shape. |
| Same, through `ea_db_set_element_properties` | ✅ | 14 changes in one transaction; EA draws the real BPMN / EAREQ shapes. |
| Element created under an element (`el_…` parent) | ✅ | Nodes under the process, lanes under the pool. `ProvidedInterface`, `RequiredInterface` and `Port` **must** be created under an element — under a package PCS answers 400. |
| Diagram type set at creation | ✅ | `Analysis` and `Use Case` kept as requested. |
| Diagram nested under an element | ✅ | Via `ea_db_set_diagram_properties`. |
| `ea_create_connector` returns the connector's own `con_{GUID}` | ✅ | Two connectors leaving one gateway were told apart. OSLC itself returns the source element's URL. |
| Connector types PCS will not create (`SequenceFlow`, `trace`, `include`, `extend`) | ✅ | Created as a supported type, then retyped in one transaction; EA shows «include», «extend», «trace». |
| Every placed object has a DUID | ✅ | Required for lines to attach to the right shape. |
| Lanes from explicit `membership` and `containerOrder` | ✅ after fix | Steps in the right lanes, lanes in the given order, flow top-down across lanes, 6 lines, 0 overlaps. **Defect:** the pool was ~240 px taller than its lanes → fixed, test added, re-verified: the pool encloses the lanes with exactly 20 px padding. |
| Colours and placing an element from another package | ✅ | DUID preserved, element inserted. |
| `ea_db_draw_diagram_links` | ✅ | 4 lines attached to the right shapes; a second run adds 0 lines and opens 0 transactions. |
| Use-case scenarios | ✅ | The *Scenarios* tab shows the basic path and the alternate path with their steps. |
| Remaining read, move and style checks (4) | ✅ | |

Confirmed visually by a modeller: profile shapes (BPMN, EAREQ, StrategyMap role), the
«SequenceFlow» / «trace» / «include» / «extend» connectors, the scenarios tab, event colours, and
the pool around its lanes.

## S3 — Layout quality

**Goal.** Show that layout is measured, not eyeballed. Every run returns a scorecard computed from
the bounds that were actually written (see [Scorecard](../README.md#scorecard)).

| Diagram | Before | After | Kind |
|---|---|---|---|
| ArchiMate view (rows engine) | Force layout put elements of one layer at four heights | One row per layer, all elements 200×70, frame around the group, **0 overlaps** | live, visual |
| ArchiMate view, link between non-adjacent elements of one layer | Drawn through the neighbour: `linesThroughBoxes` = 2 | Routed through a channel under the row (bend points 8 px apart): **`linesThroughBoxes` = 0** | live, visual |
| Sequence diagram | Lifelines in arbitrary order | Lifelines in the order of their first message (boundary x = 30, control 270, entity 510) | live, visual |
| Business process with lanes | Step 1 placed below step 3 | Steps ordered by the flow across all lanes (x = 75 → 175 → 275 → 361 → 461), lanes of equal height | live, visual |
| Pool with lanes | Pool ~240 px taller than its lanes | Pool encloses the lanes, padding 20 px | live, visual |
| Catalogue without connectors (screens, tests) | One strip, **aspect ratio 15.5** | Wrapped block 2×2, **aspect ratio 1.86** | live, visual |
| Package diagram | OSLC lists no package objects on a diagram, so nothing was laid out | Nesting depth 1, dependency drawn | live, visual |

The hard criterion `overlappingPairs` is enforced, not just reported: a layout with an overlap is
recomputed with wider spacing (1.5×, 2×, 2.5×) before anything is written. In the runs recorded
above it was **0**.

## S4 — Methodology knowledge base

| Check | Before | After | Kind |
|---|---|---|---|
| A step of the public ArchiMate methodology returns only its own rules | 17 rules, including an internal methodology's | 11 rules, none from another methodology | live |
| Removing a methodology leaves nothing behind | Step rules stayed as orphans | 38 rules, **0 orphans**; a rule owned by another methodology is kept | live |
| Two methodologies with the same step key | Second seed silently overwrote the first one's step | Seeder refuses with an error naming both | unit, live |
| Agent prompts in Slovak, keys are English | "potrebujem datovy model" found nothing | Reaches `data_model`; diacritics and stopwords ignored | live |
| Platform branch carries no methodology content | Type names and stereotypes of one organisation in the platform | Platform holds only what PCS accepts (80 element types, generated from the OSLC resource shape) | live |
| A changed layout rule takes effect | Cached layout bypassed the new rule | Cache key includes the rule hash | live |

## S5 — Several users on one server

| Check | Result | Kind |
|---|---|---|
| Two callers with different `X-EA-Model` at the same time do not write into each other's model | ✅ | unit, live (local, Bun) |
| A caller token rejected by PCS is returned as 401, not replaced by the service account | ✅ | unit |
| The same on the Kubernetes deployment | pending | — |

## P1 — From a specification to a model, through the assistant

**Goal.** The assistant turns a written specification into a model that follows a named
methodology. A person only approves or dismisses the changes it proposes. The scenario, its
steps and the approval rule are in [TEST-SCENARIOS.md](TEST-SCENARIOS.md#3-scenario-p1-from-a-specification-to-a-model-through-the-assistant);
the input is [zadanie-rezervacie.md](zadanie-rezervacie.md), a meeting-room booking system.

**Runs.** 27 runs between 2026-10-21 and 2026-11-05: ArchiMate 3.1 (10), TOGAF with ArchiMate
principles (7) and the C4 model (7), and three with no methodology in the knowledge base (P2).
What a run found was fixed and checked by the next one. The table shows the last run
of each method, on the current server and knowledge base. Counts are read back from the model
after the run, not taken from what the assistant reported.

| Method | End | Turns, minutes | Cards applied / failed / dismissed | Elements | Relationships | Diagrams (elements, lines) |
|---|---|---|---|---|---|---|
| ArchiMate 3.1 | DONE in both phases | 8, 38.4 | 129 / 0 / 0 | 40 | 65 | 3: motivation (20, 11), layered (14, 14), application cooperation (16, 30) |
| TOGAF with ArchiMate principles | DONE in both phases | 9, 13.2 | 68 / 1 / 0 | 27 | 34 | 1: application architecture (26, 34) |
| C4 model | DONE in both phases | 17, 14.9 | 39 / 0 / 15 | 9 | 10 | 2: system context (5, 4), containers (8, 6) |

The failed TOGAF card was a layout given the model's name instead of a diagram identifier; the
tool now refuses that before the card is shown. The 15 dismissed C4 cards used identifiers the
assistant had not read; the approval rule dismissed them and the next answer used the real ones.

**What the runs found and what changed.**

| Found in a run | Change | Where |
|---|---|---|
| ArchiMate elements created as UML boxes with a text stereotype | A profile type creates the real MDG element, relationship or view | server |
| `ea_create_connector` sent a direction PCS refuses | The schema offers only the directions PCS declares | server |
| A proposal with an identifier the assistant made up | Refused at once, before a card is shown | assistant |
| The same creation proposed twice in one answer | One answer proposes each change once | assistant |
| 50 layouts tried in two answers | One layout per diagram per answer, judged from `analyze_diagram` | knowledge base |
| Guidance asked once, for the overview only, so the container step was missed | Guidance is asked again at each step | knowledge base |
| The C4 context step offered a boundary and associations | It offers people, systems and dependencies only | knowledge base |
| A C4 diagram laid out as ArchiMate rows | The ArchiMate rule also needs ArchiMate elements on the diagram | knowledge base |
| The boundary's name ran over the first container | A frame is as wide as its name needs | knowledge base, layout |
| A stereotype and name that do not fit their box | A kept box grows until they fit | layout |
| Several lines meeting one side of a box at one point | Their ends are spread along the side | layout |
| The assistant raised node spacing to move a label | The prompt says spacing moves boxes, not labels | knowledge base |

## P2 — With and without the methodology knowledge base

**Goal.** Put a number on the project's research question: does a navigable methodology
knowledge base make an assistant model by the methodology? Set-up and scoring are in
[TEST-SCENARIOS.md](TEST-SCENARIOS.md#4-scenario-p2-the-same-task-with-and-without-the-methodology-knowledge-base).
"Without" keeps the platform, layout and assistant parts of the knowledge base and removes only
the methodologies, so the assistant has the same tools and prompts in both conditions.

**Scoring.** Both conditions are measured by the methodology's own rules in `rules-seed/`: for
C4 the mapping `C4-EA-001` and the container rule `C4-L2-CONTAINER`, for ArchiMate the ArchiMate3
profile (`ARCHIMATE-EA-001`). A view counts as an ArchiMate view when its profile type is
ArchiMate3. EA keeps such a view's `Diagram_Type` at "Logical" and records the profile type in
the diagram's `StyleEx`.

| Method | Knowledge base | End | Turns, minutes | Elements by the method | Relationships by the method | Diagrams by the rule |
|---|---|---|---|---|---|---|
| C4 model | with | DONE | 17, 14.9 | **9 / 9** | **10 / 10** | **1 / 1** container diagram |
| C4 model | without | DONE | 22, 24.6 | 0 / 22 | 0 / 26 | 0 / 1 |
| ArchiMate 3.1 | with | DONE | 8, 38.4 | **40 / 40** | **65 / 65** | **3 / 3** ArchiMate views |
| ArchiMate 3.1 | without | stopped (no answer within 15 min) | 7, 76.3 | 55 / 55 | 0 / 44 | 0 / 3 |

**Without the knowledge base**, the C4 run made every element an Object with a stereotype of its
own («Person», «Container», «Database Container», «External System»), every relationship an
Association, and a container diagram without the system boundary. The ArchiMate run got the
elements right, because the ArchiMate3 profile is in the platform catalogue and the tool schemas
offer it with no methodology at all. It did not reach the relationships (35 Dependency,
9 Association) or the views (three plain Logical diagrams). It also took twice as long and ended
on a timeout.

**With the knowledge base**, both runs modelled by the method throughout. In C4: people and
containers by the mapping, Dependency only, and the boundary around the containers with the
people and the external system outside. In ArchiMate: elements, relationships (Serving,
Realization, Access, Assignment, Association) and views through the profile.

| C4 container diagram, with the knowledge base | without |
|---|---|
| ![C4 containers with the knowledge base](img/p2-c4-containers-with-kb.png) | ![C4 containers without the knowledge base](img/p2-c4-containers-without-kb.png) |

| ArchiMate layered view, with the knowledge base | without |
|---|---|
| ![ArchiMate layered view with the knowledge base](img/p2-archimate-layered-with-kb.png) | ![ArchiMate layered view without the knowledge base](img/p2-archimate-layered-without-kb.png) |

The pictures are the server's own schematic preview (`ea_db_render_diagram`), drawn from the
geometry in the repository.

**What the score does not measure.** It checks that a relationship is an ArchiMate relationship,
not that the metamodel allows it between those two element types. The TOGAF run, for example,
has Realization from application components to data objects, where ArchiMate uses Access. It
does not judge whether the model covers the specification. And it is one run per condition: it
shows the size of the effect, not its spread.

---

## Unit tests

`npm test`: **392 tests in 106 suites** for the server, and `uv run pytest` in `assistant/api`:
**72 tests** for the assistant's API. All pass with no database, PCS or LLM, and CI runs both on
every push. What each area covers is in [TEST-SCENARIOS.md](TEST-SCENARIOS.md#1-unit-tests).

## Known limitations

- **ArchiMate shapes need the DB toolset.** Over OSLC alone, elements are drawn as UML boxes with a
  stereotype label (see S2).
- **ArchiMate relationship derivation** (ArchiMate 3.1, Appendix B) is not in the knowledge base;
  relationships follow the aspects, anything outside them falls back to Association.
- **Horizontal lanes** are not ordered by the flow; vertical lanes are.
- **Old `t_diagramlinks` rows** are not removed when a layout is recomputed.
- **Most element types have no methodology guidance** in the example methodology; the ArchiMate methodology covers its own catalogue.
- **`preserveElementSizes`** cannot tell sizes set by a person from sizes written by an earlier run.
- **Links across an intermediate layer** (Business → Technology over Application) are drawn straight; the channel is used only within a row.
- **Dense views** (30 relationships on 16 elements in P1's application cooperation view) still
  have lines crossing a row of boxes.
- **Line ends are spread along the top and bottom sides only.** Lines meeting the left or right
  side of a box still end at one point.

## Planned scenarios

| # | Scenario | What it would measure |
|---|---|---|
| P2 | Repeats of each condition, and TOGAF without the knowledge base | the spread of the P2 effect, not only its size |
| P3 | Upgrade to Pro Cloud Server 6.5 | OSLC API changes, tool regressions (PCS 6.5 changes authentication and does not start existing HTTP ports after an upgrade) |
| P4 | S5 on the Kubernetes deployment | isolation under real concurrency |
