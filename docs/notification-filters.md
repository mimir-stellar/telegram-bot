# Notification Filters

## Previewing Routing Decisions

Operators can preview how a notification would be routed without calling Telegram `sendMessage`. The preview uses the same decision path as live notification delivery (feature flags, category allowlist, and destination configuration), and returns three buckets for each candidate destination:

- **matched**: destinations that would receive the notification.
- **filtered**: destinations skipped by a feature flag or category filter, with the reason.
- **unavailable**: destinations that are not configured or cannot currently receive messages.

No network call to Telegram is made during a preview, and no state is mutated.

---

The Mimir Telegram bot reads eight environment variables that gate or filter outbound Telegram notifications. Because several of their names look similar, this document specifies what each variable filters, its default value, how multiple variables interact, and how to configure common scenarios.

---

## 1. Filter Groups & Summary Table

The eight variables fall into two distinct functional layers:

1. **Coarse Boolean Feature Flags** ([`src/notifications/featureFlags.ts`](../src/notifications/featureFlags.ts)): Global and per-contract kill switches (`NOTIFY_ENABLED`, `NOTIFY_MARKET`, `NOTIFY_SQUAD`) evaluated in the poller via [`isNotificationAllowed`](../src/notifications/featureFlags.ts#L116-L127).
2. **Claim Category Allowlist** ([`src/config.ts`](../src/config.ts#L601-L628), [`src/notifications/format.ts`](../src/notifications/format.ts#L485-L493)): Five alias variables (`NOTIFY_CATEGORIES`, `NOTIFICATION_CATEGORIES`, `NOTIFY_EVENT_CATEGORIES`, `EVENT_CATEGORIES`, `CLAIM_CATEGORIES`) that populate `config.notificationCategories` and are evaluated in the formatter via [`eventAllowedByCategory`](../src/notifications/format.ts#L485-L493).

| Variable | Layer | What It Filters | Accepted Values | Default (Unset / Blank) |
| :--- | :--- | :--- | :--- | :--- |
| `NOTIFY_ENABLED` | Feature Flag (`featureFlags.enabled`) | **Master kill switch.** When `false`, suppresses all Telegram notifications from both `mimir-market` and `mimir-squad`. | `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off` (case-insensitive) | `true` |
| `NOTIFY_MARKET` | Feature Flag (`featureFlags.market`) | **`mimir-market` contract gate.** When `false`, suppresses all notifications from the market contract (`claim_created`, `claim_challenged`, `claim_resolved`, `claim_cancelled`, `market_settled`, `challenger_paid`, `fee_claimed`, `withdrawal`, `withdrawal_pending`). | `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off` (case-insensitive) | `true` |
| `NOTIFY_SQUAD` | Feature Flag (`featureFlags.squad`) | **`mimir-squad` contract gate.** When `false`, suppresses all notifications from the squad contract (`market_created`, `deposited`, `withdrawn`, `resolved`, `claimed`, `fees_claimed`). | `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off` (case-insensitive) | `true` |
| `NOTIFY_CATEGORIES` | Category Allowlist (`notificationCategories`) | **`claim_created` category allowlist (canonical name).** Restricts `mimir-market` `claim_created` notifications to claims whose `category` field matches one of the listed tokens. Does **not** filter other market events or any squad events. | Comma- and/or whitespace-separated category strings (trimmed, lowercased) | `[]` (allow all `claim_created` categories) |
| `NOTIFICATION_CATEGORIES` | Category Allowlist (`notificationCategories`) | Alias merged into `notificationCategories`; identical filtering scope to `NOTIFY_CATEGORIES`. | Comma- and/or whitespace-separated category strings | `[]` (allow all) |
| `NOTIFY_EVENT_CATEGORIES` | Category Allowlist (`notificationCategories`) | Alias merged into `notificationCategories`; identical filtering scope to `NOTIFY_CATEGORIES`. *(Despite having `EVENT` in the name, it filters only `claim_created.category`, not event names.)* | Comma- and/or whitespace-separated category strings | `[]` (allow all) |
| `EVENT_CATEGORIES` | Category Allowlist (`notificationCategories`) | Alias merged into `notificationCategories`; identical filtering scope to `NOTIFY_CATEGORIES`. *(Filters only `claim_created.category`, not event names.)* | Comma- and/or whitespace-separated category strings | `[]` (allow all) |
| `CLAIM_CATEGORIES` | Category Allowlist (`notificationCategories`) | Alias merged into `notificationCategories`; identical filtering scope to `NOTIFY_CATEGORIES`. | Comma- and/or whitespace-separated category strings | `[]` (allow all) |

---

## 2. Evaluation Order & Precedence

When a decoded on-chain event reaches `notify()` in [`src/poller.ts`](../src/poller.ts#L1601-L1828), filters are evaluated in strict order. Every stage must pass for a message to be sent:

```mermaid
flowchart TD
    A["Decoded Event (market or squad)"] --> B{"Admin or unknown payload?"}
    B -- Yes --> S1["Skip & advance cursor"]
    B -- No --> C{"1. isNotificationAllowed\nNOTIFY_ENABLED == true?"}
    C -- No --> S2["Skip (NOTIFY_* flags) & advance cursor"]
    C -- Yes --> D{"2. Source Gate\nsource == 'market' -> NOTIFY_MARKET\nsource == 'squad' -> NOTIFY_SQUAD"}
    D -- False --> S2
    D -- True --> E{"3. eventAllowedByCategory\n(inside formatEvent)"}
    E -- "event is claim_created AND\nnotificationCategories is non-empty AND\ncategory not in allowlist" --> S3["formatEvent returns null\nSkip & advance cursor"]
    E -- "All other events OR\nallowlist empty OR\ncategory matches" --> F["Send Telegram Notification"]
```

### 2.1 Precedence Between Feature Flags (`isNotificationAllowed`)

[`parseNotificationFeatureFlags`](../src/notifications/featureFlags.ts#L76-L109) parses `NOTIFY_ENABLED`, `NOTIFY_MARKET`, and `NOTIFY_SQUAD` at startup using [`parseBoolFlag`](../src/notifications/featureFlags.ts#L48-L66). Unset or whitespace-only values default to `true`. Any unrecognized token (e.g., `NOTIFY_ENABLED=maybe`) causes [`loadConfig`](../src/config.ts#L685-L774) to fail fast at boot with a `ConfigError`.

At runtime, [`isNotificationAllowed(flags, source, eventName)`](../src/notifications/featureFlags.ts#L116-L127) applies the following precedence:

1. **`NOTIFY_ENABLED` wins over everything**: If `NOTIFY_ENABLED=false`, `isNotificationAllowed` immediately returns `false` even if `NOTIFY_MARKET=true` and `NOTIFY_SQUAD=true`.
2. **Source gates (`NOTIFY_MARKET` / `NOTIFY_SQUAD`) are independent and override category filters**:
   - If `source === "market"`, `isNotificationAllowed` returns `flags.market`. When `NOTIFY_MARKET=false`, market events are skipped in `src/poller.ts` *before* `formatEvent` / `eventAllowedByCategory` is ever called. Setting `NOTIFY_CATEGORIES` cannot re-enable market notifications when `NOTIFY_MARKET=false`.
   - If `source === "squad"`, `isNotificationAllowed` returns `flags.squad`.
   - The `_eventName` parameter in `isNotificationAllowed` is currently unused; feature flags operate strictly at the global and contract-source levels.

### 2.2 Precedence & Merging Among Category Variables (`notificationCategoriesFrom`)

In [`src/config.ts`](../src/config.ts#L615-L628), `notificationCategoriesFrom()` reads all five category environment variables in the following order:

1. `NOTIFY_CATEGORIES`
2. `NOTIFICATION_CATEGORIES`
3. `NOTIFY_EVENT_CATEGORIES`
4. `EVENT_CATEGORIES`
5. `CLAIM_CATEGORIES`

**Union (not override) semantics when several are set:**
- Every variable that is set to a non-empty string is collected, joined with commas (`envValues.join(",")`), split on any run of commas or whitespace (`/[\s,]+/`), trimmed, lowercased, and deduplicated into a single set in `config.notificationCategories` ([`parseNotificationCategories`](../src/config.ts#L601-L613)).
- **Setting multiple category variables merges their values** rather than one overriding another. For example, setting `NOTIFY_CATEGORIES=crypto` and `CLAIM_CATEGORIES=sports, politics` produces `config.notificationCategories = ["crypto", "sports", "politics"]`.
- Only when **all five** variables are unset or blank does `config.notificationCategories` default to `[]` (an empty list, meaning all claim categories are allowed).

### 2.3 What `eventAllowedByCategory` Actually Filters

[`eventAllowedByCategory(config, event)`](../src/notifications/format.ts#L485-L493) is called at the top of [`formatEvent`](../src/notifications/format.ts#L495-L514):

```ts
export function eventAllowedByCategory(
  config: { notificationCategories?: readonly string[] },
  event: DecodedEvent,
): boolean {
  const categories = config.notificationCategories ?? [];
  if (categories.length === 0 || event.payload.name !== "claim_created") return true;
  const allowed = new Set(categories.map((category) => category.trim().toLowerCase()));
  return allowed.has(String(event.payload.category ?? "").trim().toLowerCase());
}
```

Key behavioral rules:
- **Only `claim_created` events carry a category check**: If `event.payload.name !== "claim_created"`, `eventAllowedByCategory` **always returns `true`**.
- **Other `mimir-market` events are never filtered by category**: On-chain events such as `claim_challenged`, `claim_resolved`, `claim_cancelled`, `market_settled`, `challenger_paid`, `fee_claimed`, `withdrawal`, and `withdrawal_pending` do not include a category field in their event payload and always pass `eventAllowedByCategory`.
- **`mimir-squad` events are never filtered by category**: Squad events (`market_created`, `deposited`, `withdrawn`, `resolved`, `claimed`, `fees_claimed`) always pass `eventAllowedByCategory`.
- **Cursor advancement**: Whenever an event is skipped—whether by `isNotificationAllowed` or `eventAllowedByCategory`—`status.eventsSkipped` increments and the poller still advances the contract cursor past the page.

---

## 3. Worked Examples

### Example 1: Only `crypto` `claim_created` claims (with or without other contracts)

#### Case 1A: Restrict `claim_created` to `crypto`, keep other market lifecycle events, and mute squad
```dotenv
NOTIFY_ENABLED=true
NOTIFY_MARKET=true
NOTIFY_SQUAD=false
NOTIFY_CATEGORIES=crypto
```
*(Ensure `NOTIFICATION_CATEGORIES`, `NOTIFY_EVENT_CATEGORIES`, `EVENT_CATEGORIES`, and `CLAIM_CATEGORIES` are unset so no extra categories are merged into the allowlist.)*

**What happens:**
- `mimir-squad` events: Blocked by `isNotificationAllowed` (`NOTIFY_SQUAD=false`).
- `mimir-market` `claim_created` with `category: "crypto"` (or `"CRYPTO"`): Passes `isNotificationAllowed` (`enabled=true`, `market=true`) and matches `eventAllowedByCategory` (`"crypto"`). **Sent.**
- `mimir-market` `claim_created` with `category: "politics"`: Blocked by `eventAllowedByCategory` (`formatEvent` returns `null`). **Skipped.**
- Other `mimir-market` events (`claim_challenged`, `claim_resolved`, `market_settled`, etc.): Pass `isNotificationAllowed` and bypass the category check in `eventAllowedByCategory` because `event.payload.name !== "claim_created"`. **Sent.**

> [!NOTE]
> Because `eventAllowedByCategory` only inspects `claim_created`, there is no environment variable that suppresses `claim_challenged` or `claim_resolved` while keeping `claim_created` enabled.

### Validation Error Codes and Source Ranges

Filter expression errors (`FilterParseError`, `FilterTokenLimitError`, `FilterDepthLimitError` in `src/notifications/filter-expr.ts`) and USDC threshold errors (`InvalidThresholdError` in `src/notifications/amount-threshold.ts`) expose:
- `code`: stable machine-readable error code (such as `FILTER_UNKNOWN_EVENT`, `FILTER_UNKNOWN_FIELD`, `FILTER_TYPE_MISMATCH`, `FILTER_OPERATOR_NOT_SUPPORTED`, `FILTER_USDC_PRECISION`, `FILTER_SYNTAX_ERROR`, `FILTER_TOKEN_LIMIT`, `FILTER_DEPTH_LIMIT`, `THRESHOLD_NEGATIVE`, `THRESHOLD_PRECISION_EXCEEDED`, `THRESHOLD_MALFORMED`).
- `range`: 0-based `{ start, end }` character span identifying the invalid token or slice in the original input without echoing the entire expression.

---

### Example 2: Squad notifications only

```dotenv
NOTIFY_ENABLED=true
NOTIFY_MARKET=false
NOTIFY_SQUAD=true
```

**What happens:**
- All `mimir-market` events (`claim_created`, `claim_resolved`, `market_settled`, etc.): Blocked immediately in the poller by `isNotificationAllowed(config.featureFlags, "market", ...)` because `NOTIFY_MARKET=false`. Even if `NOTIFY_CATEGORIES` is set, market events are still blocked.
- All notifiable `mimir-squad` events (`market_created`, `deposited`, `withdrawn`, `resolved`, `claimed`, `fees_claimed`): Pass `isNotificationAllowed` (`enabled=true`, `squad=true`) and pass `eventAllowedByCategory` (none of them is `claim_created`). **Sent.**

---

### Example 3: Everything muted except resolutions

Suppose an operator wants to silence all notifications except resolution events (`claim_resolved` / `resolved`), or wants to mute `claim_created` noise while still receiving `mimir-market` resolutions (`claim_resolved`).

#### What the built-in variables can and cannot do
1. **`isNotificationAllowed` is source-scoped, not event-name-scoped**: In [`src/notifications/featureFlags.ts`](../src/notifications/featureFlags.ts#L116-L127), `_eventName` is ignored. `NOTIFY_ENABLED`, `NOTIFY_MARKET`, and `NOTIFY_SQUAD` toggle entire contracts on or off, not individual event names like `claim_resolved` or `resolved`.
2. **`NOTIFY_EVENT_CATEGORIES` and `EVENT_CATEGORIES` do not filter by event name**: Despite their names, [`src/config.ts`](../src/config.ts#L615-L628) merges them into `config.notificationCategories`, which [`eventAllowedByCategory`](../src/notifications/format.ts#L485-L493) checks **only** against `event.payload.category` on `claim_created` events. Setting `NOTIFY_EVENT_CATEGORIES=claim_resolved` will **not** mute `claim_challenged`, `market_settled`, or `withdrawal`—it will only require `claim_created` events to have the literal category string `"claim_resolved"`.

#### Closest achievable configuration (mute squad + mute all `claim_created` announcements, keep `claim_resolved` and post-creation market events)
To mute `mimir-squad` completely and suppress all normal `claim_created` notifications on `mimir-market` while keeping `claim_resolved` (along with other post-creation market events such as challenges, settlements, and payouts) active:

```dotenv
NOTIFY_ENABLED=true
NOTIFY_MARKET=true
NOTIFY_SQUAD=false
NOTIFY_CATEGORIES=__none__
```

**What happens under this configuration:**
- **All `mimir-squad` events**: Muted by `NOTIFY_SQUAD=false` (`isNotificationAllowed` returns `false`).
- **`mimir-market` `claim_created` events**: Muted by `eventAllowedByCategory` because `config.notificationCategories` is non-empty (`["__none__"]`) and no real on-chain claim category matches `"__none__"`.
- **`mimir-market` `claim_resolved` events**: Allowed and **sent**, because `NOTIFY_ENABLED=true`, `NOTIFY_MARKET=true`, and `eventAllowedByCategory` returns `true` for every event where `event.payload.name !== "claim_created"`.
- **Other non-creation `mimir-market` events** (`claim_challenged`, `claim_cancelled`, `market_settled`, `challenger_paid`, `fee_claimed`, `withdrawal`, `withdrawal_pending`): Also pass `eventAllowedByCategory` and are **sent**, because the codebase has no per-event-type filter variable outside `claim_created`.

---

## 4. Decimal USDC Threshold Normalization

Both [`src/notifications/amount-threshold.ts`](../src/notifications/amount-threshold.ts) and [`src/notifications/filter-expr.ts`](../src/notifications/filter-expr.ts) normalize equivalent decimal USDC thresholds to 7-decimal atomic units (`bigint`) before comparison:

- **Canonical equivalence**: Equivalent decimal strings (for example `"1"`, `"01"`, `"1.0"`, `"1.00"`, and `"1.0000000"`) normalize identically via `parseUsdcThreshold` / `normalizeUsdcThreshold` and in filter expression comparisons (both explicit `USDC` / `$` literals and bare decimal literals such as `stake >= 10.50`).
- **Precision limit**: Values exceeding seven fractional digits (for example `"1.00000000"` or `"0.00000001"`) are rejected with `InvalidThresholdError` or `FilterParseError`.

---

## 5. Filter Explanation Tree (Operator Diagnostics)

[`explainFilterRule(rule, event, options?)`](../src/notifications/filter-expr.ts) explains *why* a parsed filter expression (and, optionally, the amount thresholds) allowed or denied one event. It is a dry-run diagnostic only: the live path still uses `evaluateFilterRule` and `meetsThreshold`, whose exports and semantics are unchanged.

The tree mirrors the rule and its expression AST:

| Node `kind` | When present | Meaning |
| :--- | :--- | :--- |
| `rule` | Always (root) | Final decision. `matched` and the top-level `reason` always equal `evaluateFilterRule` / `evaluateFilterDryRun`. |
| `event-name` | The rule names an event | Whether the event is the named one. |
| `and` / `or` | Logical operators in the condition | Children are the left and right operands, in source order. |
| `comparison` | Each predicate in the condition | `matched`, `predicate-false`, or `missing-field`. |
| `threshold` | `options.thresholds` is given | Amount threshold check, evaluated after the expression as in the live path. |

Each node carries `matched`, an `outcome` (`matched`, `event-name-mismatch`, `missing-field`, `predicate-false`, `below-threshold`, `not-configured`, `not-evaluated`) and a short `reason`. Branches the live evaluator short-circuits (the right side of a failed `and` or a matched `or`, the condition after an event-name mismatch, the threshold after a failed expression) are reported as `not-evaluated`, so the tree shows exactly what the live path looked at. Output is deterministic and JSON-serializable (no `bigint` values).

`renderFilterExplanation(explanation)` renders the tree as indented plain text, one line per node. For the rule `claim_challenged where (stake >= 100 USDC and challenger != "G…") or claimId == 42` with a 10 USDC challenge threshold, against a synthetic 25 USDC challenge on claim 7:

```text
✗ [rule] rule failed (predicate-false): event denied
  ✓ [event-name] event is claim_challenged
  ✗ [or] or: neither side matched
    ✗ [and] and: left side failed; right side not evaluated
      ✗ [comparison] stake >= 100 USDC: false
      - [comparison] challenger != <redacted>: not evaluated
    ✗ [comparison] claimId == 42: false
  - [threshold] amount threshold: not evaluated
```

### 5.1 Privacy

Reasons never contain payload values: no addresses, claim titles, summaries, questions, categories, or amounts from the event. String literals written in the rule (which may hold an address, a chat or route identity, or message text) are shown as `<redacted>`. Only schema field names, operators, numeric literals, USDC amounts written in the rule, configured threshold minimums, and the rule's own (schema-validated) event name appear. On an event-name mismatch the event's actual name is not echoed.

### 5.2 Bounds

| Option | Default | Minimum | Effect |
| :--- | :--- | :--- | :--- |
| `maxNodes` | `MAX_EXPLANATION_NODES` (64) | 1 | Nodes kept, in pre-order. |
| `maxDepth` | `MAX_EXPLANATION_DEPTH` (32) | 0 | Levels kept below the root. |
| `maxReasonLength` | `MAX_EXPLANATION_REASON_LENGTH` (96) | 8 | Characters per `reason`; longer reasons end in `…`. |

Dropped subtrees are counted in the parent's `omitted` field and `truncated` is set to `true`; truncation never changes `matched` or `reason`. Invalid values (`NaN`, `Infinity`) fall back to the default and values below the minimum are raised to it. The defaults fit the largest expression the parser accepts (`MAX_FILTER_TOKENS`, a left-deep chain of 24 comparisons) without truncation.
## 4. Filter Expression Unit & Type Rules (`src/notifications/filter-expr.ts`)

[`parseFilterExpression`](../src/notifications/filter-expr.ts) validates field types and unit compatibility at parse time (before live polling starts) and rejects mixed-unit comparisons with a `FilterParseError`:

- **USDC atomic amount fields** (`stake`, `amount`, `totalPaid`, `totalFees`, `owedToChallengers`, `dust`, `gross`, `fee`, `net`, `poolA`, `poolB`): accept USDC literals (`100 USDC`, `$25.50`) or bare numbers (`100`, scaled to 7-decimal atomic USDC units).
- **Identifiers, ledger numbers, and numeric parameters** (`claimId`, `marketId`, `ledger`, `deadline`, `feeBps`, `confidence`, `winnerSide`, `side`, `result`): accept plain numbers only. Comparing them with USDC literals (`100 USDC`, `$10`) is rejected as a mixed-unit comparison, both when an event name is specified and when `where ...` omits the event name.
- **Non-USDC integer fields** (`shares` on `deposited`): accept integer numbers only (evaluated without USDC scaling). Comparing `shares` with a USDC literal or a fractional number is rejected at parse time.
## 4. Atomic Filter Configuration Reloads

For programmatic filter sets combining typed filter expressions ([`src/notifications/filter-expr.ts`](../src/notifications/filter-expr.ts)) and integer USDC amount thresholds ([`src/notifications/amount-threshold.ts`](../src/notifications/amount-threshold.ts)), [`src/notifications/filter-reload.ts`](../src/notifications/filter-reload.ts) provides atomic configuration reloads:

- **`compileFilterConfig(candidate, version?)`**: Validates the entire candidate configuration (every expression in `expressions` and every threshold in `thresholds`) upfront and returns a frozen `CompiledFilterSet`. If any field is invalid, it throws `FilterConfigValidationError` with all collected `issues`—partial configurations are never produced.
- **`AtomicFilterReloader`**:
  - `reload(candidate)` compiles and validates the full candidate before performing a single atomic reference swap to the new `CompiledFilterSet`. On failure, it returns `{ ok: false, applied: false, error, filterSet }` and retains the previous working filter set unchanged (version does not increment).
  - `reloadOrThrow(candidate)` performs the same atomic swap and throws `FilterConfigValidationError` on failure while retaining the previous working filter set.
  - `matches(event)` evaluates an event against the active immutable snapshot via `evaluateFilterSet` (requires `meetsThreshold` and, when `rules` is non-empty, at least one matching `FilterRule`).
## 4. Per-Route Notification Filter Overrides

For multi-route deployments that combine typed filter expressions ([`src/notifications/filter-expr.ts`](../src/notifications/filter-expr.ts)) and USDC amount thresholds ([`src/notifications/amount-threshold.ts`](../src/notifications/amount-threshold.ts)), [`src/notifications/route-filters.ts`](../src/notifications/route-filters.ts) provides per-route filter overrides via `compileRouteFilters(config, options?)`.

Equivalent decimal USDC thresholds (for example `"1"`, `"01"`, `"1.0"`, `"1.00"`, and `"1.0000000"`) are normalized identically to 7-decimal atomic units before comparison in `parseUsdcThreshold` / `normalizeUsdcThreshold` and in filter expression comparisons (including explicit `USDC` / `$` literals and bare decimal literals such as `stake >= 10.50`). Values exceeding seven fractional digits (such as `"1.00000000"` or `"0.00000001"`) are rejected with `InvalidThresholdError` or `FilterParseError`.

### 4.1 Precedence Rules

When `registry.evaluate(routeId, event)` runs for a route:

1. **Invalid override isolation**: If the route's override failed validation at compile time, it is isolated in `registry.invalidRoutes` and never affects other routes or the global policy.
   - Under the default `invalidRouteFallback: "global"`, the affected route falls back to the compiled global policy (`overrideStatus: "invalid_fallback_global"`).
   - Under `invalidRouteFallback: "deny"`, the affected route fails closed (`allowed: false`, `reason: "invalid_override_denied"`).
2. **Route kill switch (`enabled: false`)**: Suppresses all events for that route regardless of global rules (`reason: "route_disabled"`).
3. **Effective thresholds**:
   - `mode: "merge"` *(default)*: Route threshold fields (`marketChallenge`, `squadDeposit`) override the corresponding global threshold fields when explicitly set (including `"0"` / `0n` to disable a global threshold for that route). Unspecified fields inherit from the global policy.
   - `mode: "replace"`: Route thresholds completely replace global thresholds for that route.
4. **Effective filter expressions**:
   - `mode: "merge"` *(default)*: Global expressions (if non-empty) **and** route expressions (if non-empty) must both match. Within a single expression list, matching any rule satisfies that list (OR semantics).
   - `mode: "replace"`: Route expressions completely replace global expressions for that route.

### 4.2 Example Configuration

```ts
import { compileRouteFilters } from "./notifications/route-filters.js";

const registry = compileRouteFilters({
  global: {
    thresholds: { marketChallenge: "20", squadDeposit: "50" },
    expressions: ["claim_challenged", "deposited", "claim_created where category == 'crypto'"],
  },
  routes: {
    "whale-chat": {
      // mode: "merge" (default) — raises marketChallenge to 100 USDC, inherits squadDeposit = 50 USDC
      thresholds: { marketChallenge: "100" },
    },
    "firehose": {
      // mode: "replace" — ignores global thresholds and expressions for this route
      mode: "replace",
    },
    "muted-chat": {
      enabled: false,
    },
  },
});
```


---

## 4. Filter Dry-Run Report Over Local Archive

Operators can simulate and preview the effect of proposed filter expressions and USDC amount thresholds against locally recorded historical events before altering live bot deployments.

The filter dry-run report (`runFilterDryRunReport` in [`src/notifications/filter-dry-run.ts`](../src/notifications/filter-dry-run.ts)) reads events from a local event archive (`events-*.jsonl`), parses expressions using the production parser (`parseFilterExpression`), and aggregates match vs. rejection statistics grouped by reason without modifying live state or sending notifications:

- **Matching counts**: Events satisfying all configured filter rules and amount thresholds.
- **Rejection counts by reason**:
  - `name_mismatch`: Event payload name does not match the rule's target event name.
  - `condition_unmet`: Event matched the target name but failed the condition (e.g. `stake < 100 USDC`).
  - `threshold_unmet`: Event failed integer USDC amount thresholds (`marketChallenge` or `squadDeposit`).
  - `unknown_payload`: Payload is unknown, admin, or untyped.
  - `malformed`: Event payload is corrupt or unparseable.
- **Breakdown by event name**: Per-event-name counts of total, matched, and rejected events.
## 4. Compiled Notification Filters (Schema Versioning & Fingerprinting)

The notification filtering subsystem supports typed filter expressions ([`src/notifications/filter-expr.ts`](../src/notifications/filter-expr.ts)) and integer USDC amount thresholds ([`src/notifications/amount-threshold.ts`](../src/notifications/amount-threshold.ts)). Filter rules can be compiled ahead of time into immutable, versioned, and fingerprinted objects.

### 4.1 Schema Normalization and Fingerprint Digests

Every compiled filter rule attaches a normalized schema version (`FILTER_SCHEMA_VERSION = 1`) and a deterministic SHA-256 fingerprint digest (`schemaDigest` / `digest` / `fingerprint`):

- **Order-Independent Normalization**: Event schemas and field definitions are sorted alphabetically and canonicalized prior to hashing, ensuring that harmless declaration or key reordering does not alter the digest.
- **Payload Schema Fingerprint**:
  - Event-specific rules (e.g. `claim_challenged where stake >= 100 USDC`) carry an `eventDigest` fingerprinting the target event payload schema (`EVENT_PAYLOAD_SCHEMAS[eventName]`).
  - Global rules without an explicit event name carry a `registryDigest` covering the full schema registry.

### 4.2 Detecting Stale Compiled Rules

When contract schemas evolve or new fields/types are introduced, compiled rules can be verified for freshness via `isFilterRuleStale` or `rule.isStale()`:

```ts
import { compileFilterExpression, isFilterRuleStale } from "./notifications/filter-expr.js";

const rule = compileFilterExpression("claim_challenged where stake >= 100 USDC");

// Check freshness against current schema definitions:
const isStale = isFilterRuleStale(rule); // false

// If the event schema changes (e.g. fields added, removed, or type modified):
const modifiedSchemas = { ... };
isFilterRuleStale(rule, modifiedSchemas); // true (SCHEMA_DIGEST_MISMATCH)
```

Staleness checks identify:
- **`UNCOMPILED_RULE`**: Rules lacking version or digest metadata.
- **`VERSION_MISMATCH`**: Schema version bumped incompatibly.
- **`UNKNOWN_EVENT`**: Event removed from the schema registry.
- **`SCHEMA_DIGEST_MISMATCH`**: Payload fields added, removed, or altered.
- **`CONDITION_VALIDATION_FAILED`**: Fields referenced by the filter condition are no longer compatible.

### 4.3 Amount Threshold Compilation

Configured amount thresholds (`marketChallenge`, `squadDeposit`) can also be compiled into equivalent versioned filter rules using `compileAmountThresholdFilters(thresholds)`:

```ts
import { compileAmountThresholdFilters } from "./notifications/amount-threshold.js";

const rules = compileAmountThresholdFilters({
  marketChallenge: 100_000_000n, // 10 USDC
  squadDeposit: 50_000_000n,     // 5 USDC
});

// Each returned rule is a CompiledFilterRule with attached schemaVersion, digest, and evaluate() helper.
```
