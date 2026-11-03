/**
 * What this server checks in a write before sending it to PCS, for any caller to run alone.
 *
 * A write tool runs its checks itself and refuses the call. A client that has changes approved
 * before they run (the modelling assistant) needs the same answer earlier: run only at execution,
 * a refusal reached the model after the user had approved the card, and in a P1 run one answer
 * repeated the same mistake in 36 cards. ea_check_write runs these checks without writing.
 *
 * The checks read the platform catalogue (what PCS declares, from the knowledge base); nothing
 * about a profile is written here.
 */

import type { EaItemSummary } from "./ea-oslc.js";
import { platformCatalog } from "./platform-source.js";
import { resolveCreateType, type ProfileKind } from "./platform-catalog.js";

/** Each create tool's kind, and the plain type it falls back to (its own schema default). */
const CREATES: Readonly<Record<string, { kind: ProfileKind; typeArgument: string; defaultType: string }>> = {
  ea_create_element: { kind: "element", typeArgument: "elementType", defaultType: "Class" },
  ea_create_diagram: { kind: "diagram", typeArgument: "diagramType", defaultType: "Logical" },
  ea_create_connector: { kind: "connector", typeArgument: "connectorType", defaultType: "Association" },
};

/** The creates of a named resource, and the identifier prefix of what each one makes. */
const NAMED_CREATES: Readonly<Record<string, string>> = {
  ea_create_package: "pk_",
  ea_create_element: "el_",
  ea_create_diagram: "dg_",
};

/** What already sits directly under a parent, as PCS lists it. */
export type ChildrenOf = (parent: string) => Promise<readonly EaItemSummary[]>;

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether this server has checks of its own for a write tool. */
export function hasWriteChecks(tool: string): boolean {
  return Object.hasOwn(CREATES, tool) || Object.hasOwn(NAMED_CREATES, tool);
}

/** What is wrong with the type and stereotype of a create; empty when they resolve. */
export function typeProblems(tool: string, args: Readonly<Record<string, unknown>>): string[] {
  if (!Object.hasOwn(CREATES, tool)) return [];
  const { kind, typeArgument, defaultType } = CREATES[tool]!;
  const resolved = resolveCreateType(platformCatalog(), kind, text(args[typeArgument]) ?? defaultType, text(args.stereotype));
  return "problem" in resolved ? [resolved.problem] : [];
}

/**
 * A package, element or diagram of the same name already under the same parent. EA allows it, but
 * across a conversation it is almost always the same thing made twice: in a P1 run the assistant
 * "started again" and created 18 of its 21 elements a second time. The existing identifier is
 * named, so the caller can use it; a second one that is really meant gets a name of its own.
 * Not knowing the parent's children is not a problem — the check then passes.
 */
export async function nameTaken(
  tool: string, args: Readonly<Record<string, unknown>>, childrenOf: ChildrenOf
): Promise<string | undefined> {
  const prefix = NAMED_CREATES[tool];
  const name = text(args.name);
  const parent = text(args.parentResourceIdentifier);
  if (!prefix || !name?.trim() || !parent) return undefined;
  let children: readonly EaItemSummary[];
  try {
    children = await childrenOf(parent);
  } catch {
    return undefined;
  }
  const existing = children.find(c => c.guid?.startsWith(prefix) && c.title && sameName(c.title, name));
  if (!existing) return undefined;
  const kind = existing.stereotype ? `${existing.type} «${existing.stereotype}»` : existing.type;
  return `"${existing.title}" already exists in ${parent}: ${existing.guid} (${kind}). Use it rather than ` +
    "creating it again; if a second one is really meant, give it a name that tells them apart.";
}

/** What is wrong with these arguments for this write tool; empty when its checks pass or it has none. */
export async function writeProblems(
  tool: string, args: Readonly<Record<string, unknown>>, childrenOf?: ChildrenOf
): Promise<string[]> {
  const taken = childrenOf ? await nameTaken(tool, args, childrenOf) : undefined;
  return [...typeProblems(tool, args), ...(taken ? [taken] : [])];
}
