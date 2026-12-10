#!/usr/bin/env node
// Fails when a pull request breaks AGENTS.md "Git Conventions": the title (which squash merge makes
// the commit on main) is not a Conventional Commit, the branch is not `{type}/sma-N-slug`, or the
// description has no `Linear: SMA-N` line. CI passes the values as quoted arguments read from
// environment variables, never interpolated into the script: anyone opening a PR writes them.
// Usage: node scripts/check-pr-meta.mjs --title <title> --branch <ref> --body <text>
import { parseArgs } from "node:util";

const TYPES = "feat|fix|refactor|test|docs|infra|chore";
const TITLE = new RegExp(`^(?:${TYPES})(?:\\([a-z0-9-]+\\))?!?: \\S.*$`);
const BRANCH = new RegExp(`^(?:${TYPES})/sma-(\\d+)(?:-[a-z0-9]+)+$`);
const LINEAR = /^Linear: SMA-(\d+)[ \t]*\r?$/gm;

const { values } = parseArgs({
  options: {
    title: { type: "string", default: "" },
    branch: { type: "string", default: "" },
    body: { type: "string", default: "" },
  },
});
const { title, branch, body } = values;

const problems = [];
if (!TITLE.test(title)) {
  problems.push(
    `title "${title}" is not "type(scope): description" with type one of ${TYPES.replaceAll("|", ", ")}`,
  );
}
const branchIssue = BRANCH.exec(branch)?.[1];
const linkedIssues = [...body.matchAll(LINEAR)];
if (!branchIssue) {
  problems.push(`branch "${branch}" is not "{type}/sma-{number}-{slug}" in lower case`);
}
if (linkedIssues.length !== 1) {
  problems.push('the description must have exactly one line "Linear: SMA-{number}"');
} else if (branchIssue && linkedIssues[0][1] !== branchIssue) {
  problems.push("the branch and description must name the same SMA issue");
}

if (problems.length === 0) {
  console.log("check:pr-meta: title, branch and Linear link follow AGENTS.md");
} else {
  for (const problem of problems) console.error(`check:pr-meta: ${problem}`);
  console.error('See AGENTS.md, "Git Conventions". Edit the pull request to fix it.');
  process.exit(1);
}
