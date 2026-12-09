# odds-collector

Use the shared [Linear development flow](https://github.com/smart-bet1/smart-bet/blob/main/.agents/skills/linear-dev-flow/SKILL.md) for changes to this repository. Link the Smart Bet Linear issue in the pull request. A human reviews and merges the pull request into `main`.

## Shared dev deployment

Follow [SMA-31](https://linear.app/smart-bet/issue/SMA-31/deploy-the-dev-stand-from-main-with-demo-data-only).

`Linear → pull request → CI → human merge to main → GitHub Actions publishes to GHCR → dev pulls the image`

Install the timer and deployment script from `main`. The timer resolves the `:dev` tag set by this repository's successful `main` workflow and starts the web worker by digest. Use the digest from the workflow summary for a manual rollback.

Keep local builds on the local machine. Never run a local build on shared dev, transfer a local image to it, or build an image on the server. If the published image is unavailable, wait for the successful `main` run before deploying the change.
