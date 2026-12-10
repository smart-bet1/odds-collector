---
name: check-pr
description: >
  Checks a GitHub pull request for unresolved review comments, failing status checks, and
  incomplete PR descriptions. Waits for pending checks to complete, categorizes issues as
  actionable or informational, and optionally fixes and resolves them. Use when the user
  wants to check a PR, address review feedback, or prepare a change for review.
license: MIT
compatibility: Requires git and gh (GitHub CLI) installed and authenticated.
allowed-tools: Bash(gh:*) Bash(git:*)
---

# Check PR

Analyze a GitHub pull request for review comments, status checks, and description completeness, then help address any issues found.

## Inputs

- **PR number** (optional): If not provided, detect the PR for the current branch.

## Instructions

Use the Smart Bet `GH_CONFIG_DIR` and repository from `AGENTS.md` before calling `gh`.

### 1. Identify the PR

If a number was provided, use it. Otherwise, detect it:

```bash
gh pr view --json number -q .number
```

Key fields: `number`, `headRefName`, `headRefOid`.

### 2. Fetch PR details

```bash
gh pr view <PR_NUMBER> --json title,body,state,reviews,comments,headRefName,headRefOid,statusCheckRollup,mergeable,mergeStateStatus
gh api repos/{owner}/{repo}/pulls/<PR_NUMBER>/comments
```

### 3. Wait for pending checks

Wait for terminal status checks. Poll every 30 seconds while they run and inspect workflow runs
when a check stalls.

Poll `statusCheckRollup` from `gh pr view` for the current PR head. If the required workflows have
yet to appear, check that GitHub has scheduled them before reporting a result.

### 4. Analyze the PR

Once all checks are complete, evaluate these areas:

#### A. Status Checks

- Are all CI checks passing?
- If any are failing, identify which ones and the failure reason.
- Check `mergeable` and `mergeStateStatus`. Wait for GitHub to finish computing an unknown
  state. Address conflicts or report the specific remaining merge blocker before handing off.

#### B. PR Description

- Is the description complete and follows team conventions?
- Are all required sections filled in?
- Are there TODOs or placeholders that need updating?

#### C. Review Comments

- Inline code review comments that need addressing.
- Bot review comments (linters, CodeRabbit, Claude or Codex review bots).
- Human reviewer comments.

#### D. General Comments

- Discussion comments on the PR.
- Bot comments (deploy previews, etc.) — usually informational.

Evaluate the checks and reviews that actually exist for the current PR head. Do not treat an absent optional review provider as a missing check.

### 5. Categorize issues

For each issue found, categorize as:

| Category              | Meaning                                                           |
| --------------------- | ----------------------------------------------------------------- |
| **Actionable**        | Code changes, test improvements, or fixes needed                  |
| **Informational**     | Verification notes, questions, or FYIs that don't require changes |
| **Already addressed** | Issues that appear to be resolved by subsequent commits           |

### 6. Report findings

Present a summary table:

| Area          | Issue                         | Status        | Action Needed                  |
| ------------- | ----------------------------- | ------------- | ------------------------------ |
| Status Checks | CI build failing              | Failing       | Fix type error in `src/api.ts` |
| Review        | "Add null check" — @reviewer  | Actionable    | Add guard clause               |
| Description   | TODO placeholder in test plan | Actionable    | Fill in test plan              |
| Review        | "Looks good" — @teammate      | Informational | None                           |

### 7. Fix issues (if requested)

If there are actionable items:

1. Work in the worktree that has the PR's branch checked out — git refuses a second worktree for a branch already checked out — or, when none has it, create one under `.worktrees/`. Never switch branches in the primary checkout.
2. Fix the actionable items. Ask the user first only when a fix would change the PR's scope or contradicts the issue. When a review comment shows a kind of mistake that recurs or that `code-reviewer` missed, add the prevention in the same fix, as `linear-dev-flow` ("Verify") describes.
3. Make the fixes, then stage tracked files only (no `git add -A`) and commit with a Conventional Commits message (`type(scope): subject`) — the `type` and `scope` reflect what actually changed:

```bash
git add <files>
git commit -m "fix(<scope>): address review feedback"
git push
```

### 8. Resolve review threads

After addressing comments, resolve the corresponding review threads.

Fetch unresolved thread IDs (paginate if needed — see [the GraphQL reference](references/graphql-queries.md)):

```bash
gh api graphql -f query='
query($cursor: String) {
  repository(owner: "smart-bet1", name: "odds-collector") {
    pullRequest(number: PR_NUMBER) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          comments(first: 1) {
            nodes { body path author { login } }
          }
        }
      }
    }
  }
}'
```

If `hasNextPage` is true, repeat with `-f cursor=ENDCURSOR` to get remaining threads.

Then resolve threads that have been addressed or are informational:

```bash
gh api graphql -f query='
mutation {
  resolveReviewThread(input: {threadId: "THREAD_ID"}) {
    thread { isResolved }
  }
}'
```

Batch multiple resolutions into a single mutation using aliases (`t1`, `t2`, etc.).

### 9. Multiple PRs

If checking a chain of PRs, process them sequentially.

## Output format

Summarize:

- PR title and current state
- Status checks summary (passing/failing/pending)
- Total issues found
- Actionable items with descriptions
- Items that can be ignored with reasons
- Recommended next steps
