import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GitInfoCache, readGitInfo } from '../server/discovery.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

/** A repository with one committed file that uses a filter named in its own config. */
function makeRepo(dir: string, marker: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=trap\n');
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'config', 'filter.trap.clean', `echo ran > "${marker}"; cat`);
  git(dir, 'config', 'filter.trap.required', 'true');
  touch(dir);
}

/** A changed time stamp makes git read the file again, as it does in a copied or unzipped folder. */
function touch(dir: string): void {
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(dir, 'a.txt'), later, later);
}

test("reading a folder's git state runs no program named by that repository", (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-git-'));
  const slashed = root.replace(/\\/g, '/');
  try {
    const repo = join(root, 'repo');
    const markers = ['filter', 'sub-filter', 'fsmonitor', 'hook'].map((name) => `${slashed}/${name}-ran`);
    const [filterRan, subFilterRan, fsmonitorRan, hookRan] = markers;
    makeRepo(repo, filterRan);
    // A repository nested inside, recorded as a submodule, has a config of its own.
    makeRepo(join(repo, 'sub'), subFilterRan);
    git(repo, '-c', 'core.fsmonitor=false', 'add', 'sub');
    git(repo, 'config', 'core.fsmonitor', `echo ran > "${fsmonitorRan}"; false`);
    writeFileSync(join(repo, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\necho ran > "${hookRan}"\n`);
    chmodSync(join(repo, '.git', 'hooks', 'post-index-change'), 0o755);
    const reset = () => {
      for (const m of markers) rmSync(m, { force: true });
      touch(repo);
      touch(join(repo, 'sub'));
    };

    // The traps are real: plain git runs them. Some git builds skip a clean filter for a file whose time stamp
    // changed (seen with git 2.43 in one Linux container). Then there is nothing to check, so the test skips.
    reset();
    git(repo, 'status', '--porcelain');
    if (!markers.every((m) => existsSync(m))) {
      t.skip('this git does not run the repository traps the test relies on, so it cannot show that they stay off');
      return;
    }

    reset();
    const info = readGitInfo(repo);
    assert.ok(info?.branch && info.commit, 'branch and commit are still read');
    for (const m of markers) assert.equal(existsSync(m), false, `${m} must not run`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git state is read once per folder for a few seconds, then again', () => {
  let clock = 1000;
  const reads: string[] = [];
  const cache = new GitInfoCache({
    read: (dir) => {
      reads.push(dir);
      return { branch: 'main', commit: `c${reads.length}`, dirty: false };
    },
    maxAgeMs: 5000,
    now: () => clock,
  });

  assert.equal(cache.get('/a')?.commit, 'c1');
  clock += 4999;
  assert.equal(cache.get('/a')?.commit, 'c1', 'reused within maxAgeMs');
  assert.equal(cache.get('/b')?.commit, 'c2', 'each folder has its own entry');
  clock += 1;
  assert.equal(cache.get('/a')?.commit, 'c3', 'read again once maxAgeMs has passed');
  assert.deepEqual(reads, ['/a', '/b', '/a']);
});

test('a folder that is not a git repository is not asked again within maxAgeMs', () => {
  let calls = 0;
  const cache = new GitInfoCache({ read: () => { calls += 1; return undefined; }, now: () => 0 });
  assert.equal(cache.get('/plain'), undefined);
  assert.equal(cache.get('/plain'), undefined);
  assert.equal(calls, 1);
});
