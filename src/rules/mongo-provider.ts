/**
 * MongoDB-backed rules store — the operational source of truth.
 *
 * Rules change on a methodology cadence, not a release cadence, so they live outside the
 * image: edit the document, and the running server picks it up. Two refresh modes:
 *
 *   - CHANGE STREAM (preferred): the driver is notified the moment a rule document
 *     changes, so updates are effectively instant. Requires a replica set — change
 *     streams are built on the oplog and a standalone mongod does not have one.
 *   - TTL POLL (fallback): when the deployment is a standalone mongod, the in-memory
 *     snapshot simply expires after EA_RULES_TTL_MS and is re-read on next use.
 *
 * A disk snapshot of the last successful read is kept so a cold start with Mongo down
 * still serves rules instead of failing. It is a cache, not a second source of truth:
 * it is only ever read when Mongo cannot be reached.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
// Types only at load time. The driver itself is imported when a Mongo store is actually
// connected: loading `mongodb` pulls in `bson`, whose static initialiser calls
// v8.startupSnapshot.isBuildingSnapshot — not implemented in Bun 1.3, where it throws.
// With a static import every process that loaded the rules module died at startup, the
// server in the Docker image included, although the deployment uses Neo4j and never Mongo.
import type { ChangeStream, Collection, MongoClient } from "mongodb";
import { RuleDoc, RulesProvider } from "./types.js";

export interface MongoRulesOptions {
  uri: string;
  database: string;
  collection: string;
  /** Snapshot TTL used when change streams are unavailable. */
  ttlMs: number;
  /** Where the offline snapshot lives. */
  cachePath: string;
  onLog?: (level: "info" | "warn", msg: string, extra?: Record<string, unknown>) => void;
}

export class MongoRulesProvider implements RulesProvider {
  readonly backend = "mongo" as const;

  private readonly opts: MongoRulesOptions;
  private client: MongoClient | null = null;
  private stream: ChangeStream | null = null;
  private snapshot: RuleDoc[] | null = null;
  private loadedAt = 0;
  /** True once a change stream is live — disables TTL expiry, since we get told about edits. */
  private watching = false;
  /** Set on a standalone mongod so we stop re-probing for a capability it will never have. */
  private watchUnsupported = false;
  private inflight: Promise<RuleDoc[]> | null = null;

  constructor(opts: MongoRulesOptions) {
    this.opts = opts;
  }

  private log(level: "info" | "warn", msg: string, extra?: Record<string, unknown>) {
    this.opts.onLog?.(level, msg, extra);
  }

  private async collection(): Promise<Collection<RuleDoc>> {
    if (!this.client) {
      const { MongoClient: Driver } = await import("mongodb");
      this.client = await Driver.connect(this.opts.uri, { serverSelectionTimeoutMS: 5000 });
    }
    return this.client.db(this.opts.database).collection<RuleDoc>(this.opts.collection);
  }

  /**
   * Subscribe to rule changes. Silently degrades to TTL polling on a standalone mongod,
   * which rejects change streams — that is a deployment shape, not an error.
   */
  private async watch(col: Collection<RuleDoc>): Promise<void> {
    if (this.watching || this.watchUnsupported) return;
    try {
      // Ask first rather than opening a stream that will fail asynchronously: on a
      // standalone mongod `watch()` returns happily and only errors later, which would
      // otherwise log a successful subscription that never was.
      const hello = await this.client?.db(this.opts.database).admin().command({ hello: 1 });
      if (!hello?.setName) {
        this.watchUnsupported = true;
        this.log("info", "standalone mongod — no change streams, refreshing rules on a timer", {
          ttlMs: this.opts.ttlMs,
        });
        return;
      }

      const stream = col.watch([], { fullDocument: "updateLookup" });
      stream.on("change", () => {
        this.snapshot = null;      // next read re-fetches
        this.log("info", "rules changed in Mongo — snapshot invalidated");
      });
      stream.on("error", err => {
        this.watching = false;
        this.stream = null;
        this.log("warn", "rules change stream dropped — falling back to TTL refresh", { err: String(err) });
      });
      this.stream = stream;
      this.watching = true;
      this.log("info", "watching rules collection via change stream");
    } catch (err) {
      this.log("warn", "change streams unavailable (standalone mongod?) — using TTL refresh", { err: String(err) });
    }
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
    if (!this.snapshot) return false;
    if (this.watching) return true;   // change stream keeps us honest; no need to expire
    return Date.now() - this.loadedAt < this.opts.ttlMs;
  }

  private async load(): Promise<RuleDoc[]> {
    if (this.fresh()) return this.snapshot!;
    // Collapse concurrent misses into a single round trip.
    this.inflight ??= this.loadOnce().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async loadOnce(): Promise<RuleDoc[]> {
    try {
      const col = await this.collection();
      const rules = await col.find({}, { projection: { _id: 0 } }).toArray();
      this.snapshot = rules;
      this.loadedAt = Date.now();
      // Awaited, not fire-and-forget: an un-awaited write loses the newest revision if the
      // process exits right after a refresh, leaving the offline snapshot a revision stale.
      // Refreshes only happen on an actual rule change, so the cost is not on the hot path.
      await this.writeCache(rules);
      void this.watch(col);
      return rules;
    } catch (err) {
      const cached = await this.readCache();
      if (cached) {
        this.log("warn", "Mongo unreachable — serving rules from offline snapshot", { err: String(err) });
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

  async categories(): Promise<string[]> {
    const all = await this.list();
    return [...new Set(all.map(r => r.rule_category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  async upsert(rule: RuleDoc): Promise<RuleDoc> {
    const stored: RuleDoc = { ...rule, updated_at: new Date().toISOString() };
    const col = await this.collection();
    await col.replaceOne({ rule_code: rule.rule_code }, stored, { upsert: true });
    this.snapshot = null;
    return stored;
  }

  async remove(ruleCode: string): Promise<boolean> {
    const col = await this.collection();
    const res = await col.deleteOne({ rule_code: ruleCode });
    this.snapshot = null;
    return res.deletedCount > 0;
  }

  async close(): Promise<void> {
    await this.stream?.close().catch(() => {});
    await this.client?.close().catch(() => {});
    this.stream = null;
    this.client = null;
    this.watching = false;
  }
}

/** Default offline-snapshot location when EA_RULES_CACHE_PATH is not set. */
export function defaultCachePath(): string {
  return path.join(os.tmpdir(), "ea-mcp", "rules-snapshot.json");
}
