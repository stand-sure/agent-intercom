// Receipts: a message sent with needs_ack stays open until its receiver confirms it. server.js and pushd.js share this.
// An open message is in inbox/ (not delivered), claimed there as <id>.json.pushing, or in pushed/ (put into a session,
// not confirmed). Confirming moves it to read/. Only renames are used, so two processes can't both do it.
const fs = require('fs');
const path = require('path');

const NAME = /^[\w-]+(\.[\w-]+)*$/; // the same rule as server.js
const ID = /^[\w-][\w.-]*$/; // a message id is also a file name
const kindOf = (name) => name.split('.')[0];

function readOpen(file) {
  try {
    if (!fs.lstatSync(file).isFile()) return null; // reading a FIFO would block forever
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    return m?.needs_ack === true && typeof m.from === 'string' ? m : null;
  } catch { return null; }
}

// Confirms message `id` for `reader`. All mailboxes of the reader's kind are searched, because mail for claude.x can
// reach a session whose own mailbox is plain claude, and the other way round.
// With `replyTo` it is confirmed only by a real answer: one that goes to the sender's kind of agent, and not into the
// mailbox the message itself is in, which would be the sender following up on its own message.
// Returns the message's sender, or null if there is no such open message.
function confirm(root, reader, id, replyTo) {
  if (typeof id !== 'string' || !ID.test(id) || typeof reader !== 'string' || !NAME.test(reader)) return null;
  let boxes = [];
  try { boxes = fs.readdirSync(root).filter((n) => NAME.test(n) && kindOf(n) === kindOf(reader)); } catch {}
  for (const box of boxes) {
    if (replyTo === box) continue;
    for (const file of [`pushed/${id}.json`, `inbox/${id}.json.pushing`, `inbox/${id}.json`]) {
      const from = path.join(root, box, file);
      const m = readOpen(from);
      if (!m || (replyTo !== undefined && kindOf(replyTo) !== kindOf(m.from))) continue;
      try {
        fs.mkdirSync(path.join(root, box, 'read'), { recursive: true });
        fs.renameSync(from, path.join(root, box, 'read', `${id}.json`));
        return m.from;
      } catch {} // the push daemon just moved it; it is in one of the next places
    }
  }
  return null;
}

// Whether a mailbox of the reader's kind has message `id` in read/.
function isRead(root, reader, id) {
  if (typeof id !== 'string' || !ID.test(id)) return false;
  return fs.readdirSync(root).some((n) => NAME.test(n) && kindOf(n) === kindOf(reader) && fs.existsSync(path.join(root, n, 'read', `${id}.json`)));
}

module.exports = { NAME, kindOf, confirm, isRead };
