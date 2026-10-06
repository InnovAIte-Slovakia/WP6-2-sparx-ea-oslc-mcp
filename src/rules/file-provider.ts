/**
 * File-backed rules store: a directory of JSON files, one per category.
 *
 * This is the zero-infrastructure backend — it lets someone run ea-mcp straight from a
 * STDIO client (Codex, Claude Code, opencode) with no database. It also backs the
 * bundled defaults that ship with the server.
 *
 * Each file may be either a bare array of RuleDoc, or `{ "rules": [...] }` — both shapes
 * appear in the existing ea-rules exports.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { RuleDoc, RulesProvider } from "./types.js";

/** Not every export carries rule_category — mcp_tool_rules.json, for one. Keep those rules findable. */
const UNCATEGORIZED = "uncategorized";

function extractRuleArray(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const nested = (parsed as { rules?: unknown }).rules;
    if (Array.isArray(nested)) return nested;
  }
  return [];
}

function parseRuleFile(raw: string): RuleDoc[] {
  const rules = extractRuleArray(JSON.parse(raw)) as RuleDoc[];
  return rules.map(r => ({ ...r, rule_category: r.rule_category || UNCATEGORIZED }));
}

export class FileRulesProvider implements RulesProvider {
  readonly backend = "file" as const;
  private readonly dir: string;
  /** Cached parse, invalidated when any file's mtime moves. */
  private cache: { rules: RuleDoc[]; stamp: string } | null = null;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Concatenated mtimes — cheap change detector so edits are picked up without a restart. */
  private async stamp(files: string[]): Promise<string> {
    const stats = await Promise.all(
      files.map(f => fs.stat(path.join(this.dir, f)).then(s => `${f}:${s.mtimeMs}`).catch(() => `${f}:0`))
    );
    return stats.join("|");
  }

  private async loadAll(): Promise<RuleDoc[]> {
    let entries: string[];
    try {
      entries = (await fs.readdir(this.dir)).filter(f => f.endsWith(".json")).sort();
    } catch {
      return [];   // missing directory is not an error — the store is simply empty
    }

    const stamp = await this.stamp(entries);
    if (this.cache?.stamp === stamp) return this.cache.rules;

    const rules: RuleDoc[] = [];
    for (const file of entries) {
      try {
        const raw = await fs.readFile(path.join(this.dir, file), "utf8");
        for (const rule of parseRuleFile(raw)) {
          if (rule?.rule_code) rules.push(rule);
        }
      } catch {
        // A malformed or unreadable file must not take the whole store down.
      }
    }

    this.cache = { rules, stamp };
    return rules;
  }

  async list(category?: string): Promise<RuleDoc[]> {
    const all = await this.loadAll();
    return all.filter(r => r.is_active !== false && (!category || r.rule_category === category));
  }

  async get(ruleCode: string): Promise<RuleDoc | null> {
    const all = await this.loadAll();
    return all.find(r => r.rule_code === ruleCode) ?? null;
  }

  async categories(): Promise<string[]> {
    const all = await this.list();
    return [...new Set(all.map(r => r.rule_category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  /** Writes the rule into `<dir>/<category>.json`, replacing any entry with the same code. */
  async upsert(rule: RuleDoc): Promise<RuleDoc> {
    const stored: RuleDoc = { ...rule, updated_at: new Date().toISOString() };
    const file = path.join(this.dir, `${rule.rule_category || "uncategorized"}.json`);

    let existing: RuleDoc[] = [];
    try {
      existing = parseRuleFile(await fs.readFile(file, "utf8"));
    } catch {
      // new category file
    }

    const next = existing.filter(r => r.rule_code !== rule.rule_code);
    next.push(stored);

    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(file, JSON.stringify(next, null, 2), "utf8");
    this.cache = null;
    return stored;
  }

  async remove(ruleCode: string): Promise<boolean> {
    const target = await this.get(ruleCode);
    if (!target) return false;

    const file = path.join(this.dir, `${target.rule_category || "uncategorized"}.json`);
    try {
      const existing = parseRuleFile(await fs.readFile(file, "utf8"));
      await fs.writeFile(
        file,
        JSON.stringify(existing.filter(r => r.rule_code !== ruleCode), null, 2),
        "utf8"
      );
      this.cache = null;
      return true;
    } catch {
      return false;
    }
  }

  /** Nothing to release — files are opened per read. */
  async close(): Promise<void> {
    this.cache = null;
  }
}
