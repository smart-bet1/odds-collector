# ADR-NNN: [Title]

**Status:** Proposed | Accepted | Accepted, amended by ADR-NNN | Deprecated | Superseded by ADR-NNN
**Date:** YYYY-MM-DD
**Deciders:** [names]

## Context

[The problem and the forces at play.]

## Options Considered

[Each option with its main trade-offs.]

## Decision

[What we do.]

## Consequences

- Positive: …
- Negative: …

## Enforcement

[How compliance is verified: a checker, lint rule, test, or reviewer agent. "None" is allowed but
must be said.]

---

### When an ADR is required

- Choosing or replacing a framework, datastore, queue or hosting platform
- A new external data provider (sports data, odds feeds) or AI provider
- Changes to the meaning of captured prices, timestamps or results
- Changes to the contract used by the Smart Bet importer
- Architectural boundary changes between collection, storage and delivery

### Status and lifecycle

- **Proposed** — committed and binding for new code, but still under team discussion. It may be
  edited in place by a PR; agents follow its current text. Changing a Proposed decision means
  editing the ADR in the same PR as (or before) the code that depends on the change.
- **Accepted** — final. A changed decision is a new ADR that supersedes or amends it. Only these
  edits are allowed:
  - the status line: the status itself, its "amended by" list, and a note after `;` naming a
    later ADR that fills a gap this one left open (e.g. a tool its "Not Decided Here" left to a
    new ADR). The note is not an amendment; it is removed with that ADR if the team rejects it;
- **Accepted, amended by ADR-NNN** — still binding, except where the newer ADR changes it. The
  newer ADR names the sections it amends and wins where they disagree. Use it when a decision
  needs a narrow change; replace the whole ADR (supersede) when most of it changes. The status is
  set when the amending ADR is committed, so a Proposed amendment is binding like any Proposed
  ADR; if the team rejects it, the status is reverted in the same PR that removes it. Several
  amendments are listed in order: "Accepted, amended by ADR-NNN, ADR-MMM". Each new ADR adds its
  row to the register, [README.md](README.md), and an amendment updates both ADRs' rows there.
- **Deprecated / Superseded by ADR-NNN** — no longer binding.

Every other ADR is binding for new code. Read an amended ADR together with the ADRs that amend it.

Only the team moves an ADR from Proposed to Accepted; agents do not.
