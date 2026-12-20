# Ontology

A Databricks Unity Ontology-style semantic layer for infinitum-revenue. It
defines in one place what the billing objects are, how they connect and how
each KPI is computed. Agents and reports read these definitions instead of
guessing table names or rewriting formulas.

Status (built incrementally, see `../PROGRESS-12h.md`):

| Piece | State |
|---|---|
| Registry: object types, link types, metrics, write validation, versioning, snapshots | done (`src/ontology/registry.ts`) |
| Revenue domain seed | done (`src/ontology/revenue.ts`) |
| Object/link store with persistence, search, traversal | done (`src/ontology/store.ts`) |
| Metric evaluation (group-by, scoped) | done (`src/ontology/metrics.ts`) |
| Lineage and impact analysis | not yet |
| Action types, policies, dry-run, hash-chained audit | not yet |
| HTTP / agent tool surface | not yet |

## Object types

`registerObjectType({ apiName, primaryKey, properties, description?, tags?, metadata? })`

- `apiName` is PascalCase. Properties are camelCase or snake_case.
- Property types: `string`, `integer`, `number`, `boolean`, `timestamp`
  (ISO-8601 string), `enum` (needs `values`), `json`.
- The primary key must be a `string` or `integer` property and is always required.
- `pii: true` marks personal data. Such properties cannot be used to group a metric.
  Later, column policies will hide them.
- New types start at `schemaVersion` 1.

`updateObjectType(def, { allowBreaking? })` replaces the schema and bumps `schemaVersion`.
Adding an optional property or an enum value is additive. These changes are breaking:

- removing or retyping a property
- removing an enum value
- making a property required, or adding a new required one
- changing the primary key

A breaking change is refused unless you pass `allowBreaking`. It is refused
even with `allowBreaking` if a link's foreign key or a metric still uses the
removed or retyped property.

`deprecateObjectType(name, reason, replacedBy?)` hides the type from default
listings and blocks new links and metrics on it. Existing definitions keep working.

### Validating writes

Use `validateObject(type, obj, { partial? })` to get a list of issues, or
`assertValidObject` to throw `OntologyValidationError` instead. Validation rejects:

- unknown properties
- values of the wrong type, including bad enum values, unsafe integers,
  non-finite numbers and unparseable timestamps
- missing required properties (on create)
- `null` in a required property
- on a patch (`partial: true`), any change to the primary key

## Link types

`registerLinkType({ apiName, sourceType, targetType, cardinality, direction?, foreignKey?, description? })`

- `cardinality` is one of `one-to-one`, `one-to-many`, `many-to-one`, `many-to-many`.
- `direction` is `directed` (the default) or `bidirectional`.
- `foreignKey: { side, property }` says the link is backed by a column on one
  side that holds the other side's primary key. The column's type must match
  that key's type.
- A single column can only point at one object. So the side that holds the
  column cannot be the "many" end. For example, a `one-to-many` link cannot use
  a foreign key on the source.
- Both endpoint types must be registered and not deprecated.

## Metrics

Each metric has exactly one canonical computation. Registering the same name
twice fails. `updateMetric` replaces the computation, bumps `version` and
records the old computation in the changelog.

Computation kinds:

- `aggregate`: `{ objectType, fn: sum|count|avg|min|max|count_distinct, property?, filter? }`.
  `sum` and `avg` need a numeric property. `count` takes no property.
- `ratio`: `{ numerator, denominator }` (metric names)
- `product`: `{ factors: [...] }` (at least 2 metric names)
- `scale`: `{ metric, factor }`

Filters are `{ property, op, value }`. Supported ops: `eq`, `neq`, `gt`,
`gte`, `lt`, `lte`, `in`, `is_null`, `not_null`. Filters can be combined with
`and`, `or` and `not`, nested up to 8 deep. Each value is type-checked against
its property, and ordering ops only work on ordered types.

Composite metrics can only reference registered, non-deprecated metrics.
Self-references and cycles are refused. `groupableBy` is allowed only when the
whole computation is over a single object type. Grouping by `json` or `pii`
properties is refused.

### Evaluating metrics (`MetricEngine`)

`new MetricEngine(db, registry).evaluate(name, { groupBy?, where? })` computes
a metric from the objects in the store. It returns
`{ metric, version, unit, groupBy, total, groups: [{ key, value }], formula, warnings }`.

- Each `aggregate` compiles to one parameterised SQL query over
  `ontology_objects`, combining the metric's own filter with the caller's
  `where` (AND). Composite metrics evaluate their parts with the same grouping
  and scope, then combine them group by group.
- `groupBy` may only use the metric's `groupableBy` properties: at most 3, no
  duplicates, and at most 1000 groups. Groups are ordered by key. `total` is
  always the ungrouped value over the scoped population.
- `where` is a governed filter on the metric's base object type. It narrows
  the population; it cannot change the formula.
- Empty populations: `sum`, `count` and `count_distinct` give 0, while
  `avg`, `min` and `max` give `null`. Division by zero gives `null`, so LTV is
  `null`, not infinite, while churn is 0. If a group is missing from one part
  of a composite metric, that part takes its empty value.
- `min`/`max` of a timestamp gives epoch milliseconds.
- Deprecated metrics still evaluate, but with a warning. `formula` expands the
  canonical computation down to aggregates, for example
  ARR = `(sum(Subscription.monthlyAmountCents | status in ["active","past_due"])) x 12`.
- `evaluateMany(names, query)` evaluates 1 to 20 metrics with the same query.

## Revenue domain (`buildRevenueOntology()`)

Object types:

| Object type | Source | Primary key |
|---|---|---|
| Customer | `orgs` | `id` |
| Plan | `src/catalog.ts` | `id` |
| Subscription | `subscriptions` | `id` |
| Invoice | Stripe invoices | `id` |
| Payment | `payments` | `paymentIntentId` |
| UsageRecord | `usage_events` | `id` |

Subscription also has a derived `monthlyAmountCents` property: the plan price
× quantity (when billed per seat), normalised to one month.

Links (all bidirectional, all foreign-key backed):

- Customer `has_subscription` Subscription (1:N)
- Subscription `on_plan` Plan (N:1)
- Invoice `billed_to` Customer (N:1)
- Payment `settles` Invoice (N:1)
- UsageRecord `for_subscription` Subscription (N:1)

Metrics:

| Metric | Computation |
|---|---|
| `mrr` | sum of `monthlyAmountCents` over active and past_due subscriptions |
| `arr` | `mrr` × 12 |
| `paying_customers` | distinct `orgId` over active and past_due subscriptions |
| `churned_subscriptions` | count of canceled subscriptions |
| `paid_subscriptions` | count of active, past_due, unpaid and canceled subscriptions |
| `churn_rate` | `churned_subscriptions` / `paid_subscriptions` |
| `arpa` | `mrr` / `paying_customers` |
| `ltv` | `arpa` / `churn_rate` |

`mrr`, `arr`, `churn_rate` and `ltv` are tagged `kpi`. `churn_rate` is a
lifetime ratio for now; a period window comes with the metric engine.

## Changelog and persistence

Every registration, update and deprecation adds a frozen changelog entry:
`{ at, kind, apiName, version, change, detail? }`.

`toJSON()` returns a `infinitum.ontology.registry` v1 snapshot.
`OntologyRegistry.fromJSON()` loads it back and re-validates everything in
dependency order. It rejects:

- snapshots with a different format or format version
- dangling links
- duplicate names
- unresolved or cyclic metric references

## Extending

1. Add or change definitions in `src/ontology/revenue.ts`, or in a new
   `register*Ontology(reg)` function for another product.
2. Add tests next to `test/ontology/registry.test.ts` and `test/ontology/store.test.ts`. `npm test` runs
   everything under `test/`.
3. For a breaking schema change, use `updateObjectType(..., { allowBreaking: true })`.
   First fix any links or metrics that the change would strand.
