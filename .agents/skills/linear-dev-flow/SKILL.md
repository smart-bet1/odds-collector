---
name: linear-dev-flow
description: Run the odds-collector development workflow for any requested change, including docs and requests without an SMA issue number. Search Linear before edits, then implement the task and take its draft pull request through CI.
---

# Linear Development Flow

## Start in Linear

- Use only `linear-smartbet` and confirm the `smart-bet` workspace via `whoami` or `get_workspace`
  before any Linear operation. Missing access blocks the workflow.
- Before creating a branch or editing repository files, identify the `SMA-*` task. When the
  request has no issue number, search team `SMA` with `list_issues`. When no task fits, use
  [linear-issue-authoring](../linear-issue-authoring/SKILL.md) and create one if authorized.
  For a typo or an explicit local-only request, follow the agreed scope.
- Read the issue and its discussion. Implement from a `type:task`, `type:bug` or `type:chore`.
  Check the expected result and verification against the
  [issue template](../linear-issue-authoring/references/templates.md). Resolve ambiguities about
  markets, coverage or data contracts with the user.
- Before changes to providers, storage or the Smart Bet import contract, check the
  [ADR rules](../../../docs/adr/TEMPLATE.md) and the binding decisions in `docs/adr/`.
  Flag unresolved decisions or a mismatch with the issue before implementing.

## Implement and verify

- Use the existing task worktree for an open draft PR. For new work, fetch `origin/main` and
  create a `{type}/sma-{n}-{slug}` branch without tracking `origin/main`. Move the issue to
  `In Progress` and assign it to the current user if unassigned.
- Read the nearest `AGENTS.md`. Keep work scoped to the issue and the PR within 40 changed files.
  Run `npm run check:pr-size` after committing. A `size-exception` needs human approval.
- Prove the criteria with scoped checks, then run `npm run check:agents` and `npm test` on the
  Node version in `.nvmrc`. For database behavior use `ODDS_TEST_DATABASE_URL` with a fresh
  disposable PostgreSQL 17 database per run, as in the Image workflow. Record any skips.
- For substantive changes, especially implementation, CI or agent instructions, get a fresh
  read-only `code-reviewer` review. Use `analytics-reviewer` for ingestion, provider or coverage
  logic and `adr-validator` for architecture or dependency decisions as applicable. Run at most
  one reviewer at a time. If review is unavailable, inspect the diff yourself and disclose it.
  Fix blockers and recheck the change before pushing.

## Deliver

- Use the isolated GitHub profile and repository verified in `AGENTS.md`. First push with
  `git push -u origin HEAD`, then use the task branch upstream.
- Open or update the draft PR. Use a Conventional Commit title and the PR template with
  `Linear: SMA-{n}` matching the branch. Run [check-pr](../check-pr/SKILL.md) to terminal CI.
- Move the issue to `In Review` when the PR and checks are ready. Post one concise update with
  the link and evidence. For an issue that needs a file such as a coverage report, attach it
  through `linear-smartbet`: call `prepare_file_upload`, upload the bytes with the returned headers
  and include the returned markup in `save_comment`. Verify the attachment in `list_comments`.
- Leave merge and the `Done` transition to the human reviewer or GitHub integration.
