---
name: linear-dev-flow
description: Run the odds-collector development workflow for any requested change, including docs and requests without an SMA issue number. Search Linear before edits, then implement the task and take its draft pull request through CI.
---

# Linear Development Flow

Linear is the source of intent and delivery state; GitHub is the source of code, review and CI
evidence. Keep both truthful and quiet.

## 1. Establish the Work Item

- Before creating a branch or editing any repository file, identify the `SMA-*` task. When the
  request has no issue number, search team `SMA` with `list_issues`. When no task fits, use
  [linear-issue-authoring](../linear-issue-authoring/SKILL.md) and get approval to create one
  unless already authorized. For a typo or an explicit local-only request, follow the agreed scope.
- Use only `linear-smartbet` and confirm the `smart-bet` workspace with `whoami` or
  `get_workspace` before proceeding. Missing access blocks the workflow. Read the issue with
  `get_issue` and its discussion with `list_comments`.
- Check the [issue template](../linear-issue-authoring/references/templates.md).
  If acceptance criteria or verification are missing, normalize it with `linear-issue-authoring`
  first, or ask. Do not invent requirements.
- Implement from a `type:task`, `type:bug` or `type:chore` issue. A `type:feature` is split into
  tasks first.
- Check the ADR impact before writing code. Compare the plan with docs/adr/TEMPLATE.md, "When an
  ADR is required", and with every binding ADR in `docs/adr/` (read an amended ADR with its
  amendments). Work that falls under that list or changes a binding decision needs an ADR.
  Write it before the code or in the same PR as a Proposed ADR or one that
  amends the existing ADR. An Accepted ADR is never edited; a Proposed one may be edited in place
  (TEMPLATE.md, "Status and lifecycle"). Ask the user first when an ADR is needed or the issue's
  `Decisions / ADR impact` section disagrees with what you find; when the section is missing and
  the answer is "None", say so in the summary below and go on.
- Summarize the objective, criteria, ADR impact and blockers back to the user before editing.

## 2. Start

- Branch from fresh `origin/main` **without tracking it**:
  `git fetch origin && git switch --no-track -c {type}/sma-{n}-{slug} origin/main`.
  For isolated work use the worktree location configured for your client:
  `git worktree add --no-track -b {type}/sma-{n}-{slug} <worktree-path> origin/main`.
  Why: a branch created from `origin/main` tracks it by default, so a plain `git push` would push
  to `main`. Without branch protection nothing stops that.
- The first push sets the branch's own upstream: `git push -u origin HEAD`. Use that upstream
  for later pushes. Only the task branch is pushed by agents.
- Move the issue to `In Progress` and assign it to the current user if unassigned.

## 3. Implement

- Work against the acceptance criteria. Write the test that proves a criterion before or alongside
  the code.
- Keep the change atomic. If unrelated problems appear, note them as follow-up issues instead of
  fixing them in this branch.
- Keep the PR within the 40-file limit (AGENTS.md): run `npm run check:pr-size`
  after each commit, since it counts committed changes only. If the work will not fit, stop at a
  point that builds and passes, propose the split to the user, and move the rest to a new issue.
  Never decide on an exception yourself: only a person approves one. Add the `size-exception`
  label only after asking the user for this PR (say how many files and why the work cannot be
  split) and getting an explicit yes; never infer it from an earlier approval.
- Read the nearest `AGENTS.md` before editing each area.

## 4. Verify

Run the smallest checks that prove each criterion, then `npm run check:agents` and `npm test`
on the Node version in `.nvmrc`. For database behavior, set `ODDS_TEST_DATABASE_URL` to a fresh
disposable PostgreSQL 17 database for each run, as in the Image workflow. Record passing,
failing and skipped checks.

Independent review, before opening a PR and before pushing a non-trivial update to it, for any
change outside `docs/` (agent instructions and skills count):

- Run the `code-reviewer` subagent on the whole diff as a new subagent, not a fork, so it starts
  without your context. Give it the issue's goal, acceptance criteria and the draft PR
  description, not your own reasoning.
- If independent review is unavailable, review the whole diff yourself and disclose that in
  the PR.
- Fix every `blocker`. Fix every `should-fix`, or say in the PR why it is not fixed. Re-run the
  checks, then the reviewer once more. If blockers remain after the second round, stop and ask
  the user.
- When a review finding is a kind of mistake that recurs (also found on an earlier PR), or that
  `code-reviewer` missed and a person or bot caught, prevent the repeat in the same PR: a checker
  or lint rule when it can be decided mechanically, else a Library Rule for a library surprise,
  else a short bullet in `.claude/agents/code-reviewer.md` that names the kind of mistake, not
  this instance. If a checker would not fit this PR, add the bullet now and open a follow-up
  issue for the checker.

Further required reviews before the PR is marked ready:

- Changes to ingestion, provider adapters or coverage measurements: run the `analytics-reviewer`
  subagent and fix its blockers.
- New dependencies, new modules or cross-module imports: run the `adr-validator` subagent. It and
  `code-reviewer`'s ADR check are the backstop for the ADR check in step 1, not a replacement.

## 5. Open the PR

- Title `type(scope): description`; body from `.github/pull_request_template.md` with
  `Linear: SMA-{n}`.
- Use the GitHub profile and repository verified in `AGENTS.md`. Open with
  `gh pr create --draft --assignee @me`.
- Move the issue to `In Review` when the PR is ready for review.
- Run [check-pr](../check-pr/SKILL.md) until checks are terminal and actionable review comments are
  handled.
- Never merge, never enable auto-merge.

## 6. Comment Only on Events

Comment on the issue only for a meaningful event: ready for review (with PR link and evidence),
a scope or design change, a blocker appearing or resolved, or completion. One concise comment per
event; no progress chatter.

When a deliverable includes a file for reviewers, keep the summary and findings in the issue
description and attach the file in the relevant issue comment. Via `linear-smartbet`, call
`prepare_file_upload`, PUT the raw bytes to the returned URL with the returned headers, and
include the returned Markdown in `save_comment`. Use `list_comments` to verify the filename in
the saved comment's `attachments`.

Format:

```markdown
**Status:** …
**Evidence:** PR #…, checks run …
**Next:** who does what
```

## 7. Done

`Done` is set when the PR is merged (GitHub integration or the merger). If the issue's acceptance
criteria are only partly met by the merge, say what remains and open a follow-up.

## Output

Report: issue, branch, PR URL, verification evidence, Linear status, next owner.
