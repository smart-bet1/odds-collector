# GitHub review threads

Use the Smart Bet GitHub profile from `AGENTS.md` and substitute the PR number.

```bash
gh api graphql -F number=PR_NUMBER -f query='
query($number: Int!, $cursor: String) {
  repository(owner: "smart-bet1", name: "odds-collector") {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          comments(first: 10) {
            pageInfo { hasNextPage endCursor }
            nodes { body path line author { login } }
          }
        }
      }
    }
  }
}'
```

Pass `-f cursor=END_CURSOR` on later review-thread pages. When `comments.pageInfo.hasNextPage`
is true, continue from its cursor using the thread ID:

```bash
gh api graphql -f thread=THREAD_ID -f cursor=COMMENT_CURSOR -f query='
query($thread: ID!, $cursor: String!) {
  node(id: $thread) {
    ... on PullRequestReviewThread {
      comments(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { body path line author { login } }
      }
    }
  }
}'
```

Follow the reply cursor until the whole thread has been read before resolving it.

To resolve an addressed thread, substitute its ID:

```bash
gh api graphql -f thread=THREAD_ID -f query='
mutation($thread: ID!) {
  resolveReviewThread(input: {threadId: $thread}) {
    thread { isResolved }
  }
}'
```
