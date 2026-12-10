# Issue Templates

Section headings are fixed so agents and humans can find them. Delete a section only where the
template marks it optional.

## Feature

Title: the user outcome, e.g. `Users can backtest a strategy over a date range`.

```markdown
## Goal
What changes for the user and why it matters.

## Context
Source: research, user feedback, competitor behavior (links).

## Scope
- Included behavior

## Out of scope
- Explicit exclusions

## Acceptance criteria
- [ ] Observable criterion
- [ ] Observable criterion

## Decisions / ADR impact
"None", or the new ADR, or the ADR it amends and the section, e.g. "New ADR amending ADR-005,
'Sessions and the web app'". See docs/adr/TEMPLATE.md, "When an ADR is required".

## Open questions
- Product or data questions still to answer (optional)
```

## Task

Also used for `type:chore` (tooling, dependencies, CI).

Title: the atomic deliverable, imperative, e.g. `Add odds-history table and ingestion job`.

```markdown
## Objective
The technical deliverable and the Feature behavior it enables.

## Scope
Affected apps/packages and surfaces.

## Acceptance criteria
- [ ] Required behavior
- [ ] Compatibility, migration or flag constraint

## Verification
Commands and evidence that prove the criteria (tests, screenshots, query output).

## Decisions / ADR impact
"None", or the new ADR, or the ADR it amends and the section, e.g. "New ADR amending ADR-005,
'Sessions and the web app'". See docs/adr/TEMPLATE.md, "When an ADR is required".

## Risk / rollout
Feature flag, migration, data backfill, or "no runtime impact".

+++ Agent notes

Implementation plan, files, edge cases (optional).

+++
```

## Bug

Title: the symptom, e.g. `Backtest ROI ignores voided bets`.

```markdown
## Observed
What happens. Include the exact error text.

## Expected
What should happen and the source of truth for it.

## Reproduction
1. Steps, data, environment

## Impact
Who is affected and how badly.

## Verification
How the fix is proven (a failing test first, where possible).

## Decisions / ADR impact
"None", or the new ADR, or the ADR it amends and the section, e.g. "New ADR amending ADR-005,
'Sessions and the web app'". See docs/adr/TEMPLATE.md, "When an ADR is required".
```

## Spike

Title: the question, e.g. `Spike: choose a sports-data provider for football odds history`.

```markdown
## Question
The decision to be made.

## Why now
What is blocked on it.

## Time box
e.g. 1 day.

## Output
ADR draft / comparison in the issue / follow-up issues.

## Findings
Filled in when done.
```
