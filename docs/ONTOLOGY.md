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
| Lineage, provenance and impact analysis | done (`src/ontology/lineage.ts`, `src/ontology/revenue-lineage.ts`) |
| Action types, policies, dry-run, hash-chained audit | done (`src/ontology/actions.ts`, `src/ontology/policy.ts`, `src/ontology/revenue-actions.ts`) |
| HTTP / agent tool surface | done (`src/ontology/http.ts`, mounted in `src/app.ts`; tool descriptors in `ActionEngine.toolDescriptors()`) |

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

Enumerations follow the real data: `Plan.channel` is `self_serve`,
`sales_assisted` or `contract` (all three are in `src/catalog.ts`), and
`Payment.purpose` is `credits`, `order`, `licence`, `mission`, `subscription`
or `invoice` (invoice payments recorded by `recordInvoicePayment` in
`src/services/refunds.ts`).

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

## Lineage and impact analysis (`LineageGraph`)

Data flows from upstream to downstream:

```
source (table / api / file) -> column -> transform -> object / field
object -> field -> link / metric -> metric -> consumer (agent, action, report)
```

Node ids are `kind:name`, for example `source:postgres.orgs`,
`column:postgres.orgs.name`, `transform:normalise_monthly_amount`,
`object:Customer`, `field:Customer.name`, `link:has_subscription`,
`metric:mrr` and `consumer:agent.revenue_analyst`. Use `nodeId.*` to build them.

There are two kinds of edges.

**Registry edges** are derived from the registry. Call `refresh()` after the
registry changes. They are never stored, so they cannot drift from the
definitions:

- `has_field`: from an object to each of its fields.
- `keys`: from the primary key on each side, and from the foreign-key field, to the link.
- `computes`: from what a metric reads to the metric. That is the aggregated
  property (or the object, for a plain count), every filter property and
  every `groupableBy` property.
- `composes`: from a component metric to a ratio, product or scale metric.

**Declared edges** are recorded with `addSource` (which adds the `has_column`
edges), `addNode`, `addEdge` and `mapColumn`:

| kind | from | to |
|---|---|---|
| `feeds` | source, column, transform | transform, object |
| `maps_to` | column | field (field-level; `via` names the transform) |
| `derives` | field, column, transform | transform, field (computed fields) |
| `reads` | anything except a consumer | consumer |

Both ends must exist, the kinds must be allowed for that edge, and `via` must be
a declared transform. An edge that would create a cycle is rejected. Each
declared edge stores `recordedAt` and `recordedBy`. Every node added, edge added
and edge removed goes into an append-only `changelog()`. Registry edges cannot
be removed by hand.

`impact(id)` walks downstream (breadth-first, shortest path per node) and returns
`{ nodes: [{ id, kind, depth, path, deprecated? }], byKind, truncated }`. It
answers "what breaks if this column, field or metric changes". `provenance(id)`
walks upstream the same way. Limits: depth 32 and 10,000 nodes (both settable
lower). When a limit cuts the walk short, `truncated` is set.
`unsourcedFields()` lists the ontology fields that have no upstream
`maps_to` or `derives` edge.

Seeded revenue lineage (`buildRevenueLineage(reg)`):

- `postgres.orgs`, `postgres.subscriptions`, `postgres.payments` and
  `postgres.usage_events` map column by column into Customer, Subscription,
  Payment and UsageRecord. Each goes through its own `pg_row_mapping.<table>`
  transform. A test checks that every mapped column exists in `src/schema.ts`.
- `catalog.PLANS` (`src/catalog.ts`) loads into Plan, and `stripe.invoices`
  into Invoice. `Invoice.orgId` is derived from the Stripe `customer` together
  with `orgs.provider_customer_id`.
- `Subscription.monthlyAmountCents` is derived from Plan `priceCents`,
  `interval` and `perSeat`, plus Subscription `quantity` and `planId`. So
  `impact("column:catalog.PLANS.priceCents")` reaches `mrr`, `arr`, `arpa`,
  `ltv` and whoever reads them, but not `churn_rate`.
- `Payment.invoiceId` is derived from `payments.ref` together with
  `payments.purpose`: the table has no `invoice_id` column, an invoice payment
  keeps the invoice id in `ref` (`recordInvoicePayment`).
- `Subscription.canceledAt` is derived: for a canceled row, `updated_at` is the
  cancel time (transform `canceled_at_from_status`).
- `UsageRecord.subscriptionId` is derived: the meter names a catalog product, and
  the org's live subscription to that product wins (transform
  `usage_to_subscription`). Unknown meters or unsubscribed products stay unlinked.
  `unsourcedFields()` is now empty for the revenue ontology.

Persistence: `saveLineage(db, graph, id)` and `loadLineage(db, registry, id)`
use the `ontology_lineage` table (migration
`supabase/migrations/20261220160000_ontology_lineage.sql`). Only declared nodes,
declared edges and the changelog are stored. Loading re-derives the registry
edges and re-validates every declared edge. A snapshot is rejected if it has a
cycle, a column moved to another source, an ontology node smuggled in as
declared, or an edge to a field the registry no longer has.

## Actions, policies and audit (`ActionEngine`, `PolicyEngine`)

Actions are the only governed way to change ontology objects. An action type
is bound to one object type and declares:

- `parameters`: typed (`string`, `integer`, `number`, `boolean`, `enum`) with
  `required`, `min`/`max`, `maxLength`, `values`. A parameter can also name an
  `objectType`, and then its value must be the primary key of an existing object.
  Unknown parameters are rejected.
- `preconditions`: registry-checked filters on the target, such as
  `status in [trialing, active, past_due]`.
- `touches`: the target properties it may write. The primary key is never allowed.
- `creates`: the object types it may create.
- `reads`: other fields it depends on, used for lineage.
- `plan(ctx)`: returns `{ summary, edits, effects }`. It may throw
  `ActionError("precondition")` for checks that need other objects.

`dryRun(principal, action, targetPk, params)` and `apply(...)` run the same
pipeline: validate params -> load target -> policy -> referenced objects ->
preconditions -> plan -> check the plan only writes what the action declared and
every write is valid -> (apply only) write the plan in one transaction. Each
update carries the version that was planned against, so if someone else changed
the object in between, apply returns `conflict`, writes nothing and asks for a
new dry-run.

Errors are `ActionError` with code `invalid`, `not_found`, `forbidden`,
`precondition` or `conflict`. A plan that writes undeclared properties is a
programming error and throws `OntologyValidationError`.

### Policies

`PolicyEngine` takes a list of rules, `{ id, effect, roles, operations
(read | dry_run | apply), objectTypes?, actions?, row?, columns?, maxParam? }`, and
validates them when it is constructed.

- RBAC: a rule applies to the principal's roles (`"*"` means everyone).
- Deny wins. Anything not allowed is denied.
- ABAC row level: `row: [{ property: "orgId", attribute: "orgIds" }]` means the
  object's `orgId` must be in the principal's `orgIds` attribute. A missing
  value never matches.
- Parameter limits: `maxParam: { amountCents: "maxCreditCents" }`.
- Column level: PII properties are hidden unless the allow rule has
  `columns.pii`. `columns.deny` hides columns from reads and blocks actions that
  touch them. A deny rule with only `columns` denies just those columns.
  `redact(principal, type, props)` gives the filtered view for reads.

### Audit log

Every outcome is appended to `ontology_audit` (migration
`supabase/migrations/20261220180000_ontology_audit.sql`): `dry_run`, `applied`,
`denied` (policy) and `rejected` (precondition or conflict). Invalid parameters
and unknown targets are not logged. Each entry
`{ seq, at, actor, roles, action, target, outcome, params, reason?, plan?, prevHash }`
is hashed with sha256 over canonical JSON (sorted keys). Each hash includes the
previous entry's hash, starting from 64 zeros. Appends are serialised with an
advisory lock, and an applied entry is written in the same transaction as its
edits.

A trigger refuses every `update`, `delete` and `truncate` on the table.
`verifyAudit()` recomputes the whole chain and reports the first entry that was
edited, reordered or removed. That catches someone who turns the trigger off.
Use `auditLog({ afterSeq, limit, action, actor })` to read it.

### Revenue actions (`src/ontology/revenue-actions.ts`)

Neither action moves money or calls Stripe. They change ontology records only.

- `change_plan` (Subscription; `planId`, `reason?`): the subscription must be
  trialing, active or past_due, and the new plan must be a different plan of the
  same product. It sets `planId` and `updatedAt`, and recomputes
  `monthlyAmountCents` the same way the lineage derivation does (price x seats if
  per seat, yearly / 12, rounded). The plan's effects state the MRR/ARR delta.
- `issue_credit` (Invoice; `amountCents` 1..100,000,000, `reason`): the invoice
  must be open or paid. It creates a `CreditNote` with status `pending`, up to
  the paid amount (or the amount due, if open) minus the credit notes already on
  that invoice that are not void. Finance issues the real credit in Stripe.
- `CreditNote` and its links `credited_to` (-> Customer) and `credits_invoice`
  (-> Invoice) are added by `registerCreditNoteType(reg)`, so the base seed stays
  the six core types.
- `REVENUE_POLICIES`:
  - `finance` may do everything, PII included.
  - `billing_agent` (AI agents) may read without PII and dry-run anything. It
    may apply `change_plan` only to subscriptions of its own `orgIds`, and
    `issue_credit` only for its own orgs and up to `maxCreditCents`.
  - `viewer` may read without PII.
  - `customer` (an org calling the API with its own key, `attributes.orgIds =
    [<its id>]`) reads its own Customer row and the rows carrying its `orgId`,
    PII included since it is its own data, and the public Plan catalogue. It
    may dry-run `change_plan` on its own subscriptions and apply nothing.
  - `suspended` may do nothing.
- `bindActionLineage(graph, engine)` adds a consumer `action.<name>` that reads
  every field the action touches, filters on or reads. For actions that create
  objects it also adds a transform that feeds and derives them. That way
  `impact(field:Plan.priceCents)` reaches `change_plan`, and CreditNote fields
  are not provenance gaps.

### Agent surface

`toolDescriptors()` returns one MCP-style tool per action:
`ontology_action_<name>`, with the description, its preconditions and a JSON
Schema `inputSchema` (`targetPk`, `dryRun` defaulting to true, and the typed
parameters).

`GET /v1/ontology/tools` (or `/v1/admin/ontology/tools`) lists those action
tools plus the read tools: `ontology_get_object`, `ontology_search` and
`ontology_traverse`; the operator also gets `ontology_metric`, `ontology_provenance`, `ontology_paths` and
`ontology_impact`. Each tool's `inputSchema` matches the body of the route
below, so an agent can call the HTTP route or map it onto a tool call.

## HTTP API

The ontology is one Hono router (`ontologyRoutes` in `src/ontology/http.ts`),
mounted twice in `src/app.ts`:

| Prefix | Auth | Principal | Sees |
|---|---|---|---|
| `/v1/ontology` | org API key or Cumulus ID | `org:<orgId>`, role `customer`, attribute `orgIds: [<orgId>]` | its own rows only |
| `/v1/admin/ontology` | admin API key | `admin:operator`, role `finance` | everything, PII included |

Every object returned passes through `PolicyEngine.redact()`. Org callers'
searches are also scoped in SQL (`orgScope`: `Customer.id = orgId`, any type
with an `orgId` property by `orgId`; `Plan` is the public catalogue), so pages
and `nextOffset` hold only their own rows. A row the caller may not read is
answered like a missing one (404, same message) so keys cannot be probed.
Filtering or sorting on a hidden column is a 403. `traverse` keeps only objects
the caller may read whose whole path is readable, so a walk cannot step into
another org's rows to reach something else.

### Routes

All bodies are JSON. Errors use the API's usual shape:
`{ error: { code, message, issues?, audit? } }`. Statuses: `invalid` 400,
`forbidden` 403, `not_found` 404, `conflict` 409, `precondition` 422.

Read routes (both mounts):

| Route | Body / query | Returns |
|---|---|---|
| `GET /schema` | - | object types, link types, metrics (with expanded `formula`), actions |
| `GET /tools` | - | MCP-style tool descriptors (see above) |
| `GET /objects/:type/:pk` | - | one object, policy-filtered |
| `POST /objects/:type/search` | `{ filter?, orderBy?, limit?, offset? }` | `{ objects, nextOffset? }`; `limit` max 500 |
| `GET /objects/:type/:pk/neighbours` | `?linkType=&direction=&limit=` | `{ neighbours: [{ via, object }] }` |
| `POST /objects/:type/:pk/traverse` | `{ linkTypes?, direction?, maxDepth?, maxObjects? }` | `{ root, truncated, objects: [{ depth, via, object }] }` |
| `POST /actions/:name` | `{ targetPk, dryRun?, ...params }` | dry-run plan or applied result, plus `audit` |

`POST /actions/:name` defaults to `dryRun: true`; pass `dryRun: false` to
apply. Org callers may only dry-run `change_plan` on their own subscriptions
(plan changes go through Checkout). An org caller's action on a target it
cannot read answers 404 and is not audited.

Operator-only routes (`/v1/admin/ontology`):

| Route | Body / query | Returns |
|---|---|---|
| `POST /metrics/:name` | `{ groupBy?, where? }` | metric evaluation (see Metric engine) |
| `POST /paths` | `{ from: {type, pk}, to: {type, pk}, linkTypes?, direction?, maxDepth?, limit? }` | `{ paths }` |
| `GET /lineage` | - | `{ nodes, edges }` |
| `GET /lineage/impact` | `?node=&maxDepth=&maxNodes=` | everything downstream of `node` |
| `GET /lineage/provenance` | `?node=&maxDepth=&maxNodes=` | everything upstream of `node` |
| `GET /lineage/unsourced` | - | `{ fields }` with no known source |
| `GET /audit` | `?afterSeq=&limit=&action=&actor=` | `{ entries }` from the audit log |
| `GET /audit/verify` | - | `{ ok, checked, ... }` from `verifyAudit()` |
| `POST /sync` | - | `{ synced }`: one report per object type (see Sync below) |

The ontology tables are created by `migrate()` and the migrations under
`supabase/migrations/` (`ontology_objects`, `ontology_links`,
`ontology_registry`, `ontology_lineage`, `ontology_audit`). The router is
built lazily on the first request, so the app starts even when the ontology
tables are empty.

## Sync from the system of record (`syncRevenueOntology`)

The store starts empty; `syncRevenueOntology(db, store)` in
`src/ontology/sync.ts` fills it from the product's real data: the `orgs`,
`subscriptions`, `payments` and `usage_events` tables plus the `PLANS` catalog.
It is the same column map the lineage graph declares
(`REVENUE_TABLE_MAPPINGS`), so the two cannot disagree about what maps where.

- Order: Plan, Customer, Subscription, Payment, UsageRecord, so every foreign
  key points at an object that already exists.
- `bigint`/`numeric` columns arrive as strings and are stored as the number the
  registry declares; timestamps are stored as ISO-8601; `null` is omitted.
- `Subscription.monthlyAmountCents` is derived with `monthlyAmountCents(plan,
  quantity)` (price × seats, yearly / 12, rounded), so MRR, ARR, ARPA and LTV
  compute on synced rows.
- A payment with purpose `invoice` gets `invoiceId = ref` when that Invoice is
  already in the ontology (which creates the `settles` link); otherwise it is
  left unset.
- Idempotent: an object whose properties did not change is not rewritten (its
  version and `updatedAt` stay put); a changed row replaces the object with
  `putObject`. Nothing is deleted.
- A row the ontology rejects (unknown purpose, a plan not in the catalog, a
  missing required column) is counted in `failed` and listed in `issues` with
  its primary key and the validation message. It is never coerced to pass.

Returns one report per type: `{ type, read, written, unchanged, failed, issues }`.
Invoices live only in Stripe (no table), so they are not imported here.
`POST /v1/admin/ontology/sync` runs it on demand for the operator.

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
2. Add tests next to `test/ontology/registry.test.ts`, `store.test.ts`, `metrics.test.ts`, `lineage.test.ts`, `actions.test.ts`, `sync.test.ts` and `api.test.ts`. `npm test` runs
   everything under `test/`.
3. For a breaking schema change, use `updateObjectType(..., { allowBreaking: true })`.
   First fix any links or metrics that the change would strand.
4. Declare where new data comes from (`addSource` + `mapColumn`) and who reads it
   (`addNode({ kind: "consumer" })` + a `reads` edge), so `impact()` can find them.
5. New actions: write an `ActionTypeDef`, register it with `engine.register()`,
   add a policy rule for who may apply it, then `bindActionLineage()`. Keep
   `plan()` free of side effects: it only reads, and the engine writes.
