# Issue Templates

Use the ADR impact field for the relevant decision or `None`. See the
[ADR template](../../../../docs/adr/TEMPLATE.md) for what needs a decision.

## Task or chore

Example title: `Preserve provider timestamps in archive captures`.

```markdown
## Objective
The collector outcome and why the importer or operator needs it.

## Scope
Affected provider, market, job, storage contract or repository tooling.

## Acceptance criteria
- [ ] Observable outcome, including the league and date window when relevant.
- [ ] Behavior on incomplete offers, retries or existing data when affected.

## Verification
Tests, read-only coverage queries or a dry run with expected results.

## Decisions / ADR impact
None or the ADR and section affected.

## Risk / rollout
Data, schema, scheduling or deploy implications and any approval needed.
```

## Bug

Example title: `Archive import duplicates a closing price after retry`.

```markdown
## Observed
The symptom, source and affected date or job.

## Expected
The behavior that should hold, with a reference to the data or contract.

## Reproduction
Steps and a representative fixture, redacted log or payload.

## Impact
Affected markets, jobs or consumers.

## Verification
A regression test, dry run or query that proves the fix.

## Decisions / ADR impact
None or the ADR and section affected.
```

## Spike

Example title: `Measure provider coverage for Asian handicap 0`.

```markdown
## Question
The decision to make and the markets, leagues or dates to examine.

## Why now
The collection decision or dependent task it informs.

## Time box
The agreed limit for research.

## Output
Evidence in the issue, an ADR proposal or scoped follow-up tasks.

## Findings
Measured coverage, gaps, caveats and resulting decision.
```
