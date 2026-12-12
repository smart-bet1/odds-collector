import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);

function run(script, args = []) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
  return { status, output: stdout + stderr };
}

test('the checkout has a discoverable local workflow for Codex and Claude Code', () => {
  const result = run('check-agents');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /check:agents ok/);
});

const validPr = {
  title: 'chore(repo): localize review instructions',
  branch: 'chore/sma-143-local-workflow',
  body: '## Linear\n\nLinear: SMA-143\n\n## Summary\n',
};

function checkPr(overrides = {}) {
  const args = Object.entries({ ...validPr, ...overrides }).map(([key, value]) => `--${key}=${value}`);
  return run('check-pr-meta', args);
}

test('PR metadata accepts matching task IDs and treats the body as data', () => {
  const result = checkPr({ body: validPr.body + '\n--title=other\n' });
  assert.equal(result.status, 0, result.output);
});

test('PR metadata rejects a bad title, branch, missing link, and a mismatched task', () => {
  const cases = [
    [{ title: 'Add the workflow' }, /title/],
    [{ branch: 'chore/local-workflow' }, /branch/],
    [{ body: 'Linear: SMA-' }, /Linear/],
    [{ body: 'Linear: SMA-144' }, /same SMA issue/],
  ];
  for (const [overrides, message] of cases) {
    const result = checkPr(overrides);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, message);
  }
});

test('PR size allows 40 files plus the npm lockfile and rejects one additional file', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'collector-pr-size-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, stdio: 'ignore' });
  git('init', '--quiet', '--initial-branch=main');
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  git('switch', '--quiet', '-c', 'change');
  for (let index = 0; index < 40; index++) writeFileSync(join(cwd, `file-${index}`), 'test\n');
  writeFileSync(join(cwd, 'package-lock.json'), '{}\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'at limit');

  const args = ['--base', 'main', '--cwd', cwd];
  const atLimit = run('check-pr-size', args);
  assert.equal(atLimit.status, 0, atLimit.output);
  assert.match(atLimit.output, /40 of 40/);

  writeFileSync(join(cwd, 'additional'), 'test\n');
  git('add', 'additional');
  git('commit', '--quiet', '-m', 'over limit');
  const overLimit = run('check-pr-size', args);
  assert.equal(overLimit.status, 1, overLimit.output);
  assert.match(overLimit.output, /41 files changed, the limit is 40/);
});
