import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../deploy/web-deploy.sh', import.meta.url));
const oldDigest = `sha256:${'a'.repeat(64)}`;
const newDigest = `sha256:${'b'.repeat(64)}`;
const image = 'ghcr.io/smart-bet1/odds-collector';
const hasFlock = spawnSync('flock', ['--version']).status === 0;

const fakeDocker = `#!/usr/bin/env bash
set -euo pipefail
repo=${image}
case "$1" in
  buildx)
    test "$4" = "$repo:dev"
    cat tag
    ;;
  pull)
    echo "pull $3" >> calls
    ;;
  compose)
    shift
    while [[ "$1" == "--env-file" || "$1" == "-f" ]]; do shift 2; done
    case "$1" in
      ps) echo worker ;;
      up)
        test "$*" = "up --detach --pull never web-worker"
        echo "start $ODDS_COLLECTOR_DIGEST" >> calls
        printf '%s' "$ODDS_COLLECTOR_DIGEST" > running
        ;;
      *) exit 2 ;;
    esac
    ;;
  inspect)
    digest=$(<running)
    running=true
    if [[ -f fails && $(<fails) == "$digest" ]]; then running=false; fi
    case "$3" in
      '{{.State.Running}} {{.Config.Image}}') echo "$running $repo@$digest" ;;
      '{{.State.StartedAt}}') echo "2026-01-01T00:00:00Z" ;;
      '{{.State.Running}} {{.State.StartedAt}}') echo "$running 2026-01-01T00:00:00Z" ;;
      *) exit 2 ;;
    esac
    ;;
  logs) echo '{"event":"web_worker_started"}' ;;
  *) exit 2 ;;
esac
`;

function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'odds-web-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), fakeDocker, { mode: 0o755 });
  const write = (file, value) => writeFileSync(join(dir, file), value);
  write('calls', '');
  write('running', oldDigest);
  write('tag', newDigest);
  return {
    write,
    read: (file) => readFileSync(join(dir, file), 'utf8'),
    run: () => spawnSync('bash', [script, dir], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    }),
  };
}

test('deploys a new digest once and records the running release', { skip: !hasFlock }, (t) => {
  const server = install(t);
  const result = server.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(server.read('calls'), `pull ${image}@${newDigest}\nstart ${newDigest}\n`);
  assert.equal(server.read('state/web-release.env'), `ODDS_COLLECTOR_DIGEST=${newDigest}\n`);

  server.write('calls', '');
  const next = server.run();
  assert.equal(next.status, 0, next.stderr);
  assert.equal(server.read('calls'), '');
});

test('returns to the previous digest when the new worker stops during startup', { skip: !hasFlock }, (t) => {
  const server = install(t);
  server.write('fails', newDigest);
  const result = server.run();
  assert.equal(result.status, 1, result.stderr);
  assert.equal(server.read('running'), oldDigest);
  assert.equal(server.read('calls'), `pull ${image}@${newDigest}\nstart ${newDigest}\nstart ${oldDigest}\n`);
  assert.equal(server.read('state/web-release.env'), `ODDS_COLLECTOR_DIGEST=${oldDigest}\n`);

  server.write('calls', '');
  assert.equal(server.run().status, 0);
  assert.equal(server.read('calls'), '');
});

test('records a healthy container left by an interrupted deployment', { skip: !hasFlock }, (t) => {
  const server = install(t);
  server.write('tag', oldDigest);
  assert.equal(server.run().status, 0);
  server.write('tag', newDigest);
  server.write('running', newDigest);

  const result = server.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(server.read('state/web-release.env'), `ODDS_COLLECTOR_DIGEST=${newDigest}\n`);
  assert.equal(server.read('calls'), '');
});

test('does not pull or start a container when GHCR returns an invalid digest', { skip: !hasFlock }, (t) => {
  const server = install(t);
  server.write('tag', 'invalid');
  const result = server.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid digest/);
  assert.equal(server.read('calls'), '');
});
