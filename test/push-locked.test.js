// `push install|uninstall` must leave a locked launchd plist, and the daemon behind it, alone.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'cli.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-intercom-locked-'));
const PLIST = path.join(HOME, 'Library', 'LaunchAgents', 'dev.agent-intercom.pushd.plist');
const BIN = path.join(HOME, 'bin');
const CALLS = path.join(HOME, 'launchctl.calls');

// launchctl acts on the label, not on HOME, so the real one must never run here.
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'launchctl'), `#!/bin/sh\necho "$@" >> "${CALLS}"\n`, { mode: 0o755 });
fs.mkdirSync(path.dirname(PLIST), { recursive: true });

const chflags = (f) => assert.equal(spawnSync('/usr/bin/chflags', [f, PLIST]).status, 0);
const push = (sub) => spawnSync(process.execPath, [CLI, 'push', sub], {
  encoding: 'utf8',
  env: { ...process.env, HOME, PATH: `${BIN}:/usr/bin:/bin` },
});

after(() => {
  if (process.platform === 'darwin' && fs.existsSync(PLIST)) chflags('nouchg');
  fs.rmSync(HOME, { recursive: true, force: true });
});

for (const sub of ['install', 'uninstall']) {
  test(`push ${sub} refuses a locked plist without touching the daemon`, { skip: process.platform !== 'darwin' }, () => {
    fs.writeFileSync(PLIST, 'locked');
    chflags('uchg');
    const r = push(sub);
    chflags('nouchg');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^push: .* is locked/);
    assert.match(r.stderr, /packaging\/agent-intercom-pushd\.pyxis\.toml/);
    assert.ok(!fs.existsSync(CALLS), 'launchctl was called');
    assert.equal(fs.readFileSync(PLIST, 'utf8'), 'locked');
  });
}

test('push install and uninstall still manage an unlocked plist', { skip: process.platform !== 'darwin' }, () => {
  fs.writeFileSync(PLIST, 'old');
  assert.equal(push('install').status, 0);
  assert.match(fs.readFileSync(PLIST, 'utf8'), /pushd\.js/);
  assert.equal(push('uninstall').status, 0);
  assert.ok(!fs.existsSync(PLIST));
  assert.match(fs.readFileSync(CALLS, 'utf8'), /bootstrap/);
});
