/**
 * Reading EA's structured use-case scenarios (the Scenarios tab, t_objectscenarios) back.
 *
 * Each scenario row keeps its steps as XML in XMLContent, as EA writes it:
 *
 *   <path>
 *     <step name="The clerk looks the visitor up." guid="{…}" level="1" uses="" useslist=""
 *           result="" state="" trigger="1" link="">
 *       <extension level="1a" guid="{alternate scenario's ea_guid}" join="End"/>
 *     </step>
 *     <step name="The system shows the record." guid="{…}" level="2" … trigger="0" link=""/>
 *     <context><item oldname="Clerk" guid="{…}"/></context>
 *   </path>
 *
 * `trigger="1"` is a step the actor takes, `0` one the system takes. An <extension> under a step
 * is an alternate or exception path that branches off there: its guid is that scenario's
 * ea_guid, `join` the step where it rejoins (a step guid) or "End". <context> lists the
 * elements the scenario refers to, by the name they had when it was written.
 *
 * The XML comes from the repository, which anyone with EA can edit, so it is parsed without
 * any DTD: a document with a DOCTYPE or an ENTITY declaration is refused rather than expanded,
 * and only XML's five predefined entities and numeric character references are decoded.
 */
import { XMLParser } from "fast-xml-parser";

export interface ScenarioStep {
  /** The step's number in its path (EA's level attribute), 1..N. */
  level: number;
  text: string;
  /** EA trigger="1": the actor takes this step; false: the system does. */
  actor: boolean;
  guid: string | null;
  /**
   * Alternate and exception paths that branch off this step, attributes as EA stores them:
   * level ("1a"), guid (the branching scenario's guid) and join ("End" or the guid of the
   * step where it rejoins).
   */
  extensions: Array<Record<string, string>>;
  /** Every attribute of the step as EA stored it: name, guid, level, uses, useslist, result, state, trigger, link, … */
  attributes: Record<string, string>;
}

export interface UseCaseScenario {
  /** The scenario's ea_guid — what a step's extension points at. */
  guid: string;
  name: string;
  /** "Basic Path", "Alternate" or "Exception" as EA stores it. */
  type: string;
  notes: string;
  /** t_objectscenarios.EValue, the order EA lists the scenarios in (0, 1000000, 2000000, …). */
  order: number;
  steps: ScenarioStep[];
  /** Elements the scenario refers to: guid, and the name they had when it was written. */
  context: Array<{ guid: string; name: string }>;
  /** Set when XMLContent could not be read; steps and context are then empty. */
  xmlError?: string;
}

export interface UseCaseScenarios {
  elementGuid: string;
  name: string;
  type: string;
  /** In the order EA lists them. */
  scenarios: UseCaseScenario[];
}

/** Attributes apart from child elements and whitespace text, which share an object in the parse. */
const ATTR = "@_";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: ATTR,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  htmlEntities: false,
  trimValues: false,
  isArray: name => name === "step" || name === "extension" || name === "item",
});

const PREDEFINED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };

/** One pass, so "&amp;lt;" becomes "&lt;" and not "<". An unknown entity is left as it is. */
export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, ref: string) => {
    if (ref[0] !== "#") return PREDEFINED[ref] ?? whole;
    const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function attributesOf(node: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!node || typeof node !== "object") return out;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k.startsWith(ATTR) && typeof v === "string") out[k.slice(ATTR.length)] = decodeXmlEntities(v);
  }
  return out;
}

/** Steps and context of one scenario's XMLContent. Empty content is a scenario without steps. */
export function parseScenarioXml(xml: string | null | undefined): Pick<UseCaseScenario, "steps" | "context"> {
  const text = (xml ?? "").trim();
  if (!text) return { steps: [], context: [] };
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("scenario XML with a DOCTYPE or ENTITY declaration is not read");
  const doc = parser.parse(text) as { path?: unknown };
  if (!doc || typeof doc !== "object" || !("path" in doc)) throw new Error("scenario XML has no <path> root");
  const path = (doc.path && typeof doc.path === "object" ? doc.path : {}) as {
    step?: Array<Record<string, unknown>>;
    context?: { item?: Array<Record<string, unknown>> } | Array<{ item?: Array<Record<string, unknown>> }>;
  };
  const steps = (path.step ?? []).map((node, i): ScenarioStep => {
    const attributes = attributesOf(node);
    const level = Number(attributes.level);
    return {
      level: Number.isInteger(level) && level > 0 ? level : i + 1,
      text: attributes.name ?? "",
      actor: attributes.trigger === "1",
      guid: attributes.guid || null,
      extensions: ((node.extension as unknown[] | undefined) ?? []).map(attributesOf),
      attributes,
    };
  });
  const contexts = Array.isArray(path.context) ? path.context : path.context ? [path.context] : [];
  const context = contexts.flatMap(c => (c && typeof c === "object" ? c.item ?? [] : []))
    .map(attributesOf)
    .map(a => ({ guid: a.guid ?? "", name: a.oldname ?? "" }));
  return { steps, context };
}

/** One t_objectscenarios row → a scenario; XML that cannot be read is reported, not thrown. */
export function toUseCaseScenario(row: Record<string, string | null>): UseCaseScenario {
  const base = {
    guid: row.ea_guid ?? "",
    name: row.Scenario ?? "",
    type: row.ScenarioType ?? "",
    notes: row.Notes ?? "",
    order: Number(row.EValue ?? 0) || 0,
  };
  try {
    return { ...base, ...parseScenarioXml(row.XMLContent) };
  } catch (error) {
    return { ...base, steps: [], context: [], xmlError: error instanceof Error ? error.message : String(error) };
  }
}
