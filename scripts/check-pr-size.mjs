#!/usr/bin/env node
// Fails when a branch changes more than MAX_FILES files against its base: large pull requests are
// hard for agents and people to review (AGENTS.md, "Safe Delivery"). The lockfile is not counted.
// Agents run it after each commit, and CI on every pull request (.github/workflows/pr.yml); only a
// person can approve an exception, recorded with the size-exception label.
// Usage: node scripts/check-pr-size.mjs [--base <ref>] [--cwd <repo>].
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const MAX_FILES = 40;
const IGNORED = new Set(["package-lock.json"]);

const { values } = parseArgs({
  options: {
    base: { type: "string", default: "origin/main" },
    cwd: { type: "string" },
  },
});

// Three dots: only the branch's own changes since it left the base. A rename counts once.
const diff = ["-c", "diff.renameLimit=0", "diff", "--name-only", "-z", "--find-renames"];
let output;
try {
  output = execFileSync("git", [...diff, `${values.base}...HEAD`, "--"], {
    cwd: values.cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch {
  console.error(`check:pr-size: cannot diff against ${values.base}; fetch it first`);
  process.exit(1);
}
const files = output.split("\0").filter((file) => file && !IGNORED.has(file));

if (files.length <= MAX_FILES) {
  console.log(`check:pr-size: ${files.length} of ${MAX_FILES} files`);
} else {
  console.error(
    `check:pr-size: ${files.length} files changed, the limit is ${MAX_FILES} ` +
      "(package-lock.json excluded). Split the work into smaller pull requests, " +
      "or ask a person to approve an exception (recorded with the size-exception label).",
  );
  process.exit(1);
}
