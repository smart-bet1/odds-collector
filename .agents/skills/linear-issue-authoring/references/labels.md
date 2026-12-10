# Label Catalog

Controlled labels for team `SMA`. Use only these; changing the catalog is a PR to this file plus
the matching change in Linear. Exactly one `type:*` label per issue; `area:*` may repeat.

The catalog must match Linear. If a label is missing in Linear, report it instead of creating it
unasked.

## Type (exactly one)

| Label | Use for |
|---|---|
| `type:feature` | User-visible outcome; parent of tasks |
| `type:task` | Atomic implementation slice |
| `type:bug` | Defect against expected behavior |
| `type:spike` | Time-boxed research ending in a decision |
| `type:chore` | Tooling, dependencies, CI, repo hygiene |

## Area (one or more)

| Label | Scope |
|---|---|
| `area:web` | User-facing web app |
| `area:api` | Backend API |
| `area:data` | Sports data ingestion, odds history, data quality |
| `area:analytics` | Strategy engine, filters, backtests, statistics |
| `area:ai` | LLM features: hints, explanations, NL strategies |
| `area:alerts` | Notifications (Telegram, push, email) |
| `area:billing` | Subscriptions and payments |
| `area:infra` | Hosting, CI/CD, observability |
| `area:docs` | Product docs, ADRs, agent instructions |

## Flags

| Label | Meaning |
|---|---|
| `agent-ready` | Fully specified; an agent can start without questions |
| `needs-decision` | Blocked on a product or architecture decision |
