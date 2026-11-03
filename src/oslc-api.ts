/**
 * The OSLC API this PCS publishes about itself — creation factories, query capabilities and
 * the resource shapes behind them — read live and kept as a snapshot in the knowledge base.
 *
 * Why a snapshot: the tools hard-code what OSLC offered when they were written. When PCS is
 * upgraded, the only way to learn what changed used to be reading release notes or tripping
 * over it. The server already describes every property it accepts (required, read-only,
 * allowed values, max length), so that description is fetched, stored, and diffed against
 * the previous one — a new property or type shows up as a line in a report, not as a bug.
 *
 * What it cannot tell: behaviour the shapes do not declare. PCS silently remaps an invalid
 * dcterms:type, marks stereotype read-only only on the update shape, answers 400 for a
 * connector type lt/ declares. Those stay in the platform rules, written by a person.
 */

import type { EaPcsClient } from "./ea-client.js";

export interface OslcAllowedValueSet {
  /** The set's dcterms:description — "Types of Enterprise Architect Element". */
  label?: string;
  values: string[];
}

export interface OslcProperty {
  name: string;
  /** Exactly-one | Zero-or-one | Zero-or-many | One-or-many */
  occurs?: string;
  /** Exactly-one or One-or-many. */
  required: boolean;
  readOnly: boolean;
  /** Last segment of the XSD / OSLC value type: string, integer, boolean, LocalResource … */
  valueType?: string;
  maxSize?: number;
  description?: string;
  /** Shape name of a nested value (stereotype → cfstereotypename). */
  valueShape?: string;
  /** Last segment of oslc:range — "Person" for the creator/runby/requestedby family. */
  range?: string;
  /**
   * Set instead of allowedValues where the values are the model's DATA, not the API: a
   * Person-ranged property lists the model's users by name. Those stay out of the snapshot,
   * which ships with the publishable platform branch.
   */
  allowedValuesFrom?: "model users";
  /** Flat union of every allowed value, in published order. */
  allowedValues?: string[];
  /** Kept only when the server groups them — cfresource `type` holds elements AND diagrams. */
  allowedValueSets?: OslcAllowedValueSet[];
}

export interface OslcShape {
  /** Last path segment of the shape URL: "cfresource", "cfattribute" … */
  name: string;
  title?: string;
  /** oslc:describes, last segment: "attribute", "reply" … */
  describes?: string;
  properties: OslcProperty[];
}

export interface OslcCapability {
  kind: "creation" | "query";
  title: string;
  /** Model-relative path under /{model}/oslc/am/ — "cf/resource/", "qc/". */
  path: string;
  shapes: string[];
}

export interface OslcApiSnapshot {
  product: string;
  /** ss:version of the PCS the snapshot was read from. */
  version?: string;
  /** The model it was read from — profile types (cfprofileresource) depend on its MDGs. */
  model?: string;
  repository?: string;
  capabilities: OslcCapability[];
  /** Keyed by shape name, sorted, so the JSON diffs cleanly in git. */
  shapes: Record<string, OslcShape>;
}

export interface OslcApiChange {
  kind: "added" | "removed" | "changed";
  /** "version", "capability cf/resource/", "shape cfattribute", "cfattribute.scope" … */
  where: string;
  detail: string;
}

const text = (body: string, tag: string): string | undefined =>
  new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">").exec(body)?.[1]?.trim();

/** An RDF reference's last path segment: ".../core#Exactly-one" → "Exactly-one". */
const lastSegment = (url: string): string | undefined => url.split(/[#/]/).filter(Boolean).pop();

const ref = (body: string, tag: string): string | undefined => {
  const url = new RegExp("<" + tag + ' rdf:resource="([^"]+)"').exec(body)?.[1];
  return url ? lastSegment(url) : undefined;
};

const decode = (value: string): string =>
  value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Model-relative path: "http://localhost:8005/DemoModel/oslc/am/cf/resource/" → "cf/resource/". */
export function oslcRelativePath(url: string): string {
  const at = url.indexOf("/oslc/am/");
  return at >= 0 ? url.slice(at + "/oslc/am/".length) : url;
}

export function parseServiceProvider(xml: string): Pick<OslcApiSnapshot, "version" | "repository" | "capabilities"> {
  const capabilities: OslcCapability[] = [];
  for (const [kind, tag, pathTag] of [
    ["creation", "CreationFactory", "creation"],
    ["query", "QueryCapability", "queryBase"],
  ] as const) {
    for (const match of xml.matchAll(new RegExp(`<oslc:${tag}>([\\s\\S]*?)</oslc:${tag}>`, "g"))) {
      const body = match[1] ?? "";
      const url = new RegExp(`<oslc:${pathTag} rdf:resource="([^"]+)"`).exec(body)?.[1];
      if (!url) continue;
      capabilities.push({
        kind,
        title: decode(text(body, "dcterms:title") ?? ""),
        path: oslcRelativePath(url),
        shapes: [...body.matchAll(/<oslc:resourceShape rdf:resource="([^"]+)"/g)]
          .map(m => lastSegment(m[1] ?? ""))
          .filter((s): s is string => Boolean(s)),
      });
    }
  }
  const version = text(xml, "ss:proversion") ?? text(xml, "ss:version");
  const repository = text(xml, "ss:modelrepository");
  return { ...(version ? { version } : {}), ...(repository ? { repository } : {}), capabilities };
}

export function parseShape(name: string, xml: string): OslcShape {
  const properties: OslcProperty[] = [];
  for (const block of xml.split("<oslc:Property>").slice(1)) {
    const body = block.split("</oslc:Property>")[0] ?? "";
    const propName = text(body, "oslc:name");
    if (!propName) continue;

    const sets: OslcAllowedValueSet[] = [];
    for (const m of body.matchAll(/<oslc:AllowedValues>([\s\S]*?)<\/oslc:AllowedValues>/g)) {
      const setBody = m[1] ?? "";
      const label = text(setBody, "dcterms:description");
      sets.push({ ...(label ? { label: decode(label) } : {}), values: allowedValuesIn(setBody) });
    }
    const allowed = allowedValuesIn(body);

    const occurs = ref(body, "oslc:occurs");
    const valueType = ref(body, "oslc:valueType");
    const maxSize = text(body, "oslc:maxSize");
    // Allowed-value sets carry a dcterms:description of their own; the property's precedes them.
    const ownDescription = text(body.split("<oslc:allowedValues>")[0] ?? body, "dcterms:description");
    const valueShape = ref(body, "oslc:valueShape");
    const range = ref(body, "oslc:range");

    properties.push({
      name: propName,
      ...(occurs ? { occurs } : {}),
      required: occurs === "Exactly-one" || occurs === "One-or-many",
      readOnly: /<oslc:readOnly>true<\/oslc:readOnly>/.test(body),
      ...(valueType ? { valueType } : {}),
      ...(maxSize ? { maxSize: Number(maxSize) } : {}),
      ...(ownDescription ? { description: decode(ownDescription) } : {}),
      ...(valueShape ? { valueShape } : {}),
      ...(range ? { range } : {}),
      ...(allowed.length ? { allowedValues: allowed } : {}),
      ...(sets.length > 1 ? { allowedValueSets: sets } : {}),
    });
  }

  // The shape's own title/describes sit before the first property.
  const head = xml.split("<oslc:property>")[0] ?? xml;
  const title = text(head, "dcterms:title");
  const describes = ref(head, "oslc:describes");
  return { name, ...(title ? { title: decode(title) } : {}), ...(describes ? { describes } : {}), properties };
}

function allowedValuesIn(body: string): string[] {
  return [...body.matchAll(/<oslc:allowedValue>([\s\S]*?)<\/oslc:allowedValue>/g)].map(m => decode((m[1] ?? "").trim()));
}

/**
 * Read the whole published API: the service provider, every shape it names, and every shape
 * those reference through oslc:valueShape (cfstereotypename, resourcefeatures …), which the
 * service provider itself never lists.
 */
export async function fetchOslcApi(client: EaPcsClient, model: string): Promise<OslcApiSnapshot> {
  const get = async (path: string): Promise<string> => {
    const response = await client.request({ method: "GET", path, headers: { Accept: "application/rdf+xml" } });
    const body = typeof response.data === "string" ? response.data : String(response.data ?? "");
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`GET ${path} -> HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
    return body;
  };

  const sp = parseServiceProvider(await get(`/${model}/oslc/am/sp/`));
  const shapes: Record<string, OslcShape> = {};
  const queue = [...new Set(sp.capabilities.flatMap(c => c.shapes))];
  while (queue.length) {
    const name = queue.shift()!;
    if (shapes[name]) continue;
    const shape = withoutModelData(parseShape(name, await get(`/${model}/oslc/am/rs/${encodeURIComponent(name)}/`)));
    shapes[name] = shape;
    for (const p of shape.properties) {
      if (p.valueShape && !shapes[p.valueShape] && !queue.includes(p.valueShape)) queue.push(p.valueShape);
    }
  }

  const sorted: Record<string, OslcShape> = {};
  for (const name of Object.keys(shapes).sort()) sorted[name] = shapes[name]!;
  return {
    product: "Sparx EA Pro Cloud Server (OSLC)",
    ...(sp.version ? { version: sp.version } : {}),
    model,
    ...(sp.repository ? { repository: sp.repository } : {}),
    capabilities: sp.capabilities,
    shapes: sorted,
  };
}

/** Drop the model's user names from Person-ranged properties; keep the fact that they exist. */
export function withoutModelData(shape: OslcShape): OslcShape {
  return {
    ...shape,
    properties: shape.properties.map(p => {
      if (p.range !== "Person" || !p.allowedValues) return p;
      const { allowedValues: _names, allowedValueSets: _sets, ...rest } = p;
      return { ...rest, allowedValuesFrom: "model users" as const };
    }),
  };
}

// ── Diff ─────────────────────────────────────────────────────────────────────

const LIST_LIMIT = 12;
const listOf = (values: string[]): string =>
  values.length <= LIST_LIMIT ? values.join(", ") : `${values.slice(0, LIST_LIMIT).join(", ")} … (+${values.length - LIST_LIMIT} more)`;

function diffValues(where: string, label: string, before: string[] = [], after: string[] = []): OslcApiChange[] {
  const was = new Set(before);
  const now = new Set(after);
  const added = after.filter(v => !was.has(v));
  const removed = before.filter(v => !now.has(v));
  const out: OslcApiChange[] = [];
  if (added.length) out.push({ kind: "added", where, detail: `${label} +${added.length}: ${listOf(added)}` });
  if (removed.length) out.push({ kind: "removed", where, detail: `${label} -${removed.length}: ${listOf(removed)}` });
  return out;
}

const FLAGS = ["occurs", "readOnly", "valueType", "maxSize", "valueShape", "range", "allowedValuesFrom"] as const;

/** What changed between two snapshots, in the order a person would want to read it. */
export function diffOslcApi(before: OslcApiSnapshot | null, after: OslcApiSnapshot): OslcApiChange[] {
  if (!before) return [{ kind: "added", where: "snapshot", detail: "first snapshot — nothing to compare against" }];
  const changes: OslcApiChange[] = [];

  if (before.version !== after.version) {
    changes.push({ kind: "changed", where: "version", detail: `${before.version ?? "?"} -> ${after.version ?? "?"}` });
  }

  const capKey = (c: OslcCapability) => `${c.kind} ${c.path}`;
  const capsBefore = new Map(before.capabilities.map(c => [capKey(c), c]));
  const capsAfter = new Map(after.capabilities.map(c => [capKey(c), c]));
  for (const [key, cap] of capsAfter) {
    const old = capsBefore.get(key);
    if (!old) { changes.push({ kind: "added", where: `capability ${key}`, detail: cap.title }); continue; }
    changes.push(...diffValues(`capability ${key}`, "shapes", old.shapes, cap.shapes));
  }
  for (const [key, cap] of capsBefore) {
    if (!capsAfter.has(key)) changes.push({ kind: "removed", where: `capability ${key}`, detail: cap.title });
  }

  for (const [name, shape] of Object.entries(after.shapes)) {
    const old = before.shapes[name];
    if (!old) {
      changes.push({ kind: "added", where: `shape ${name}`, detail: `${shape.properties.length} properties: ${listOf(shape.properties.map(p => p.name))}` });
      continue;
    }
    const oldProps = new Map(old.properties.map(p => [p.name, p]));
    const newProps = new Map(shape.properties.map(p => [p.name, p]));
    for (const [propName, prop] of newProps) {
      const where = `${name}.${propName}`;
      const was = oldProps.get(propName);
      if (!was) {
        changes.push({ kind: "added", where, detail: describeProperty(prop) });
        continue;
      }
      for (const flag of FLAGS) {
        if (was[flag] !== prop[flag]) {
          changes.push({ kind: "changed", where, detail: `${flag}: ${String(was[flag] ?? "-")} -> ${String(prop[flag] ?? "-")}` });
        }
      }
      // Grouped values diff per group, so "a diagram type appeared" reads as that, not as
      // a change to one 95-entry list.
      const labels = new Set([...(was.allowedValueSets ?? []), ...(prop.allowedValueSets ?? [])].map(s => s.label ?? ""));
      if (labels.size > 1) {
        for (const label of labels) {
          const pick = (p: OslcProperty) => p.allowedValueSets?.find(s => (s.label ?? "") === label)?.values;
          changes.push(...diffValues(where, label ? `allowed values (${label})` : "allowed values", pick(was), pick(prop)));
        }
      } else {
        changes.push(...diffValues(where, "allowed values", was.allowedValues, prop.allowedValues));
      }
    }
    for (const propName of oldProps.keys()) {
      if (!newProps.has(propName)) changes.push({ kind: "removed", where: `${name}.${propName}`, detail: "property no longer published" });
    }
  }
  for (const name of Object.keys(before.shapes)) {
    if (!after.shapes[name]) changes.push({ kind: "removed", where: `shape ${name}`, detail: "shape no longer published" });
  }
  return changes;
}

function describeProperty(p: OslcProperty): string {
  const bits = [p.required ? "required" : "optional"];
  if (p.readOnly) bits.push("read-only");
  if (p.valueType) bits.push(p.valueType);
  if (p.allowedValues?.length) bits.push(`${p.allowedValues.length} allowed values`);
  return bits.join(", ");
}
