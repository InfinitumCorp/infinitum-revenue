// Ontology model types (Databricks Unity Ontology style).
// Object Types describe governed business entities, Link Types describe how
// they connect, Metric Definitions give each KPI exactly one canonical
// computation. Everything is plain JSON so it can be persisted and served to
// agents unchanged.

export type PropertyType = "string" | "integer" | "number" | "boolean" | "timestamp" | "enum" | "json";

export interface PropertyDef {
  type: PropertyType;
  /** Must be present on every write (create). Primary keys are always required. */
  required?: boolean;
  /** Allowed values when type is "enum". */
  values?: string[];
  description?: string;
  /** Personal data: column-level policies hide these unless granted. */
  pii?: boolean;
  tags?: string[];
}

export interface Deprecation {
  reason: string;
  at: string;
  replacedBy?: string;
}

export interface ObjectTypeDef {
  /** PascalCase, e.g. "Customer". */
  apiName: string;
  displayName?: string;
  description?: string;
  primaryKey: string;
  properties: Record<string, PropertyDef>;
  tags?: string[];
  metadata?: Record<string, string>;
}

export interface ObjectType extends ObjectTypeDef {
  schemaVersion: number;
  registeredAt: string;
  updatedAt: string;
  deprecated?: Deprecation;
}

/**
 * one-to-many: one source links to many targets, each target has at most one source.
 * many-to-one: many sources link to one target, each source has at most one target.
 */
export type Cardinality = "one-to-one" | "one-to-many" | "many-to-one" | "many-to-many";

export interface LinkTypeDef {
  /** snake_case verb phrase, e.g. "has_subscription". */
  apiName: string;
  sourceType: string;
  targetType: string;
  cardinality: Cardinality;
  /** directed links traverse source->target only unless asked; bidirectional both ways. */
  direction?: "directed" | "bidirectional";
  /** Optional backing foreign key: a property on one side holding the other side's primary key. */
  foreignKey?: { side: "source" | "target"; property: string };
  description?: string;
}

export interface LinkType extends LinkTypeDef {
  direction: "directed" | "bidirectional";
  version: number;
  registeredAt: string;
  updatedAt: string;
  deprecated?: Deprecation;
}

export type FilterOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "is_null" | "not_null";

export type Filter =
  | { property: string; op: FilterOp; value?: unknown }
  | { and: Filter[] }
  | { or: Filter[] }
  | { not: Filter };

export type AggregateKind = "sum" | "count" | "avg" | "min" | "max" | "count_distinct";

/** How a metric is computed. Composite kinds reference other registered metrics by name. */
export type MetricComputation =
  | { kind: "aggregate"; objectType: string; fn: AggregateKind; property?: string; filter?: Filter }
  | { kind: "ratio"; numerator: string; denominator: string }
  | { kind: "product"; factors: string[] }
  | { kind: "scale"; metric: string; factor: number };

export type MetricUnit = "cents" | "count" | "ratio" | "percent" | "months" | "number";

export interface MetricDef {
  /** snake_case, e.g. "mrr". */
  apiName: string;
  displayName?: string;
  description: string;
  unit: MetricUnit;
  computation: MetricComputation;
  /** Properties of the base object type the metric may be grouped by. */
  groupableBy?: string[];
  owner?: string;
  tags?: string[];
}

export interface Metric extends MetricDef {
  version: number;
  registeredAt: string;
  updatedAt: string;
  deprecated?: Deprecation;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ChangeLogEntry {
  at: string;
  kind: "object_type" | "link_type" | "metric";
  apiName: string;
  version: number;
  change: "registered" | "updated" | "deprecated";
  /** Human-readable summary of what changed (property diff etc). */
  detail?: string[];
}

export interface RegistrySnapshot {
  format: "infinitum.ontology.registry";
  formatVersion: 1;
  objectTypes: ObjectType[];
  linkTypes: LinkType[];
  metrics: Metric[];
  changelog: ChangeLogEntry[];
}
