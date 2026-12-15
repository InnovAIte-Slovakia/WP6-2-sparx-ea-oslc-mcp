/**
 * Neo4j-backed rules store — the methodology knowledge base.
 *
 * Same contract as the Mongo and file providers (RulesProvider), so the layout path and
 * the ea_rules_* tools work against it unchanged. What Neo4j adds over a document store
 * is the part a flat collection cannot express: the methodology is a navigable structure,
 * not a bag of rules — one root, branching into workflows, steps, and the element and
 * connector catalogues each step may draw on.
 *
 * That is what overview() and step() walk, and why an agent can ask for the step it is on
 * and get that step's closure instead of the whole methodology.
 *
 * The graph shape and the reasoning behind it live in graph-schema.ts — a single place, so
 * the Cypher here and the seed data cannot drift apart.
 *
 * rule_data is stored as a JSON string: Neo4j properties are scalars or arrays of
 * scalars, and LayoutRuleData is a nested object. Parsing happens on read, so callers
 * still get the same RuleDoc shape as from Mongo.
 *
 * Refresh is TTL-based. Neo4j has no change-stream equivalent the driver can subscribe
 * to, so unlike the Mongo provider there is no instant-invalidation path — an edit made
 * directly in the browser shows up within EA_RULES_TTL_MS. Writes through upsert() and
 * remove() drop the snapshot immediately, so a rule changed *through this server* is
 * visible at once.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import neo4j, { Driver, type ManagedTransaction } from "neo4j-driver";
import { PlatformFacts, RuleDoc, RulesProvider } from "./types.js";
import type { OslcApiSnapshot } from "../oslc-api.js";
import {
  AlongsideStep,
  AssistantPackSeed,
  LayoutPackSeed,
  PlatformSeed,
  SeedCounts,
  ConnectorTypeSeed,
  DiagramTypeSeed,
  ElementTypeSeed,
  LayoutProfileSeed,
  MethodologyOverview,
  MethodologySeed,
  StepGuidance,
} from "./graph-schema.js";

/**
 * Cypher returns every requested key, absent ones as null. Passing those straight out
 * would give the agent `{stereotype: null, notes: null}` on every element — noise that
 * reads as "explicitly none" rather than "not specified".
 */
/** An OSLC property node back as the snapshot has it: nulls dropped, the value sets un-JSON'd. */
function storedProperty(stored: Record<string, unknown>): OslcApiSnapshot["shapes"][string]["properties"][number] {
  const { allowedValueSets, maxSize, ...rest } = stripNulls(stored) as Record<string, unknown>;
  return {
    ...(maxSize !== undefined ? { maxSize: asNumber(maxSize) } : {}),
    ...(rest as unknown as OslcApiSnapshot["shapes"][string]["properties"][number]),
    ...(typeof allowedValueSets === "string" ? { allowedValueSets: JSON.parse(allowedValueSets) } : {}),
  };
}

function stripNulls<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;
}

/**
 * Key of the single root node every ea-mcp-owned node hangs beneath. Fixed, not
 * configurable: it is an identity, and a deployment that changed it would orphan
 * everything the previous one wrote.
 */
export const EA_MCP_ROOT_KEY = "ea_mcp";

export interface Neo4jRulesOptions {
  uri: string;
  username: string;
  password: string;
  /** Neo4j database name. Community edition only serves "neo4j". */
  database: string;
  /** Snapshot TTL — how stale a rule edited directly in Neo4j may be. */
  ttlMs: number;
  /** Where the offline snapshot lives. */
  cachePath: string;
  onLog?: (level: "info" | "warn", msg: string, extra?: Record<string, unknown>) => void;
}

/** Node properties as Neo4j returns them, before rule_data is parsed back. */
interface StoredRow {
  rule_code: string;
  rule_name: string;
  rule_category: string;
  rule_description?: string;
  rule_data?: string;
  version?: string;
  priority?: string;
  is_active?: boolean;
  updated_at?: string;
}

/** "požiadavky" → "poziadavky": step matching compares both sides in this form. */
export function stripDiacritics(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function parseRuleData(raw: string | undefined): unknown {
  if (raw === undefined || raw === null || raw === "") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    // A hand-edited rule with malformed JSON must not take down every read — surface the
    // raw text and let the caller see what is wrong.
    return raw;
  }
}

function toRuleDoc(row: StoredRow): RuleDoc {
  const doc: RuleDoc = {
    rule_code: row.rule_code,
    rule_name: row.rule_name,
    rule_category: row.rule_category,
  };
  if (row.rule_description != null) doc.rule_description = row.rule_description;
  const data = parseRuleData(row.rule_data);
  if (data !== undefined) doc.rule_data = data;
  if (row.version != null) doc.version = row.version;
  if (row.priority != null) doc.priority = row.priority;
  if (row.is_active != null) doc.is_active = row.is_active;
  if (row.updated_at != null) doc.updated_at = row.updated_at;
  return doc;
}

/** Neo4j returns 64-bit ints as {low, high} objects unless the driver is told otherwise. */
function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (value && typeof (value as { toNumber?: () => number }).toNumber === "function") {
    return (value as { toNumber: () => number }).toNumber();
  }
  return 0;
}

export class Neo4jRulesProvider implements RulesProvider {
  readonly backend = "neo4j" as const;

  private readonly opts: Neo4jRulesOptions;
  private driver: Driver | null = null;
  private snapshot: RuleDoc[] | null = null;
  private loadedAt = 0;
  private inflight: Promise<RuleDoc[]> | null = null;
  /** Schema setup is idempotent but pointless to repeat on every write. */
  private constraintsEnsured = false;

  constructor(opts: Neo4jRulesOptions) {
    this.opts = opts;
  }

  private log(level: "info" | "warn", msg: string, extra?: Record<string, unknown>) {
    this.opts.onLog?.(level, msg, extra);
  }

  /**
   * In a cluster an idle pooled connection can be dropped on the way without either end being
   * told (a connection-tracking timeout); the next query on it failed with "Connection was closed
   * by server" and the rules fell back to the offline snapshot. So a connection idle for more than
   * 30 s is checked before it is handed out, none lives longer than 15 minutes, and every query
   * runs in a managed transaction, which the driver retries on such a retriable error — for 5 s.
   */
  private getDriver(): Driver {
    this.driver ??= neo4j.driver(
      this.opts.uri,
      neo4j.auth.basic(this.opts.username, this.opts.password),
      {
        connectionAcquisitionTimeout: 10_000,
        maxConnectionPoolSize: 20,
        connectionLivenessCheckTimeout: 30_000,
        maxConnectionLifetime: 15 * 60_000,
        // The driver's default retries a failed transaction for 30 s; with Neo4j down that kept
        // the start-up and every guidance call waiting before the offline snapshot took over.
        maxTransactionRetryTime: 5_000,
      }
    );
    return this.driver;
  }

  private async run<T = StoredRow>(
    cypher: string,
    params: Record<string, unknown>,
    mode: "READ" | "WRITE" = "READ"
  ): Promise<T[]> {
    const session = this.getDriver().session({
      database: this.opts.database,
      defaultAccessMode: mode === "READ" ? neo4j.session.READ : neo4j.session.WRITE,
    });
    try {
      // Every statement here is idempotent (MATCH, MERGE, IF NOT EXISTS), so a retry is safe.
      const work = (tx: ManagedTransaction) => tx.run(cypher, params);
      const result = mode === "READ" ? await session.executeRead(work) : await session.executeWrite(work);
      return result.records.map(r => r.toObject() as T);
    } finally {
      await session.close();
    }
  }

  /**
   * Uniqueness on rule_code — the store's only real invariant, and what makes the MERGE
   * in upsert() safe under concurrent writes.
   */
  private async ensureConstraints(): Promise<void> {
    if (this.constraintsEnsured) return;
    await this.run(
      "CREATE CONSTRAINT ea_rule_code IF NOT EXISTS FOR (r:EaMcpRule) REQUIRE r.rule_code IS UNIQUE",
      {}, "WRITE"
    );
    await this.run(
      "CREATE CONSTRAINT ea_root_key IF NOT EXISTS FOR (n:EaMcpRoot) REQUIRE n.key IS UNIQUE",
      {}, "WRITE"
    );
    this.constraintsEnsured = true;
  }

  private async writeCache(rules: RuleDoc[]): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.opts.cachePath), { recursive: true });
      await fs.writeFile(this.opts.cachePath, JSON.stringify(rules), "utf8");
    } catch {
      // Cache is an optimisation; failing to persist it must not fail the read.
    }
  }

  private async readCache(): Promise<RuleDoc[] | null> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.opts.cachePath, "utf8"));
      return Array.isArray(parsed) ? (parsed as RuleDoc[]) : null;
    } catch {
      return null;
    }
  }

  private fresh(): boolean {
    return !!this.snapshot && Date.now() - this.loadedAt < this.opts.ttlMs;
  }

  private async load(): Promise<RuleDoc[]> {
    if (this.fresh()) return this.snapshot!;
    // Collapse concurrent misses into a single round trip.
    this.inflight ??= this.loadOnce().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async loadOnce(): Promise<RuleDoc[]> {
    try {
      const rows = await this.run<StoredRow>(
        `MATCH (r:EaMcpRule)
         RETURN r.rule_code AS rule_code, r.rule_name AS rule_name,
                r.rule_category AS rule_category, r.rule_description AS rule_description,
                r.rule_data AS rule_data, r.version AS version, r.priority AS priority,
                r.is_active AS is_active, r.updated_at AS updated_at`,
        {}
      );
      const rules = rows.map(toRuleDoc);
      this.snapshot = rules;
      this.loadedAt = Date.now();
      // Awaited rather than fire-and-forget: an un-awaited write loses the newest revision
      // if the process exits right after a refresh.
      await this.writeCache(rules);
      return rules;
    } catch (err) {
      const cached = await this.readCache();
      if (cached) {
        this.log("warn", "Neo4j unreachable — serving rules from offline snapshot", { err: String(err) });
        this.snapshot = cached;
        this.loadedAt = Date.now();
        return cached;
      }
      throw new Error(
        `Rules store unreachable and no offline snapshot at ${this.opts.cachePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async list(category?: string): Promise<RuleDoc[]> {
    const all = await this.load();
    return all.filter(r => r.is_active !== false && (!category || r.rule_category === category));
  }

  async get(ruleCode: string): Promise<RuleDoc | null> {
    const all = await this.load();
    return all.find(r => r.rule_code === ruleCode) ?? null;
  }

  /**
   * The OSLC snapshot as seeded (seedOslcApi), put back together, and the connector types the
   * platform catalogue marks as not creatable. Null when no snapshot has been seeded.
   */
  async platformFacts(): Promise<PlatformFacts | null> {
    const [api] = await this.run<{ product: string; version: string | null; model: string | null; repository: string | null }>(
      `MATCH (:EaMcpPlatform)-[:HAS_OSLC_API]->(api:EaMcpOslcApi)
       RETURN api.product AS product, api.version AS version, api.model AS model, api.repository AS repository LIMIT 1`, {});
    if (!api) return null;
    const shapes = await this.run<{ key: string; title: string | null; describes: string | null; properties: Record<string, unknown>[] }>(
      `MATCH (:EaMcpPlatform)-[:HAS_OSLC_API]->(:EaMcpOslcApi)-[:HAS_SHAPE]->(s:EaMcpOslcShape)
       OPTIONAL MATCH (s)-[:HAS_PROPERTY]->(p:EaMcpOslcProperty)
       RETURN s.key AS key, s.title AS title, s.describes AS describes, collect(properties(p)) AS properties`, {});
    const capabilities = await this.run<{ kind: "creation" | "query"; title: string; path: string; shapes: string[] }>(
      `MATCH (:EaMcpPlatform)-[:HAS_OSLC_API]->(:EaMcpOslcApi)-[:HAS_CAPABILITY]->(c:EaMcpOslcCapability)
       OPTIONAL MATCH (c)-[:USES_SHAPE]->(s:EaMcpOslcShape)
       RETURN c.kind AS kind, c.title AS title, c.path AS path, collect(s.key) AS shapes`, {});
    const uncreatable = await this.run<{ eaType: string }>(
      `MATCH (:EaMcpPlatform)-[:HAS_CONNECTOR_TYPE]->(c:EaMcpConnectorType)
       WHERE c.creatable = false AND c.eaType IS NOT NULL RETURN DISTINCT c.eaType AS eaType`, {});
    return {
      oslcApi: {
        product: api.product,
        ...(api.version ? { version: api.version } : {}),
        ...(api.model ? { model: api.model } : {}),
        ...(api.repository ? { repository: api.repository } : {}),
        capabilities,
        shapes: Object.fromEntries(shapes.map(s => [s.key, {
          name: s.key,
          ...(s.title ? { title: s.title } : {}),
          ...(s.describes ? { describes: s.describes } : {}),
          properties: s.properties.map(storedProperty),
        }])),
      },
      uncreatableConnectorTypes: uncreatable.map(c => c.eaType),
    };
  }

  async categories(): Promise<string[]> {
    const all = await this.list();
    return [...new Set(all.map(r => r.rule_category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  // ── Graph navigation ───────────────────────────────────────────────────────
  // The reason this backend is a graph rather than a collection. See graph-schema.ts
  // for the shape and the reasoning; the contract here is that NEITHER call returns the
  // whole methodology — overview() is names only, step() is one step's closure.

  /**
   * Where to start: the root node, its workflows, and the step names in each. No rule
   * bodies, no element or connector detail — just enough for an agent to pick the step
   * it is actually on and ask for that.
   */
  async overview(): Promise<MethodologyOverview> {
    const [rootRows, workflowRows, principleRows] = await Promise.all([
      this.run<{ key: string; name: string; version?: string; source?: string; standards?: string[]; classification?: string }>(
        // Plural: an instance can carry several methodologies, or none at all.
        `MATCH (:EaMcpRoot)-[:HAS_METHODOLOGY]->(m:EaMcpMethodology)
         RETURN m.key AS key, m.name AS name, m.version AS version,
                m.source AS source, m.standards AS standards,
                m.classification AS classification
         ORDER BY m.key`, {}
      ),
      this.run<{ key: string; name: string; description?: string; firstStep?: string; steps: unknown[] }>(
        `MATCH (m:EaMcpMethodology)-[:HAS_WORKFLOW]->(w:EaMcpWorkflow)
         OPTIONAL MATCH (w)-[:FIRST_STEP]->(first:EaMcpStep)
         OPTIONAL MATCH (w)-[:HAS_STEP]->(s:EaMcpStep)
         WITH w, first, s ORDER BY s.order
         RETURN w.key AS key, w.name AS name, w.description AS description,
                first.key AS firstStep,
                collect(CASE WHEN s IS NULL THEN NULL ELSE
                  {key: s.key, name: s.name, order: s.order, goal: s.goal} END) AS steps
         ORDER BY w.key`, {}
      ),
      this.run<{ rule_code: string; rule_name: string }>(
        // Platform quirks and layout policy bind as hard as any methodology principle, and
        // on an instance shipped WITHOUT a methodology they are the only rules there are.
        // A methodology's principles only — not every rule it owns, or the map would list
        // each step's local rules and stop being a map.
        `MATCH (owner)-[rel:DEFINES|HAS_PRINCIPLE]->(r:EaMcpRule)
         WHERE ((owner:EaMcpMethodology AND type(rel) = 'HAS_PRINCIPLE')
                OR ((owner:EaMcpPlatform OR owner:EaMcpLayoutPack) AND type(rel) = 'DEFINES'))
           AND coalesce(r.is_active, true)
         RETURN DISTINCT r.rule_code AS rule_code, r.rule_name AS rule_name
         ORDER BY r.rule_code`, {}
      ),
    ]);

    const methodologies = rootRows.map(m => ({
      key: m.key, name: m.name,
      ...(m.version ? { version: m.version } : {}),
      ...(m.source ? { source: m.source } : {}),
      ...(m.standards ? { standards: m.standards } : {}),
      ...(m.classification ? { classification: m.classification } : {}),
    }));
    return {
      methodologies,
      // Kept for callers that expect a single methodology; null on an instance published
      // without one, which is a normal state rather than a fault.
      methodology: methodologies[0] ?? null,
      workflows: workflowRows.map(w => ({
        key: w.key,
        name: w.name,
        ...(w.description ? { description: w.description } : {}),
        ...(w.firstStep ? { firstStep: w.firstStep } : {}),
        steps: (w.steps ?? [])
          .filter(Boolean)
          .map(s => {
            const step = s as { key: string; name: string; order: unknown; goal: string };
            return { key: step.key, name: step.name, order: asNumber(step.order), goal: step.goal };
          }),
      })),
      principles: principleRows,
      ...(methodologies.length === 0
        ? {
            note:
              "No methodology is configured on this instance — platform facts and layout rules still " +
              "apply, and the principles listed here are those. Model by the conventions already " +
              "present in the target model and say that no methodology was consulted.",
          }
        : {}),
    };
  }

  /**
   * One step's closure: its goal, the rules governing it (plus their :REQUIRES
   * prerequisites and the always-binding principles), the element and connector types it
   * may use, the diagram it produces, and the KEY of the next step.
   *
   * Matching is forgiving in both directions — "sequence" finds `sequence_diagram`, and
   * "build me a sequence diagram" finds it too — because the agent is passing a phrase
   * from a user prompt, not a key it looked up.
   *
   * Connectors carry their fallback resolved inline: a methodology that says "use
   * Realization" against a PCS that rejects `Realization` is worse than useless, so the
   * creatable form travels with the rule that names it.
   */
  /**
   * The methodology a step belongs to, and the steps of other methodologies on its layers, best
   * first, at most `perMethodology` from each. `methodologies` names the others; null means the
   * ones the step's own methodology is applied with by default (MethodologySeed.alongside).
   */
  async alongside(stepKey: string, methodologies: string[] | null, perMethodology = 2): Promise<{
    methodology: string | null; steps: AlongsideStep[];
  }> {
    const [own] = await this.run<{ methodology: string; defaults: string[] | null }>(
      `MATCH (:EaMcpStep {key: $stepKey})<-[:HAS_STEP]-(:EaMcpWorkflow)<-[:HAS_WORKFLOW]-(m:EaMcpMethodology)
       RETURN m.key AS methodology, m.alongside AS defaults LIMIT 1`, { stepKey });
    const keys = (methodologies ?? own?.defaults ?? []).filter(k => k !== own?.methodology);
    if (keys.length === 0) return { methodology: own?.methodology ?? null, steps: [] };
    const rows = await this.run<AlongsideStep & { rank: unknown; total: unknown }>(
      `MATCH (s:EaMcpStep {key: $stepKey})
       CALL (s) {
         MATCH (s)-[r:PAIRS_WITH]->(o:EaMcpStep)
         RETURN o, r.rank AS rank
         UNION
         MATCH (s)-[:IN_LAYER]->(:EaMcpLayer)<-[:IN_LAYER]-(o:EaMcpStep)
         WHERE NOT EXISTS { (s)-[:PAIRS_WITH]->(o) }
         RETURN o, 1000000 AS rank
       }
       MATCH (o)<-[:HAS_STEP]-(:EaMcpWorkflow)<-[:HAS_WORKFLOW]-(m:EaMcpMethodology)
       WHERE m.key IN $keys AND o <> s
       OPTIONAL MATCH (s)-[:IN_LAYER]->(l:EaMcpLayer)<-[:IN_LAYER]-(o)
       WITH m, o, rank, collect(DISTINCT l.name) AS shared
       OPTIONAL MATCH (o)-[:IN_LAYER]->(ol:EaMcpLayer)
       WITH m, o, rank, shared, count(ol) AS total
       RETURN m.key AS methodology, o.key AS step, o.name AS name, shared AS sharedLayers, rank, total
       ORDER BY rank ASC, size(shared) DESC, total ASC, o.order ASC`,
      { stepKey, keys });
    // The pairings the methodology names come first, in its order. Then the layer match: most
    // layers in common, then the most focused step — an application step pairs with the
    // application view before the layered view that also touches the application.
    const taken = new Map<string, number>();
    const steps = rows.filter(r => {
      const n = taken.get(r.methodology) ?? 0;
      taken.set(r.methodology, n + 1);
      return n < perMethodology;
    }).map(({ total: _total, rank: _rank, ...step }) => step);
    return { methodology: own?.methodology ?? null, steps };
  }

  async step(phrase: string, methodology?: string): Promise<StepGuidance> {
    // The phrase comes out of a user prompt, so it arrives as prose — "spravit sequence
    // diagram z use case", not "sequence_diagram". Matching on raw CONTAINS misses that
    // entirely (underscore vs space), so both sides are normalised to spaced lowercase
    // and, failing a substring hit, scored on how many of the step's own key words the
    // phrase mentions. Content words only: "diagram" and "model" appear in nearly every
    // step name and would make any phrase match everything.
    // Diacritics are dropped too: aliases are authored plain ("poziadavky"), while a
    // Slovak prompt arrives as "požiadavky" and matched nothing — measured live.
    const norm = (s: string) => stripDiacritics(s).toLowerCase().replace(/[_\-/]+/g, " ").replace(/\s+/g, " ").trim();
    const GENERIC = new Set(["diagram", "model", "architecture", "and", "the"]);
    const phraseNorm = norm(phrase);
    const phraseTokens = phraseNorm.split(" ").filter(t => t.length > 2);

    const stepRows = await this.run<{
      key: string; name: string; order: unknown; goal: string; workflow?: string; methodology?: string; score: unknown;
    }>(
      // Scoped to one methodology when the caller names it: "application architecture" is a
      // step of several, and the user's "by ADM" decides which one is meant.
      `MATCH (s:EaMcpStep)
       WHERE $methodology IS NULL
          OR EXISTS { (:EaMcpMethodology {key: $methodology})-[:HAS_WORKFLOW]->(:EaMcpWorkflow)-[:HAS_STEP]->(s) }
       WITH s,
            replace(replace(toLower(s.key), '_', ' '), '-', ' ') AS keyNorm,
            replace(replace(toLower(s.name), '/', ' '), '-', ' ') AS nameNorm
       WITH s, keyNorm, nameNorm,
            // Distinctive words of this step, generic ones removed.
            [w IN split(keyNorm, ' ') WHERE size(w) > 2 AND NOT w IN $generic] AS keyWords,
            [a IN coalesce(s.aliases, []) | replace(replace(toLower(a), '_', ' '), '-', ' ')] AS aliasNorms
       WITH s, keyNorm, nameNorm, keyWords, aliasNorms,
            CASE
              WHEN keyNorm = $phraseNorm THEN 1000
              WHEN $phraseNorm CONTAINS keyNorm THEN 500
              WHEN keyNorm CONTAINS $phraseNorm THEN 400
              // An alias is an author-declared synonym, so it outranks a fuzzy name hit.
              WHEN any(a IN aliasNorms WHERE $phraseNorm CONTAINS a OR a = $phraseNorm) THEN 350
              WHEN $phraseNorm CONTAINS nameNorm THEN 300
              WHEN nameNorm CONTAINS $phraseNorm THEN 200
              ELSE 0
            END AS direct,
            // Every distinctive word of the step key the phrase actually mentions.
            size([w IN keyWords WHERE $phraseNorm CONTAINS w]) AS wordHits,
            size(keyWords) AS wordTotal
       WITH s, direct,
            CASE WHEN wordTotal = 0 THEN 0 ELSE (wordHits * 100) / wordTotal END AS coverage
       // A partial word match only counts when the phrase covers most of the key.
       WITH s, direct + CASE WHEN coverage >= 50 THEN coverage ELSE 0 END AS score
       WHERE score > 0
       OPTIONAL MATCH (m:EaMcpMethodology)-[:HAS_WORKFLOW]->(w:EaMcpWorkflow)-[:HAS_STEP]->(s)
       RETURN s.key AS key, s.name AS name, s.order AS order, s.goal AS goal,
              w.key AS workflow, m.key AS methodology, score AS score
       ORDER BY score DESC, s.order
       LIMIT 1`,
      { phraseNorm, generic: [...GENERIC], phraseTokens, methodology: methodology ?? null }
    );

    const found = stepRows[0];
    if (!found) {
      const all = await this.run<{ key: string }>(
        "MATCH (s:EaMcpStep) RETURN s.key AS key ORDER BY s.order", {}
      );
      return {
        found: false,
        rules: [], elements: [], connectors: [],
        didYouMean: all.map(s => s.key),
        note: all.length
          ? `No step matches "${phrase}". Pass one of didYouMean, or call with no argument for the overview.`
          : "The knowledge base has no steps yet — seed the methodology first.",
      };
    }

    const stepKey = found.key;
    const [ruleRows, elementRows, connectorRows, diagramRows, profileRows, nextRows] = await Promise.all([
      // Step rules + their prerequisites + the principles that actually govern THIS step,
      // each labelled by why it is here so the agent can tell a binding principle from a
      // local detail. Scoping matters twice over: a step must never be handed another
      // methodology's rules (an INTERNAL methodology would leak into a public one), and it
      // must not be handed the six layout profiles it does not use — the point of walking
      // the graph step by step is that each step costs only what it needs.
      this.run<StoredRow & { via: "step" | "requires" | "principle" }>(
        `MATCH (s:EaMcpStep {key: $stepKey})-[:GOVERNED_BY]->(direct:EaMcpRule)
         WHERE coalesce(direct.is_active, true)
         WITH s, collect(DISTINCT direct) AS directs
         CALL (directs) {
           UNWIND directs AS d
           OPTIONAL MATCH (d)-[:REQUIRES]->(dep:EaMcpRule)
           WHERE coalesce(dep.is_active, true) AND NOT dep IN directs
           RETURN collect(DISTINCT dep) AS deps
         }
         CALL (s, directs, deps) {
           // Only the methodology this step belongs to. Another methodology seeded into the
           // same database is a different body of guidance and is none of this step's business.
           MATCH (m:EaMcpMethodology)-[:HAS_WORKFLOW]->(:EaMcpWorkflow)-[:HAS_STEP]->(s)
           MATCH (m)-[:HAS_PRINCIPLE]->(p:EaMcpRule)
           WHERE coalesce(p.is_active, true) AND NOT p IN directs AND NOT p IN deps
           RETURN collect(DISTINCT p) AS mRules
         }
         CALL (directs, deps) {
           // Platform rules are facts about this PCS, not choices, so every step is bound by them.
           MATCH (:EaMcpPlatform)-[:DEFINES]->(p:EaMcpRule)
           WHERE coalesce(p.is_active, true) AND NOT p IN directs AND NOT p IN deps
           RETURN collect(DISTINCT p) AS pRules
         }
         CALL (s, directs, deps) {
           // The profile this step actually lays out with, plus pack-level policy that tunes
           // no single profile (container types, the retry ladder). Not the other profiles.
           MATCH (:EaMcpLayoutPack)-[:DEFINES]->(p:EaMcpRule)
           WHERE coalesce(p.is_active, true) AND NOT p IN directs AND NOT p IN deps
             AND (
               NOT (p)-[:TUNES]->(:EaMcpLayoutProfile)
               OR (p)-[:TUNES]->(:EaMcpLayoutProfile)<-[:LAYOUT_PROFILE]-(s)
             )
           RETURN collect(DISTINCT p) AS lRules
         }
         UNWIND (directs + deps + mRules + pRules + lRules) AS node
         WITH DISTINCT node, directs, deps
         RETURN node.rule_code AS rule_code, node.rule_name AS rule_name,
                node.rule_category AS rule_category, node.rule_description AS rule_description,
                node.rule_data AS rule_data, node.version AS version, node.priority AS priority,
                node.is_active AS is_active, node.updated_at AS updated_at,
                CASE WHEN node IN directs THEN 'step'
                     WHEN node IN deps    THEN 'requires'
                     ELSE 'principle' END AS via
         ORDER BY CASE via WHEN 'step' THEN 0 WHEN 'requires' THEN 1 ELSE 2 END,
                  node.rule_category, node.rule_code`,
        { stepKey }
      ),
      this.run<ElementTypeSeed>(
        `MATCH (:EaMcpStep {key: $stepKey})-[:USES_ELEMENT]->(e:EaMcpElementType)
         OPTIONAL MATCH (e)-[:IN_LAYER]->(l:EaMcpLayer)
         RETURN e.key AS key, e.name AS name, e.eaType AS eaType,
                e.stereotype AS stereotype, l.name AS layer, e.notes AS notes
         ORDER BY e.name`,
        { stepKey }
      ),
      this.run<ConnectorTypeSeed & { useInstead?: ConnectorTypeSeed }>(
        `MATCH (:EaMcpStep {key: $stepKey})-[:USES_CONNECTOR]->(c:EaMcpConnectorType)
         OPTIONAL MATCH (c)-[:FALLS_BACK_TO]->(alt:EaMcpConnectorType)
         RETURN c.key AS key, c.name AS name, c.eaType AS eaType, c.stereotype AS stereotype,
                c.creatable AS creatable, c.meaning AS meaning,
                CASE WHEN alt IS NULL THEN NULL ELSE
                  {key: alt.key, name: alt.name, eaType: alt.eaType, stereotype: alt.stereotype,
                   creatable: alt.creatable, meaning: alt.meaning} END AS useInstead
         ORDER BY c.name`,
        { stepKey }
      ),
      this.run<DiagramTypeSeed>(
        `MATCH (:EaMcpStep {key: $stepKey})-[:PRODUCES]->(d:EaMcpDiagramType)
         RETURN d.key AS key, d.name AS name, d.eaType AS eaType, d.stereotype AS stereotype,
                d.viewpoint AS viewpoint, d.notes AS notes
         LIMIT 1`,
        { stepKey }
      ),
      // The geometry this step's diagram will be laid out under, and which rule tunes it
      // — so the agent can see the spacing it is going to get, and a methodologist can
      // find the number to change.
      this.run<LayoutProfileSeed & { tunedBy?: string }>(
        `MATCH (:EaMcpStep {key: $stepKey})-[:LAYOUT_PROFILE]->(p:EaMcpLayoutProfile)
         OPTIONAL MATCH (r:EaMcpRule)-[:TUNES]->(p)
         WHERE coalesce(r.is_active, true)
         RETURN p.key AS key, p.name AS name, p.engine AS engine, p.notes AS notes,
                r.rule_code AS tunedBy
         LIMIT 1`,
        { stepKey }
      ),
      this.run<{ key: string; name: string; goal: string }>(
        `MATCH (:EaMcpStep {key: $stepKey})-[:NEXT]->(n:EaMcpStep)
         RETURN n.key AS key, n.name AS name, n.goal AS goal
         LIMIT 1`,
        { stepKey }
      ),
    ]);

    const result: StepGuidance = {
      found: true,
      step: {
        key: found.key, name: found.name, order: asNumber(found.order), goal: found.goal,
        ...(found.workflow ? { workflow: found.workflow } : {}),
        ...(found.methodology ? { methodology: found.methodology } : {}),
      },
      rules: ruleRows.map(row => {
        const doc = toRuleDoc(row);
        return {
          rule_code: doc.rule_code,
          rule_name: doc.rule_name,
          rule_category: doc.rule_category,
          ...(doc.rule_description ? { rule_description: doc.rule_description } : {}),
          ...(doc.rule_data !== undefined ? { rule_data: doc.rule_data } : {}),
          ...(doc.priority ? { priority: doc.priority } : {}),
          via: row.via,
        };
      }),
      elements: elementRows.map(e => stripNulls(e) as ElementTypeSeed),
      connectors: connectorRows.map(c => {
        const base = stripNulls(c) as ConnectorTypeSeed & { useInstead?: ConnectorTypeSeed };
        if (base.useInstead) base.useInstead = stripNulls(base.useInstead) as ConnectorTypeSeed;
        return base;
      }),
    };
    if (diagramRows[0]) result.diagram = stripNulls(diagramRows[0]) as DiagramTypeSeed;
    if (profileRows[0]) result.layoutProfile = stripNulls(profileRows[0]) as LayoutProfileSeed & { tunedBy?: string };
    if (nextRows[0]) result.nextStep = nextRows[0];
    return result;
  }

  /**
   * Insert or replace one rule by rule_code, and re-attach its :REQUIRES edges.
   *
   * `rule_data.requires` is read as the edge source when present, so a rule carries its
   * own dependencies inside one document rather than needing separate Cypher. Edges are
   * replaced wholesale, not merged, so dropping a code from the payload drops the edge.
   *
   * A :REQUIRES target that does not exist yet is silently skipped (the MATCH finds
   * nothing), so seeding order does not matter — seedMethodology() writes every rule
   * before linking anything.
   *
   * This writes a rule NODE only. Attaching it to a step is the methodology author's
   * call and belongs to the graph structure, so it happens in seedMethodology().
   */
  async upsert(rule: RuleDoc): Promise<RuleDoc> {
    await this.ensureConstraints();
    const stored: RuleDoc = { ...rule, updated_at: new Date().toISOString() };
    const data = (stored.rule_data ?? {}) as Record<string, unknown>;
    const requires = Array.isArray(data.requires) ? data.requires.map(String) : [];

    await this.run(
      `MERGE (r:EaMcpRule {rule_code: $rule_code})
       SET r.rule_name        = $rule_name,
           r.rule_category    = $rule_category,
           r.rule_description = $rule_description,
           r.rule_data        = $rule_data,
           r.version          = $version,
           r.priority         = $priority,
           r.is_active        = $is_active,
           r.updated_at       = $updated_at
       WITH r
       CALL (r) {
         OPTIONAL MATCH (r)-[old:REQUIRES]->()
         DELETE old
       }
       CALL (r) {
         UNWIND $requires AS depCode
         MATCH (dep:EaMcpRule {rule_code: depCode})
         MERGE (r)-[:REQUIRES]->(dep)
       }
       RETURN r.rule_code AS rule_code`,
      {
        rule_code:        stored.rule_code,
        rule_name:        stored.rule_name,
        rule_category:    stored.rule_category,
        rule_description: stored.rule_description ?? null,
        rule_data:        stored.rule_data === undefined ? null : JSON.stringify(stored.rule_data),
        version:          stored.version ?? null,
        priority:         stored.priority ?? null,
        is_active:        stored.is_active ?? true,
        updated_at:       stored.updated_at,
        requires,
      },
      "WRITE"
    );

    this.snapshot = null;
    return stored;
  }

  /**
   * Replace the platform's OSLC API snapshot. Wholesale, in one transaction: the snapshot is
   * what the server declared, nothing curated hangs off it, and a property the server
   * stopped publishing must not linger as if it were still accepted.
   */
  private async seedOslcApi(platformKey: string, api: OslcApiSnapshot): Promise<{ shapes: number; properties: number }> {
    const shapes = Object.values(api.shapes).map(shape => ({
      key: shape.name,
      title: shape.title ?? null,
      describes: shape.describes ?? null,
      properties: shape.properties.map(p => ({
        key: `${shape.name}.${p.name}`,
        name: p.name,
        occurs: p.occurs ?? null,
        required: p.required,
        readOnly: p.readOnly,
        valueType: p.valueType ?? null,
        maxSize: p.maxSize ?? null,
        description: p.description ?? null,
        valueShape: p.valueShape ?? null,
        range: p.range ?? null,
        allowedValues: p.allowedValues ?? null,
        allowedValuesFrom: p.allowedValuesFrom ?? null,
        // Neo4j cannot store a list of maps; the grouping is kept as JSON for whoever needs it.
        allowedValueSets: p.allowedValueSets ? JSON.stringify(p.allowedValueSets) : null,
      })),
    }));
    const capabilities = api.capabilities.map(c => ({
      key: `${c.kind} ${c.path}`, kind: c.kind, title: c.title, path: c.path, shapes: c.shapes,
    }));

    const session = this.getDriver().session({ database: this.opts.database, defaultAccessMode: neo4j.session.WRITE });
    try {
      await session.executeWrite(async tx => {
        await tx.run(
          `MATCH (:EaMcpPlatform {key: $platformKey})-[:HAS_OSLC_API]->(api:EaMcpOslcApi)
           OPTIONAL MATCH (api)-[:HAS_CAPABILITY|HAS_SHAPE]->(n)
           OPTIONAL MATCH (n)-[:HAS_PROPERTY]->(prop:EaMcpOslcProperty)
           DETACH DELETE prop, n, api`,
          { platformKey }
        );
        await tx.run(
          `MATCH (p:EaMcpPlatform {key: $platformKey})
           CREATE (p)-[:HAS_OSLC_API]->(:EaMcpOslcApi {
             key: $platformKey, product: $product, version: $version, model: $model, repository: $repository
           })`,
          {
            platformKey, product: api.product, version: api.version ?? null,
            model: api.model ?? null, repository: api.repository ?? null,
          }
        );
        await tx.run(
          `MATCH (api:EaMcpOslcApi {key: $platformKey})
           UNWIND $shapes AS s
           CREATE (api)-[:HAS_SHAPE]->(shape:EaMcpOslcShape {key: s.key, name: s.key, title: s.title, describes: s.describes})
           WITH shape, s UNWIND s.properties AS p
           CREATE (shape)-[:HAS_PROPERTY]->(prop:EaMcpOslcProperty)
           SET prop = p`,
          { platformKey, shapes }
        );
        await tx.run(
          `MATCH (api:EaMcpOslcApi {key: $platformKey})-[:HAS_SHAPE]->(:EaMcpOslcShape)-[:HAS_PROPERTY]->(prop)
           WHERE prop.valueShape IS NOT NULL
           MATCH (api)-[:HAS_SHAPE]->(target:EaMcpOslcShape {key: prop.valueShape})
           CREATE (prop)-[:VALUE_SHAPE]->(target)`,
          { platformKey }
        );
        await tx.run(
          `MATCH (api:EaMcpOslcApi {key: $platformKey})
           UNWIND $capabilities AS c
           CREATE (api)-[:HAS_CAPABILITY]->(cap:EaMcpOslcCapability {key: c.key, kind: c.kind, title: c.title, path: c.path})
           WITH api, cap, c UNWIND c.shapes AS shapeName
           MATCH (api)-[:HAS_SHAPE]->(shape:EaMcpOslcShape {key: shapeName})
           CREATE (cap)-[:USES_SHAPE]->(shape)`,
          { platformKey, capabilities }
        );
      });
    } finally {
      await session.close();
    }
    return { shapes: shapes.length, properties: shapes.reduce((n, s) => n + s.properties.length, 0) };
  }

  /**
   * Write the whole knowledge base — platform facts, layout policy, and zero or more
   * methodologies — in one pass.
   *
   * The three are SEPARATE BRANCHES under the root on purpose. Everything used to hang off
   * a single methodology node, which meant stripping the proprietary methodology to publish
   * the server also stripped the element catalogue and every layout rule: the server would
   * have shipped knowing nothing. Splitting them makes the methodology the only removable
   * part, and makes room for somebody else's:
   *
   *   (:EaMcpRoot)
   *     ├─[:HAS_PLATFORM]→    (:EaMcpPlatform)      facts about Sparx PCS — publishable
   *     ├─[:HAS_LAYOUT]→      (:EaMcpLayoutPack)    layout policy and profiles — publishable
   *     ├─[:HAS_ASSISTANT]→   (:EaMcpAssistantPack) assistant prompts (MCP prompts) — publishable
   *     └─[:HAS_METHODOLOGY]→ (:EaMcpMethodology)   0..N, each removable
   *
   * A methodology OWNS its rules, workflow, steps and layers. It REFERENCES the element,
   * connector and diagram types from the platform and the profiles from the layout pack —
   * so a second methodology reuses the same catalogue instead of restating it, and a
   * deployment with no methodology at all still answers about types and layout.
   *
   * Idempotent by key throughout, and additive across methodologies: seeding one never
   * touches another.
   */
  async seedKnowledgeBase(input: {
    platform?: { seed: PlatformSeed; rules: RuleDoc[]; oslcApi?: OslcApiSnapshot | undefined } | undefined;
    layout?: { seed: LayoutPackSeed; rules: RuleDoc[] } | undefined;
    assistant?: { seed: AssistantPackSeed; rules: RuleDoc[] } | undefined;
    methodologies?: Array<{ seed: MethodologySeed; rules: RuleDoc[] }> | undefined;
  }): Promise<SeedCounts> {
    await this.ensureConstraints();
    await this.run(
      "CREATE CONSTRAINT ea_step_key IF NOT EXISTS FOR (s:EaMcpStep) REQUIRE s.key IS UNIQUE",
      {}, "WRITE"
    );

    const counts: SeedCounts = {
      platform: null, layout: null, assistant: null, methodologies: [],
      elementTypes: 0, connectorTypes: 0, diagramTypes: 0,
      layoutProfiles: 0, layers: 0, rules: 0, workflows: 0, steps: 0,
      oslcShapes: 0, oslcProperties: 0,
    };

    // ── Root ───────────────────────────────────────────────────────────────
    await this.run(
      `MERGE (root:EaMcpRoot {key: $rootKey})
       SET root.name = $rootName, root.description = $rootDescription, root.updated_at = $now`,
      {
        rootKey: EA_MCP_ROOT_KEY,
        rootName: "ea-mcp",
        rootDescription:
          "Knowledge base owned by the ea-mcp MCP server. Three branches: PLATFORM (what this " +
          "Sparx PCS accepts), LAYOUT (how diagrams are laid out), and zero or more METHODOLOGIES " +
          "(how a given organisation models). Platform and layout are product knowledge and ship " +
          "with the server; a methodology is pluggable and removable.",
        now: new Date().toISOString(),
      }, "WRITE"
    );

    // ── Platform: what this PCS accepts ────────────────────────────────────
    if (input.platform) {
      const { seed, rules } = input.platform;
      await this.run(
        `MERGE (p:EaMcpPlatform {key: $key})
         SET p.name = $name, p.product = $product, p.version = $version, p.description = $description
         WITH p MATCH (root:EaMcpRoot {key: $rootKey}) MERGE (root)-[:HAS_PLATFORM]->(p)`,
        {
          rootKey: EA_MCP_ROOT_KEY, key: seed.key, name: seed.name,
          product: seed.product ?? null, version: seed.version ?? null,
          description: seed.description ?? null,
        }, "WRITE"
      );

      await this.run(
        `UNWIND $elements AS e
         MERGE (n:EaMcpElementType {key: e.key})
         SET n.name = e.name, n.eaType = e.eaType, n.stereotype = e.stereotype, n.notes = e.notes
         WITH n, e
         CALL (n) { OPTIONAL MATCH (n)-[old:IN_LAYER]->() DELETE old }
         CALL (n) { MATCH (p:EaMcpPlatform {key: $key}) MERGE (p)-[:HAS_ELEMENT_TYPE]->(n) }
         WITH n, e WHERE e.layer IS NOT NULL
         MATCH (l:EaMcpLayer {name: e.layer}) MERGE (n)-[:IN_LAYER]->(l)`,
        { key: seed.key, elements: seed.elementTypes ?? [] }, "WRITE"
      );
      await this.run(
        `UNWIND $connectors AS c
         MERGE (n:EaMcpConnectorType {key: c.key})
         SET n.name = c.name, n.eaType = c.eaType, n.stereotype = c.stereotype,
             n.creatable = c.creatable, n.meaning = c.meaning
         WITH n MATCH (p:EaMcpPlatform {key: $key}) MERGE (p)-[:HAS_CONNECTOR_TYPE]->(n)`,
        { key: seed.key, connectors: seed.connectorTypes ?? [] }, "WRITE"
      );
      await this.run(
        `UNWIND $connectors AS c
         MATCH (n:EaMcpConnectorType {key: c.key})
         CALL (n) { OPTIONAL MATCH (n)-[old:FALLS_BACK_TO]->() DELETE old }
         WITH n, c WHERE c.fallsBackTo IS NOT NULL
         MATCH (alt:EaMcpConnectorType {key: c.fallsBackTo}) MERGE (n)-[:FALLS_BACK_TO]->(alt)`,
        { connectors: seed.connectorTypes ?? [] }, "WRITE"
      );
      await this.run(
        `UNWIND $diagrams AS d
         MERGE (n:EaMcpDiagramType {key: d.key})
         SET n.name = d.name, n.eaType = d.eaType, n.stereotype = d.stereotype,
             n.viewpoint = d.viewpoint, n.notes = d.notes
         WITH n MATCH (p:EaMcpPlatform {key: $key}) MERGE (p)-[:HAS_DIAGRAM_TYPE]->(n)`,
        { key: seed.key, diagrams: seed.diagramTypes ?? [] }, "WRITE"
      );
      // The seed is the catalogue, so a type it no longer lists goes — otherwise a type
      // removed from platform.json (class_domain, which was a methodology concept, not a
      // PCS type) kept its node, its stereotype and the steps still pointing at it. Only
      // this platform's own catalogue nodes are touched.
      await this.run(
        `MATCH (p:EaMcpPlatform {key: $key})
         CALL (p) {
           MATCH (p)-[:HAS_ELEMENT_TYPE]->(n:EaMcpElementType) WHERE NOT n.key IN $elementKeys DETACH DELETE n
         }
         CALL (p) {
           MATCH (p)-[:HAS_CONNECTOR_TYPE]->(n:EaMcpConnectorType) WHERE NOT n.key IN $connectorKeys DETACH DELETE n
         }
         CALL (p) {
           MATCH (p)-[:HAS_DIAGRAM_TYPE]->(n:EaMcpDiagramType) WHERE NOT n.key IN $diagramKeys DETACH DELETE n
         }`,
        {
          key: seed.key,
          elementKeys: (seed.elementTypes ?? []).map(e => e.key),
          connectorKeys: (seed.connectorTypes ?? []).map(c => c.key),
          diagramKeys: (seed.diagramTypes ?? []).map(d => d.key),
        }, "WRITE"
      );

      for (const rule of rules) await this.upsert(rule);
      await this.run(
        `MATCH (p:EaMcpPlatform {key: $key})
         CALL (p) { OPTIONAL MATCH (p)-[old:DEFINES]->() DELETE old }
         WITH p UNWIND $codes AS code
         MATCH (r:EaMcpRule {rule_code: code}) MERGE (p)-[:DEFINES]->(r)`,
        { key: seed.key, codes: rules.map(r => r.rule_code) }, "WRITE"
      );

      if (input.platform.oslcApi) {
        const seeded = await this.seedOslcApi(seed.key, input.platform.oslcApi);
        counts.oslcShapes = seeded.shapes;
        counts.oslcProperties = seeded.properties;
      }

      counts.platform = seed.key;
      counts.elementTypes = (seed.elementTypes ?? []).length;
      counts.connectorTypes = (seed.connectorTypes ?? []).length;
      counts.diagramTypes = (seed.diagramTypes ?? []).length;
      counts.rules += rules.length;
    }

    // ── Layout pack: how diagrams get laid out ─────────────────────────────
    if (input.layout) {
      const { seed, rules } = input.layout;
      await this.run(
        `MERGE (l:EaMcpLayoutPack {key: $key})
         SET l.name = $name, l.description = $description
         WITH l MATCH (root:EaMcpRoot {key: $rootKey}) MERGE (root)-[:HAS_LAYOUT]->(l)`,
        {
          rootKey: EA_MCP_ROOT_KEY, key: seed.key, name: seed.name,
          description: seed.description ?? null,
        }, "WRITE"
      );
      await this.run(
        `UNWIND $profiles AS pr
         MERGE (n:EaMcpLayoutProfile {key: pr.key})
         SET n.name = pr.name, n.engine = pr.engine, n.notes = pr.notes
         WITH n MATCH (l:EaMcpLayoutPack {key: $key}) MERGE (l)-[:HAS_LAYOUT_PROFILE]->(n)`,
        { key: seed.key, profiles: seed.layoutProfiles ?? [] }, "WRITE"
      );

      for (const rule of rules) await this.upsert(rule);

      // A numeric layout rule names the profile it tunes in its own payload, so the edge
      // needs no separate declaration.
      const links = rules
        .filter(r => r.rule_category === "layout")
        .map(r => ({ code: r.rule_code, profile: (r.rule_data as { profile?: string } | undefined)?.profile }))
        .filter((x): x is { code: string; profile: string } => typeof x.profile === "string");
      await this.run(
        `UNWIND $links AS x
         MATCH (r:EaMcpRule {rule_code: x.code})
         CALL (r) { OPTIONAL MATCH (r)-[old:TUNES]->() DELETE old }
         WITH r, x MATCH (p:EaMcpLayoutProfile {key: x.profile}) MERGE (r)-[:TUNES]->(p)`,
        { links }, "WRITE"
      );
      await this.run(
        `MATCH (l:EaMcpLayoutPack {key: $key})
         CALL (l) { OPTIONAL MATCH (l)-[old:DEFINES]->() DELETE old }
         WITH l UNWIND $codes AS code
         MATCH (r:EaMcpRule {rule_code: code}) MERGE (l)-[:DEFINES]->(r)`,
        { key: seed.key, codes: rules.map(r => r.rule_code) }, "WRITE"
      );

      counts.layout = seed.key;
      counts.layoutProfiles = (seed.layoutProfiles ?? []).length;
      counts.rules += rules.length;
    }

    // ── Assistant pack: how an assistant works with the model ─────────────
    if (input.assistant) {
      const { seed, rules } = input.assistant;
      await this.run(
        `MERGE (a:EaMcpAssistantPack {key: $key})
         SET a.name = $name, a.description = $description
         WITH a MATCH (root:EaMcpRoot {key: $rootKey}) MERGE (root)-[:HAS_ASSISTANT]->(a)`,
        {
          rootKey: EA_MCP_ROOT_KEY, key: seed.key, name: seed.name,
          description: seed.description ?? null,
        }, "WRITE"
      );
      for (const rule of rules) await this.upsert(rule);
      await this.run(
        `MATCH (a:EaMcpAssistantPack {key: $key})
         CALL (a) { OPTIONAL MATCH (a)-[old:DEFINES]->() DELETE old }
         WITH a UNWIND $codes AS code
         MATCH (r:EaMcpRule {rule_code: code}) MERGE (a)-[:DEFINES]->(r)`,
        { key: seed.key, codes: rules.map(r => r.rule_code) }, "WRITE"
      );
      counts.assistant = seed.key;
      counts.rules += rules.length;
    }

    // ── Methodologies: 0..N, each independently removable ──────────────────
    for (const { seed, rules } of input.methodologies ?? []) {
      await this.run(
        `MERGE (m:EaMcpMethodology {key: $key})
         SET m.name = $name, m.version = $version, m.source = $source,
             m.standards = $standards, m.description = $description,
             m.classification = $classification, m.alongside = $alongside
         WITH m MATCH (root:EaMcpRoot {key: $rootKey}) MERGE (root)-[:HAS_METHODOLOGY]->(m)`,
        {
          rootKey: EA_MCP_ROOT_KEY, key: seed.key, name: seed.name,
          version: seed.version ?? null, source: seed.source ?? null,
          standards: seed.standards ?? [], description: seed.description ?? null,
          alongside: seed.alongside ?? [],
          classification: seed.classification ?? null,
        }, "WRITE"
      );

      await this.run(
        `UNWIND $layers AS la
         MERGE (n:EaMcpLayer {name: la.name}) SET n.question = la.question
         WITH n MATCH (m:EaMcpMethodology {key: $key}) MERGE (m)-[:HAS_LAYER]->(n)`,
        { key: seed.key, layers: seed.layers ?? [] }, "WRITE"
      );

      for (const rule of rules) await this.upsert(rule);
      // Ownership and "binds every step" are two facts, so two relationships. DEFINES goes
      // to EVERY rule this methodology ships — that is what makes removal complete — and
      // HAS_PRINCIPLE only to the principles, which is what step() hands to every step.
      await this.run(
        `MATCH (m:EaMcpMethodology {key: $key})
         CALL (m) { OPTIONAL MATCH (m)-[old:DEFINES|HAS_PRINCIPLE]->() DELETE old }
         WITH m
         CALL (m) {
           UNWIND $owned AS code
           MATCH (r:EaMcpRule {rule_code: code}) MERGE (m)-[:DEFINES]->(r)
         }
         CALL (m) {
           UNWIND $principles AS code
           MATCH (r:EaMcpRule {rule_code: code}) MERGE (m)-[:HAS_PRINCIPLE]->(r)
         }`,
        {
          key: seed.key,
          owned: rules.map(r => r.rule_code),
          principles: seed.principles ?? [],
        }, "WRITE"
      );

      let stepCount = 0;
      for (const wf of seed.workflows ?? []) {
        await this.run(
          `MATCH (m:EaMcpMethodology {key: $key})
           MERGE (w:EaMcpWorkflow {key: $wfKey})
           SET w.name = $wfName, w.description = $wfDescription
           MERGE (m)-[:HAS_WORKFLOW]->(w)`,
          { key: seed.key, wfKey: wf.key, wfName: wf.name, wfDescription: wf.description ?? null },
          "WRITE"
        );
        await this.run(
          `UNWIND $steps AS s
           MERGE (n:EaMcpStep {key: s.key})
           SET n.name = s.name, n.order = s.order, n.goal = s.goal,
               n.aliases = coalesce(s.aliases, [])
           WITH n MATCH (w:EaMcpWorkflow {key: $wfKey}) MERGE (w)-[:HAS_STEP]->(n)`,
          // Aliases are stored without diacritics — step() matches on the same form.
          { wfKey: wf.key, steps: wf.steps.map(s => ({ ...s, aliases: (s.aliases ?? []).map(stripDiacritics) })) }, "WRITE"
        );
        await this.run(
          `UNWIND $steps AS s
           MATCH (n:EaMcpStep {key: s.key})
           CALL (n) {
             OPTIONAL MATCH (n)-[old:GOVERNED_BY|USES_ELEMENT|USES_CONNECTOR|PRODUCES|NEXT|LAYOUT_PROFILE|IN_LAYER]->()
             DELETE old
           }
           WITH n, s
           CALL (n, s) {
             UNWIND coalesce(s.rules, []) AS code
             MATCH (r:EaMcpRule {rule_code: code}) MERGE (n)-[:GOVERNED_BY]->(r)
           }
           CALL (n, s) {
             UNWIND coalesce(s.elements, []) AS k
             MATCH (e:EaMcpElementType {key: k}) MERGE (n)-[:USES_ELEMENT]->(e)
           }
           CALL (n, s) {
             UNWIND coalesce(s.connectors, []) AS k
             MATCH (c:EaMcpConnectorType {key: k}) MERGE (n)-[:USES_CONNECTOR]->(c)
           }
           CALL (n, s) {
             WITH n, s WHERE s.produces IS NOT NULL
             MATCH (d:EaMcpDiagramType {key: s.produces}) MERGE (n)-[:PRODUCES]->(d)
           }
           CALL (n, s) {
             WITH n, s WHERE s.layoutProfile IS NOT NULL
             MATCH (lp:EaMcpLayoutProfile {key: s.layoutProfile}) MERGE (n)-[:LAYOUT_PROFILE]->(lp)
           }
           CALL (n, s) {
             WITH n, s WHERE s.next IS NOT NULL
             MATCH (nx:EaMcpStep {key: s.next}) MERGE (n)-[:NEXT]->(nx)
           }
           CALL (n, s) {
             UNWIND coalesce(s.layers, []) AS layerName
             MATCH (l:EaMcpLayer {name: layerName}) MERGE (n)-[:IN_LAYER]->(l)
           }`,
          { steps: wf.steps }, "WRITE"
        );
        const first = [...wf.steps].sort((a, b) => a.order - b.order)[0];
        if (first) {
          await this.run(
            `MATCH (w:EaMcpWorkflow {key: $wfKey})
             CALL (w) { OPTIONAL MATCH (w)-[old:FIRST_STEP]->() DELETE old }
             WITH w MATCH (s:EaMcpStep {key: $stepKey}) MERGE (w)-[:FIRST_STEP]->(s)`,
            { wfKey: wf.key, stepKey: first.key }, "WRITE"
          );
        }
        stepCount += wf.steps.length;
      }

      counts.methodologies.push(seed.key);
      counts.layers += (seed.layers ?? []).length;
      counts.rules += rules.length;
      counts.workflows += (seed.workflows ?? []).length;
      counts.steps += stepCount;
    }

    // Pairings cross methodologies, so they are drawn once every methodology's steps exist.
    const pairings = (input.methodologies ?? []).flatMap(({ seed }) =>
      (seed.workflows ?? []).flatMap(wf => wf.steps.map(s => ({ key: s.key, pairsWith: s.pairsWith ?? [] }))));
    await this.run(
      `UNWIND $pairings AS p
       MATCH (n:EaMcpStep {key: p.key})
       CALL (n) { OPTIONAL MATCH (n)-[old:PAIRS_WITH]->() DELETE old }
       WITH n, p
       UNWIND range(0, size(p.pairsWith) - 1) AS rank
       MATCH (other:EaMcpStep {key: p.pairsWith[rank]})
       MERGE (n)-[r:PAIRS_WITH]->(other) SET r.rank = rank`,
      { pairings }, "WRITE"
    );

    this.snapshot = null;
    return counts;
  }

  /**
   * Remove one methodology and everything it owns — its workflow, steps and rules — while
   * leaving the platform and layout branches, and any other methodology, untouched.
   *
   * This is what makes the split real rather than cosmetic: publishing an instance without
   * proprietary methodology is one call, not a careful hand-edit of the graph.
   */
  async removeMethodology(key: string): Promise<{ removed: boolean; rules: number; steps: number }> {
    const [{ rules = 0, steps = 0 } = {} as { rules?: number; steps?: number }] =
      await this.run<{ rules: unknown; steps: unknown }>(
        `MATCH (m:EaMcpMethodology {key: $key})
         OPTIONAL MATCH (m)-[:HAS_WORKFLOW]->(w:EaMcpWorkflow)-[:HAS_STEP]->(s:EaMcpStep)
         OPTIONAL MATCH (m)-[:DEFINES]->(r:EaMcpRule)
         RETURN count(DISTINCT r) AS rules, count(DISTINCT s) AS steps`,
        { key }
      ).then(rows => rows.map(r => ({ rules: asNumber(r.rules), steps: asNumber(r.steps) })));

    const deleted = await this.run<{ gone: unknown }>(
      `MATCH (m:EaMcpMethodology {key: $key})
       OPTIONAL MATCH (m)-[:HAS_WORKFLOW]->(w:EaMcpWorkflow)
       OPTIONAL MATCH (w)-[:HAS_STEP]->(s:EaMcpStep)
       OPTIONAL MATCH (m)-[:DEFINES]->(r:EaMcpRule)
       // A rule the platform or layout pack also defines is shared knowledge, not this
       // methodology's to delete.
       WITH m, w, s, r
       // A rule ANY other owner also defines is shared knowledge, not this methodology's
       // to delete. Guarding only against the platform was enough while one methodology
       // was seeded at a time; in a shared database — production holds ADM beside this
       // one — removing methodology A would strip a rule methodology B still points at,
       // and B would keep returning it as a dangling code with no node behind it.
       WHERE r IS NULL OR NOT EXISTS {
         MATCH (other)-[:DEFINES]->(r)
         WHERE other <> m
           AND (other:EaMcpPlatform OR other:EaMcpLayoutPack OR other:EaMcpAssistantPack OR other:EaMcpMethodology)
       }
       DETACH DELETE s, w, r, m
       RETURN count(*) AS gone`,
      { key }, "WRITE"
    );

    this.snapshot = null;
    return { removed: asNumber(deleted[0]?.gone) > 0, rules, steps };
  }

  async remove(ruleCode: string): Promise<boolean> {
    const rows = await this.run<{ removed: unknown }>(
      `MATCH (r:EaMcpRule {rule_code: $ruleCode})
       DETACH DELETE r
       RETURN count(*) AS removed`,
      { ruleCode },
      "WRITE"
    );
    this.snapshot = null;
    return asNumber(rows[0]?.removed) > 0;
  }

  async close(): Promise<void> {
    await this.driver?.close().catch(() => {});
    this.driver = null;
  }
}

/** Default offline-snapshot location when EA_RULES_CACHE_PATH is not set. */
export function defaultNeo4jCachePath(): string {
  return path.join(os.tmpdir(), "ea-mcp", "rules-neo4j-snapshot.json");
}
