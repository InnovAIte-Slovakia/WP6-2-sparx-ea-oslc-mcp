/**
 * What this server tells its clients in words — the MCP instructions given at initialize and the
 * notice on every tool that changes the model — kept current from the knowledge base.
 *
 * They are guidance, not mechanism, so they live with the assistant prompts (rules-seed/assistant/,
 * rule_category "server_text") and change with a seed rather than a release. Like the platform
 * catalogue, they start from the seed file shipped in the image, so the server says the same
 * without a store, and are re-read from the store every few minutes.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RulesLogger, RulesProvider } from "./rules/index.js";
import type { RuleDoc } from "./rules/types.js";

export const SERVER_TEXT_CATEGORY = "server_text";
export const SERVER_TEXT_RULE = "SERVER-INSTRUCTIONS";

const SEED_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "rules-seed", "assistant", "rules.json");
const REFRESH_MS = 10 * 60_000;

export interface ServerTexts {
  /** Given to every client at initialize. */
  instructions: string;
  /** Added to the instructions when the methodology can be consulted (the rules toolset is on). */
  methodology: string;
  /** Leads the description of every tool that changes the model, under the same condition. */
  beforeWrite: string;
}

/** The texts a rule carries, or null when it is not a well-formed server_text rule. */
export function serverTextsOf(rule: Pick<RuleDoc, "rule_data"> | null | undefined): ServerTexts | null {
  const data = rule?.rule_data as Partial<ServerTexts> | undefined;
  if (!data) return null;
  const { instructions, methodology, beforeWrite } = data;
  if (typeof instructions !== "string" || typeof methodology !== "string" || typeof beforeWrite !== "string") return null;
  return { instructions, methodology, beforeWrite };
}

/** The texts in the seed file; empty texts if it has none, which leaves a client uninstructed but working. */
export function textsFromSeed(file: string = SEED_FILE): ServerTexts {
  const seed = JSON.parse(readFileSync(file, "utf8")) as { rules?: RuleDoc[] };
  const rule = (seed.rules ?? []).find(r => r.rule_code === SERVER_TEXT_RULE);
  return serverTextsOf(rule) ?? { instructions: "", methodology: "", beforeWrite: "" };
}

let current: ServerTexts = textsFromSeed();
let refreshing: ReturnType<typeof setInterval> | null = null;

/** The texts as last read. */
export function serverTexts(): ServerTexts {
  return current;
}

/** The instructions for a server whose methodology tools are on or off. */
export function serverInstructions(methodology: boolean): string {
  const { instructions, methodology: consult } = current;
  return methodology && consult ? `${instructions}\n\n${consult}` : instructions;
}

/** What leads a model-changing tool's description: the notice and a space, or nothing. */
export function beforeWriteNotice(methodology: boolean): string {
  return methodology && current.beforeWrite ? `${current.beforeWrite} ` : "";
}

/** Re-read the texts from the knowledge base; on any failure, or a malformed rule, the current ones stay. */
export async function refreshServerTexts(provider: RulesProvider | null, logger?: RulesLogger): Promise<void> {
  if (!provider) return;
  try {
    const texts = serverTextsOf(await provider.get(SERVER_TEXT_RULE));
    if (texts) current = texts;
  } catch (error) {
    logger?.warn({ err: error }, "server texts could not be read from the knowledge base");
  }
}

/** Read now, then every few minutes, for as long as the process runs. */
export async function keepServerTextsCurrent(provider: RulesProvider | null, logger?: RulesLogger): Promise<void> {
  await refreshServerTexts(provider, logger);
  if (provider && !refreshing) {
    refreshing = setInterval(() => void refreshServerTexts(provider, logger), REFRESH_MS);
    refreshing.unref?.();
  }
}

/** Test seam: replace the texts the server uses. */
export function useServerTexts(texts: ServerTexts): void {
  current = texts;
}
