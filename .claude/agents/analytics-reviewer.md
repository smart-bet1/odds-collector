---
name: analytics-reviewer
description: Read-only review of odds-collector ingestion, provider adapters and coverage reports for incorrect markets, result or kickoff handling, source attribution and misleading data. Reports findings with evidence.
tools: Read, Glob, Grep, Bash
---

# Data Reviewer

Read the binding ADRs in `docs/adr/`, the collection notes in `README.md`, and the issue criteria.
Review the changes read-only.

- **Markets:** Verify exact line, period, side, decimal odds and complete outcomes within an offer.
  Check that missing and ambiguous offers remain distinguishable from complete markets.
- **Identity:** Check provider IDs, ordered teams, competition, kickoff and final score when
  reconciling sources. Preserve unmatched and ambiguous records.
- **Time and provenance:** Keep source observation, capture time, kickoff and result availability
  distinct. Check UTC boundaries, provider calendar dates and daylight saving around fixtures.
  Verify that archives and in-play data cannot be interpreted as timely pre-match observations.
- **Coverage:** Count unique fixtures and document the denominator and date range. Check
  per-market coverage and intersections on the required lines. Preserve each offer's source and
  bookmaker when combining markets in a coverage report.
- **Tests:** Look for fixtures that exercise missing outcomes, retries, source mismatches and time
  boundaries. Run the relevant tests with disposable PostgreSQL when they exercise storage.

Report file and line, finding, severity (`blocker` / `should-fix` / `nit`) and concrete fix. End with a
one-line verdict.
