// The cache on a runner's own disk: gives back what was finished, and never an install that was stopped halfway.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const script = join(__dirname, '../.github/actions/runner-cache/cache.sh');
function place() {
  const root = mkdtempSync(join(tmpdir(), 'runner-cache-')), cwd = join(root, 'work'), out = join(root, 'out');
  mkdirSync(cwd);
  const run = (mode, path = 'node_modules') => {
    writeFileSync(out, '');
    const r = spawnSync('bash', [script], { cwd, encoding: 'utf8', env: { ...process.env, MODE: mode, TARGET: path, KEY: 'k', KEEP: '6', AGE: '14', RUNNER_CACHE_ROOT: join(root, 'cache'), GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(out, 'utf8').trim();
  };
  const folder = (path, ...files) => { mkdirSync(join(cwd, path), { recursive: true }); for (const f of files) writeFileSync(join(cwd, path, f), 'x'); };
  return { root, cwd, run, folder, data: join(root, 'cache/k/data') };
}

test('a finished install is kept and given back', () => {
  const p = place();
  p.folder('node_modules', '.package-lock.json', 'a');
  p.run('save');
  assert.ok(!existsSync(join(p.cwd, 'node_modules')));
  assert.equal(p.run('restore'), 'hit=true');
  assert.ok(existsSync(join(p.cwd, 'node_modules/a')));
  rmSync(p.root, { recursive: true });
});
test('an install that was stopped halfway is not kept', () => {
  const p = place();
  p.folder('node_modules', 'a');
  p.run('save');
  assert.ok(!existsSync(p.data));
  assert.equal(p.run('restore'), 'hit=false');
  rmSync(p.root, { recursive: true });
});
test('one that was kept before this check is thrown away, and the next good one is kept', () => {
  const p = place();
  mkdirSync(p.data, { recursive: true }); writeFileSync(join(p.data, 'a'), 'x');
  assert.equal(p.run('restore'), 'hit=false');
  p.folder('node_modules', '.package-lock.json');
  p.run('save');
  assert.equal(p.run('restore'), 'hit=true');
  rmSync(p.root, { recursive: true });
});
test('other folders are kept as they are', () => {
  const p = place();
  p.folder('.cache/electron', 'a');
  p.run('save', '.cache/electron');
  assert.equal(p.run('restore', '.cache/electron'), 'hit=true');
  rmSync(p.root, { recursive: true });
});
