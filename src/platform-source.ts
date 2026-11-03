/**
 * The platform catalogue the tools work with, kept current from the knowledge base.
 *
 * It starts from the seed files — the same data the knowledge base is seeded from
 * (rules-seed/platform/), shipped in the image — so the server is complete without a store. With
 * one, the catalogue is re-read periodically: a re-synced snapshot or a new MDG reaches the tools
 * without a restart, and without a code change.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OslcApiSnapshot } from "./oslc-api.js";
import { catalogFromOslcApi, type PlatformCatalog } from "./platform-catalog.js";
import type { RulesLogger, RulesProvider } from "./rules/index.js";

const SEED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "rules-seed", "platform");
const REFRESH_MS = 10 * 60_000;

interface PlatformSeed {
  connectorTypes?: Array<{ eaType?: string; creatable?: boolean }>;
}

/** The catalogue from the seed files in `dir`. */
export function catalogFromSeed(dir: string = SEED_DIR): PlatformCatalog {
  const snapshot = JSON.parse(readFileSync(join(dir, "oslc-api.json"), "utf8")) as OslcApiSnapshot;
  const platform = JSON.parse(readFileSync(join(dir, "platform.json"), "utf8")) as PlatformSeed;
  const uncreatable = (platform.connectorTypes ?? [])
    .filter(c => c.creatable === false && c.eaType)
    .map(c => c.eaType!);
  return catalogFromOslcApi(snapshot, "seed files", new Set(uncreatable));
}

let current: PlatformCatalog = catalogFromSeed();
let refreshing: ReturnType<typeof setInterval> | null = null;

/** The catalogue as last read. Always present: the seed files are the floor. */
export function platformCatalog(): PlatformCatalog {
  return current;
}

/** Re-read the catalogue from the knowledge base; on any failure the current one stays. */
export async function refreshPlatformCatalog(provider: RulesProvider | null, logger?: RulesLogger): Promise<void> {
  if (!provider?.platformFacts) return;
  try {
    const facts = await provider.platformFacts();
    if (!facts) return;
    current = catalogFromOslcApi(facts.oslcApi, `${provider.backend} knowledge base`,
      new Set(facts.uncreatableConnectorTypes));
  } catch (error) {
    logger?.warn({ err: error, keeping: current.source }, "platform catalogue could not be read from the knowledge base");
  }
}

/** Read now, then every few minutes, for as long as the process runs. */
export async function keepPlatformCatalogCurrent(provider: RulesProvider | null, logger?: RulesLogger): Promise<void> {
  await refreshPlatformCatalog(provider, logger);
  logger?.info({ source: current.source, profileTypes: current.profileTypes.size }, "platform catalogue loaded");
  if (provider?.platformFacts && !refreshing) {
    refreshing = setInterval(() => void refreshPlatformCatalog(provider, logger), REFRESH_MS);
    refreshing.unref?.();
  }
}

/** Test seam: replace the catalogue the tools see. */
export function usePlatformCatalog(catalog: PlatformCatalog): void {
  current = catalog;
}
