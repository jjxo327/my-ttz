'use strict';
// Merging accounts from another Clipzy database (e.g. a PC install) into a live one.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipzy-import-'));
const site = (name) => ({ ...process.env, NODE_ENV: 'test', DATA_DIR: path.join(tmp, name, 'data'), UPLOAD_DIR: path.join(tmp, name, 'uploads') });
// Runs code against a site's database through the server's own db module (so the schema is current).
let n = 0;
const inSite = (name, code) => {
  const file = path.join(tmp, `step-${++n}.js`);
  fs.writeFileSync(file, `const { q } = require(${JSON.stringify(path.join(root, 'server', 'db'))});
const t = 1790000000000;
${code}
`);
  return execFileSync(process.execPath, [file], { env: site(name), encoding: 'utf8' });
};
const user = (id, username, email, extra = '') => `q.run("INSERT INTO users (id, username, email, password_hash, display_name, role, created_at${extra ? ', is_owner' : ''}) VALUES (?,?,?,?,?,?,?${extra ? ',1' : ''})", ${id}, '${username}', '${email}', 'scrypt$hash-${username}', '${username}', '${extra ? 'admin' : 'user'}', t);`;

test('accounts and their data merge in; coins, sessions and the owner flag do not', () => {
  inSite('pc', [
    user(1, 'admin', 'owner@site.test', 'owner'),
    user(12, 'jjxo', 'jj@site.test'),
    user(13, 'live', 'fan@site.test'),
    "q.run('INSERT INTO follows (follower_id, followee_id, created_at) VALUES (12, 13, 1790000000000), (13, 12, 1790000000000), (1, 12, 1790000000000)');",
    "q.run('INSERT INTO wallets (user_id, coins, diamonds, updated_at) VALUES (12, 18160, 500, 1790000000000)');",
    "q.run(\"INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('x', 12, 1790000000000, 1790009000000)\");",
    "q.run(\"INSERT INTO live_streams (id, user_id, title, status, preview_file, started_at, ended_at, diamonds) VALUES (7, 12, 'Hi', 'ended', 'prev.jpg', 1790000000000, 1790000000000, 18160), (8, 13, 'Stuck', 'live', NULL, 1790000000000, NULL, 0)\");",
    "q.run(\"INSERT INTO live_messages (stream_id, user_id, body, created_at) VALUES (7, 13, 'hello', 1790000000000)\");",
    "q.run('INSERT INTO conversations (id, user_a, user_b, created_at, last_message_at) VALUES (1, 12, 13, 1790000000000, 1790000000000)');",
    "q.run(\"INSERT INTO messages (conversation_id, sender_id, body, created_at) VALUES (1, 12, 'yo', 1790000000000)\");",
    "q.run('INSERT INTO live_access (user_id, granted_by, created_at) VALUES (12, 1, 1790000000000)');",
  ].join('\n'));
  // The live site: its own owner (same email as the PC admin) and someone already called "jjxo".
  inSite('web', [user(1, 'siteowner', 'OWNER@site.test', 'owner'), user(2, 'jjxo', 'other@site.test')].join('\n'));

  const web = site('web');
  const importDir = path.join(web.DATA_DIR, 'import');
  fs.mkdirSync(path.join(importDir, 'files', 'live'), { recursive: true });
  fs.copyFileSync(path.join(site('pc').DATA_DIR, 'app.db'), path.join(importDir, 'clipzy-import.db'));
  fs.writeFileSync(path.join(importDir, 'files', 'live', 'prev.jpg'), 'jpg');

  const out = execFileSync(process.execPath, [path.join(root, 'server', 'scripts', 'import-merge.js')], { env: web, encoding: 'utf8' });
  assert.match(out, /2 account\(s\) added/);
  assert.match(out, /admin -> siteowner/);
  assert.ok(!fs.existsSync(importDir), 'import folder (password hashes) is removed afterwards');

  const db = new DatabaseSync(path.join(web.DATA_DIR, 'app.db'), { readOnly: true });
  const users = db.prepare('SELECT id, username, email, password_hash, is_owner FROM users ORDER BY id').all().map((u) => ({ ...u }));
  assert.equal(users.length, 4);
  assert.deepEqual(users.filter((u) => u.is_owner).map((u) => u.username), ['siteowner'], 'still exactly one owner');
  const jj = users.find((u) => u.email === 'jj@site.test');
  const fan = users.find((u) => u.email === 'fan@site.test');
  assert.equal(jj.username, 'jjxo1', 'username clash gets a suffix');
  assert.equal(jj.password_hash, 'scrypt$hash-jjxo', 'password carries over');
  assert.equal(fan.username, 'live', 'imported username kept even if it is reserved for new sign-ups');

  const count = (sql, ...p) => db.prepare(sql).get(...p).c;
  assert.equal(count('SELECT COUNT(*) c FROM follows'), 3);
  assert.equal(count('SELECT COUNT(*) c FROM follows WHERE follower_id = 1 AND followee_id = ?', jj.id), 1, 'PC admin follows map to the site owner');
  assert.equal(count('SELECT COUNT(*) c FROM sessions'), 0, 'nobody is signed in by the import');
  assert.equal(count('SELECT COUNT(*) c FROM wallets WHERE coins > 0 OR diamonds > 0'), 0, 'no coins or diamonds come across');
  assert.equal(count("SELECT COUNT(*) c FROM live_streams WHERE status = 'live'"), 0, 'no stream is left live');
  assert.equal(count('SELECT COUNT(*) c FROM live_streams WHERE diamonds > 0'), 0);
  const stream = db.prepare("SELECT id, user_id FROM live_streams WHERE preview_file = 'prev.jpg'").get();
  assert.equal(stream.user_id, jj.id);
  assert.equal(count('SELECT COUNT(*) c FROM live_messages WHERE stream_id = ? AND user_id = ?', stream.id, fan.id), 1);
  assert.equal(count('SELECT COUNT(*) c FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.sender_id = ? AND ? IN (c.user_a, c.user_b)', jj.id, fan.id), 1);
  assert.equal(count('SELECT COUNT(*) c FROM live_access WHERE user_id = ? AND granted_by = 1', jj.id), 1);
  assert.ok(fs.existsSync(path.join(web.UPLOAD_DIR, 'live', 'prev.jpg')), 'LIVE preview file copied');
  db.close();

  // Running again with nothing to import is a no-op.
  assert.equal(execFileSync(process.execPath, [path.join(root, 'server', 'scripts', 'import-merge.js')], { env: web, encoding: 'utf8' }), '');
});
