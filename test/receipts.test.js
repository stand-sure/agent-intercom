// Receipts: messages sent with needs_ack stay open until the receiver confirms them. The push daemon's part runs in
// this process with fake Claude sessions; the tools run as real MCP servers.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync('/tmp/am-');
const MAIL = path.join(tmp, 'mail');
const CLAUDE = path.join(tmp, 'claude');
fs.mkdirSync(path.join(CLAUDE, 'sessions'), { recursive: true });
fs.mkdirSync(MAIL);
const AGY_CALLS = path.join(tmp, 'agy.calls');
const AGY = path.join(tmp, 'agy');
fs.writeFileSync(AGY, `#!/bin/sh\necho "$3" >> ${AGY_CALLS}\n[ -f ${tmp}/agy.hang ] && exec sleep 5\necho '{"response":{}}'\n`, { mode: 0o755 });
Object.assign(process.env, {
  HOME: tmp, AGENT_MAIL_DIR: MAIL, CLAUDE_CONFIG_DIR: CLAUDE, AGY_BIN: AGY,
  CODEX_DAEMON_DIR: path.join(tmp, 'none'), AGENT_MAIL_RETRY_MS: '100', AGENT_MAIL_AGY_TIMEOUT_MS: '500',
});
const { scan, checkReceipts } = require('../pushd.js');

const MIN = 60000;
const box = (name, sub, id = '') => path.join(MAIL, name, sub, id && `${id}.json`);
const where = (name, id) => ['inbox', 'pushed', 'read'].filter((d) => fs.existsSync(box(name, d, id))).join();
const inboxOf = (name) => { try { return fs.readdirSync(box(name, 'inbox')).map((f) => JSON.parse(fs.readFileSync(path.join(box(name, 'inbox'), f)))); } catch { return []; } };

function drop(to, body, extra = {}) {
  const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  fs.mkdirSync(box(to, 'inbox'), { recursive: true });
  fs.writeFileSync(box(to, 'inbox', id), JSON.stringify({ id, from: 'codex.asker', to, body, reply_to: null, sent: new Date().toISOString(), needs_ack: true, ...extra }));
  return id;
}

let n = 0;
function claudeSession(t, name, { sessionId = `s${++n}`, at = 1, pid = process.pid } = {}) {
  const sock = path.join(tmp, `c${++n}.sock`);
  const got = [];
  const server = net.createServer((c) => { c.on('data', (d) => got.push(String(d))); c.on('error', () => {}); }).listen(sock);
  const hash = crypto.createHash('sha256').update(sock).digest('hex');
  const reg = path.join(CLAUDE, 'sessions', `${crypto.randomInt(1e9)}.json`);
  const save = (extra = {}) => fs.writeFileSync(reg, JSON.stringify({ pid, sessionId, name, messagingSocketPath: sock, statusUpdatedAt: at, ...extra }));
  save();
  fs.writeFileSync(path.join(CLAUDE, 'sessions', `${pid}.${hash}.key`), JSON.stringify({ peerToken: 'tok' }));
  const close = () => { server.close(); fs.rmSync(reg, { force: true }); };
  t.after(close);
  return { got, close, save, text: () => got.join('') };
}

// A process whose pid stands for a Claude session that can end.
async function otherPid(t) {
  const p = spawn('sleep', ['60']);
  t.after(() => p.kill());
  return { pid: p.pid, end: () => new Promise((r) => { p.on('exit', r); p.kill(); }) };
}

function client(t, name) {
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { PATH: process.env.PATH, HOME: tmp, AGENT_MAIL_DIR: MAIL, AGENT_NAME: name } });
  t.after(() => p.kill());
  let buf = '', id = 0;
  const waiting = new Map();
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); waiting.get(m.id)?.(m.result); }
  });
  return async (tool, args = {}) => {
    const r = await new Promise((res) => { waiting.set(++id, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }) + '\n'); });
    return { text: r.content[0].text, isError: !!r.isError };
  };
}

let logs;
test.beforeEach((t) => {
  for (const f of fs.readdirSync(MAIL)) fs.rmSync(path.join(MAIL, f), { recursive: true });
  for (const f of [AGY_CALLS, `${tmp}/agy.hang`]) fs.rmSync(f, { force: true });
  logs = [];
  const orig = console.log;
  console.log = (_ts, ...a) => logs.push(a.join(' '));
  t.after(() => { console.log = orig; });
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('a pushed message waits in pushed/ until mail_ack; one without needs_ack goes to read/ as before', async (t) => {
  const s = claudeSession(t, 'a');
  const id = drop('claude.a', 'work'), plain = drop('claude.a', 'fyi', { needs_ack: undefined });
  await scan('claude.a');
  assert.strictEqual(where('claude.a', id), 'pushed');
  assert.strictEqual(where('claude.a', plain), 'read');
  assert.match(s.text(), new RegExp(`mail_ack[^]*${id}`));
  assert.doesNotMatch(s.text().split(plain)[1], /mail_ack/);
  const call = client(t, 'claude.a');
  assert.match((await call('mail_ack', { id })).text, /^confirmed/);
  assert.strictEqual(where('claude.a', id), 'read');
  assert.match((await call('mail_ack', { id })).text, /already/);
  await checkReceipts(Date.now() + 60 * MIN);
  assert.strictEqual(s.text().split('work').length, 2, 'a confirmed message is never repeated');
  assert.deepStrictEqual(inboxOf('codex.asker'), []);
});

test('mail_ack reports an unknown or unsafe id, and one that needs no confirmation', async (t) => {
  const call = client(t, 'claude.a');
  fs.mkdirSync(box('claude.a', 'read'), { recursive: true });
  fs.writeFileSync(box('claude.a', 'read', '1-a'), JSON.stringify({ id: '1-a', from: 'x', body: 'b' }));
  for (const id of ['nope', '../../x', '', 5, undefined]) assert.ok((await call('mail_ack', { id })).isError, String(id));
  assert.strictEqual((await call('mail_ack', { id: '1-a' })).isError, false);
});

test('mail_send sets needs_ack only when asked, and rejects other values', async (t) => {
  const call = client(t, 'claude.a');
  await call('mail_send', { to: 'codex.asker', body: 'x', needs_ack: true });
  await call('mail_send', { to: 'codex.asker', body: 'y' });
  assert.deepStrictEqual(inboxOf('codex.asker').map((m) => m.needs_ack).sort(), [true, undefined]);
  assert.ok((await call('mail_send', { to: 'codex.asker', body: 'x', needs_ack: 'yes' })).isError);
});

test('a reply from the receiver confirms, but a follow-up from the sender does not', async (t) => {
  claudeSession(t, 'a');
  const id = drop('claude.a', 'work', { from: 'claude.b' });
  await scan('claude.a');
  await client(t, 'claude.b')('mail_send', { to: 'claude.a', body: 'any news?', reply_to: id });
  assert.strictEqual(where('claude.a', id), 'pushed');
  await client(t, 'claude.a')('mail_send', { to: 'claude.b', body: 'done', reply_to: id });
  assert.strictEqual(where('claude.a', id), 'read');
});

test('the daemon takes a reply from a server without receipts as confirmation', async (t) => {
  claudeSession(t, 'a');
  const id = drop('claude.a', 'work');
  await scan('claude.a');
  drop('codex.asker', 'done', { from: 'claude.a', reply_to: id, needs_ack: undefined });
  await scan('codex.asker');
  assert.strictEqual(where('claude.a', id), 'read');
});

test('mail_check returns a pushed message again to a named agent, which confirms it, but not to a shared name', async (t) => {
  claudeSession(t, 'a');
  const named = drop('claude.a', 'for a'), shared = drop('claude', 'for one of you');
  await scan('claude.a');
  await scan('claude');
  assert.match((await client(t, 'claude.a')('mail_check')).text, /for a/);
  assert.strictEqual(where('claude.a', named), 'read');
  assert.strictEqual((await client(t, 'claude')('mail_check')).text, 'no new messages');
  assert.strictEqual(where('claude', shared), 'pushed');
});

test('a confirmation that arrives while the push is still running is kept', async (t) => {
  const p = await otherPid(t);
  fs.mkdirSync(path.join(MAIL, 'gemini', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(MAIL, 'gemini', 'sessions', 'x.json'), JSON.stringify({ pid: p.pid, conversationId: 'conv', lsAddress: 'l', csrfToken: 'c' }));
  fs.writeFileSync(`${tmp}/agy.hang`, '');
  const id = drop('gemini', 'work');
  const pushing = scan('gemini');
  while (!fs.existsSync(AGY_CALLS)) await new Promise((r) => setTimeout(r, 10));
  await client(t, 'gemini')('mail_ack', { id });
  await pushing;
  assert.strictEqual(where('gemini', id), 'read');
});

test('a push with an unknown outcome waits for confirmation instead of being parked', async (t) => {
  const p = await otherPid(t);
  fs.mkdirSync(path.join(MAIL, 'gemini', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(MAIL, 'gemini', 'sessions', 'x.json'), JSON.stringify({ pid: p.pid, conversationId: 'conv', lsAddress: 'l', csrfToken: 'c' }));
  fs.writeFileSync(`${tmp}/agy.hang`, '');
  const id = drop('gemini', 'work');
  await scan('gemini');
  assert.strictEqual(where('gemini', id), 'pushed');
});

test('a message pushed into a session that then ended goes to the next one, marked as a repeat with the same id', async (t) => {
  const p = await otherPid(t);
  const old = claudeSession(t, 'a', { pid: p.pid });
  const id = drop('claude.a', 'work');
  await scan('claude.a');
  await checkReceipts();
  assert.strictEqual(old.text().split('work').length, 2, 'no repeat while the session lives');
  old.close();
  await p.end();
  await checkReceipts();
  assert.strictEqual(where('claude.a', id), 'inbox', 'it waits for a session');
  const next = claudeSession(t, 'a');
  await checkReceipts(); // no new mail arrives; the daemon has to notice by itself
  assert.strictEqual(where('claude.a', id), 'pushed');
  assert.match(next.text(), new RegExp(`${id}[^]*repeat`));
  assert.doesNotMatch(old.text(), /repeat/);
});

test('a session whose registration cannot be read for a moment does not count as ended', async (t) => {
  const s = claudeSession(t, 'a');
  const id = drop('claude.a', 'work');
  await scan('claude.a');
  s.close();
  await checkReceipts();
  assert.strictEqual(where('claude.a', id), 'pushed');
});

test('after 10 minutes it is repeated once, to the same session even if another is more recent', async (t) => {
  const first = claudeSession(t, 'a', { at: 5 });
  const id = drop('claude', 'work');
  await scan('claude');
  const other = claudeSession(t, 'b', { at: 9 });
  await checkReceipts(Date.now() + 9 * MIN);
  assert.strictEqual(first.text().split('work').length, 2);
  await checkReceipts(Date.now() + 11 * MIN);
  await checkReceipts(Date.now() + 40 * MIN);
  assert.strictEqual(first.text().split('work').length, 3);
  assert.strictEqual(other.text(), '');
  assert.strictEqual(where('claude', id), 'pushed');
});

test('after 20 minutes the sender is told once, whether or not a session got it', async (t) => {
  claudeSession(t, 'a');
  const got = drop('claude.a', 'work'), waiting = drop('claude.nobody', 'work');
  for (const name of ['claude.a', 'claude.nobody']) await scan(name);
  await checkReceipts(Date.now() + 19 * MIN);
  assert.deepStrictEqual(inboxOf('codex.asker'), []);
  await checkReceipts(Date.now() + 21 * MIN);
  await checkReceipts(Date.now() + 50 * MIN);
  const notices = inboxOf('codex.asker');
  assert.deepStrictEqual(notices.map((m) => m.reply_to).sort(), [got, waiting].sort());
  assert.ok(notices.every((m) => /not confirmed/i.test(m.body) && !m.needs_ack && m.from === 'agent-intercom'));
  assert.match(notices.find((m) => m.reply_to === waiting).body, /no session/);
});

test('the notice goes to the session in the project it was sent from, not to the most recent one', async (t) => {
  const mine = claudeSession(t, 'mine', { at: 1 }), other = claudeSession(t, 'other', { at: 9 });
  mine.save({ cwd: path.join(tmp, 'proj') });
  other.save({ cwd: path.join(tmp, 'elsewhere') });
  drop('claude.nobody', 'work', { from: 'claude', cwd: path.join(tmp, 'proj') });
  await checkReceipts(Date.now() + 21 * MIN);
  await scan('claude');
  assert.match(mine.text(), /Not confirmed/);
  assert.strictEqual(other.text(), '');
});

test('a sender name that is not a mailbox name gets no notice, and nothing is written outside the mailbox', async (t) => {
  drop('claude.nobody', 'work', { from: '../evil' });
  await checkReceipts(Date.now() + 21 * MIN);
  assert.ok(!fs.existsSync(path.join(tmp, 'evil')));
});

test('a message is pushed at most four times, however often its session restarts', async (t) => {
  const id = drop('claude.a', 'work');
  let pushes = 0;
  for (let i = 0; i < 7; i++) {
    const s = claudeSession(t, 'a'); // same pid, new session id, as after /clear
    if (i === 0) await scan('claude.a'); else await checkReceipts();
    pushes += s.text().split('work').length - 1;
    s.close();
  }
  assert.strictEqual(pushes, 4);
  assert.strictEqual(where('claude.a', id), 'pushed');
});

test('a failed push does not count, and is not shown as a repeat later', async (t) => {
  const bad = claudeSession(t, 'a');
  bad.save({ messagingSocketPath: tmp }); // no key for this path, so the push fails
  const id = drop('claude.a', 'work');
  await scan('claude.a');
  assert.strictEqual(where('claude.a', id), 'inbox');
  bad.save();
  // The daemon's own retry delivers it; a scan from here would return at once while that one is running.
  for (let i = 0; i < 500 && where('claude.a', id) !== 'pushed'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(where('claude.a', id), 'pushed');
  assert.doesNotMatch(bad.text(), /repeat/);
});

test('a message goes back to the inbox when its receipt state cannot be saved', async (t) => {
  claudeSession(t, 'a');
  const id = drop('claude.a', 'work');
  fs.writeFileSync(path.join(MAIL, 'claude.a', 'receipts'), 'a file where the folder should be');
  await scan('claude.a');
  assert.strictEqual(where('claude.a', id), 'inbox');
});

test('what the daemon remembers about a message is removed once it is confirmed', async (t) => {
  claudeSession(t, 'a');
  const id = drop('claude.a', 'work');
  await scan('claude.a');
  assert.ok(fs.existsSync(box('claude.a', 'receipts', id)));
  await client(t, 'claude.a')('mail_ack', { id });
  await checkReceipts();
  assert.ok(!fs.existsSync(box('claude.a', 'receipts', id)));
});
