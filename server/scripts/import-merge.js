'use strict';
/**
 * Merges accounts from another Clipzy database (e.g. the one on your PC) into this server's database.
 *
 *   node server/scripts/import-merge.js [path/to/other.db]
 *
 * Without a path it looks for DATA_DIR/import/clipzy-import.db (start.js runs it on every boot, so
 * a panel host only needs that file uploaded). Files in DATA_DIR/import/files/{avatars,live} are
 * copied to the upload folders. After a successful import the import folder is deleted, because it
 * holds password hashes and emails.
 *
 * What comes across: accounts (same password), follows, LIVE access, moderation notes, past LIVEs
 * and their chat, and direct messages. What does not: sessions (everyone signs in again), coins,
 * diamonds, gifts and orders (balances start at 0), notifications, logs and placeholder sounds.
 * An account whose email already exists here is matched to that account instead of duplicated.
 * The existing owner stays the only owner.
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../config');

const importDir = path.join(config.dataDir, 'import');
const source = process.argv[2] || path.join(importDir, 'clipzy-import.db');
const auto = !process.argv[2];

if (!fs.existsSync(source)) {
  if (!auto) { console.error(`Not found: ${source}`); process.exit(1); }
  process.exit(0);
}

const { q, tx, db } = require('../db');
const src = new DatabaseSync(source, { readOnly: true });
const has = (t) => !!src.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const rows = (sql, ...p) => src.prepare(sql).all(...p);
const liveCols = (t) => new Set(db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name));

/** Insert the columns both databases share; returns the new row id. */
function insert(table, row, overrides = {}, { orIgnore = false, keepId = false } = {}) {
  const cols = liveCols(table);
  const data = { ...row, ...overrides };
  if (!keepId) delete data.id;
  const keys = Object.keys(data).filter((k) => cols.has(k));
  const sql = `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO "${table}" (${keys.map((k) => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
  return Number(q.run(sql, ...keys.map((k) => data[k])).lastInsertRowid);
}

const EMAILISH = /(gmail|googlemail|hotmail|outlook|yahoo|icloud|proton|live|mail)(com|couk|net|org)|@/;
function freeUsername(want) {
  let base = String(want || 'user').toLowerCase().replace(/[^a-z0-9_.]/g, '').slice(0, 20) || 'user';
  if (EMAILISH.test(base.replace(/\./g, ''))) base = 'user';
  for (let i = 0; i < 10000; i++) {
    const name = i ? `${base}${i}` : base;
    if (!q.get('SELECT 1 FROM users WHERE username = ?', name)) return name;
  }
  throw new Error('No free username');
}

const report = { matched: [], added: [], follows: 0, streams: 0, liveChat: 0, messages: 0, files: 0 };

tx(() => {
  const userMap = new Map();
  for (const u of rows('SELECT * FROM users ORDER BY id')) {
    const same = u.email ? q.get('SELECT id, username FROM users WHERE lower(email) = lower(?)', u.email) : null;
    if (same) { userMap.set(u.id, same.id); report.matched.push(`${u.username} -> ${same.username}`); continue; }
    const username = freeUsername(u.username);
    const id = insert('users', u, { username, is_owner: 0 });
    userMap.set(u.id, id);
    report.added.push(username === u.username ? username : `${u.username} -> ${username}`);
  }
  const map = (id) => (id == null ? null : userMap.get(id) ?? null);

  if (has('follows')) for (const f of rows('SELECT * FROM follows')) {
    const a = map(f.follower_id); const b = map(f.followee_id);
    if (a && b && a !== b) report.follows += q.run('INSERT OR IGNORE INTO follows (follower_id, followee_id, status, created_at) VALUES (?,?,?,?)', a, b, f.status, f.created_at).changes;
  }
  if (has('live_access')) for (const r of rows('SELECT * FROM live_access')) {
    if (map(r.user_id)) insert('live_access', r, { user_id: map(r.user_id), granted_by: map(r.granted_by) }, { orIgnore: true, keepId: true });
  }
  if (has('user_strikes')) for (const r of rows('SELECT * FROM user_strikes')) {
    if (map(r.user_id)) insert('user_strikes', r, { user_id: map(r.user_id), by_id: map(r.by_id) });
  }

  const streamMap = new Map();
  if (has('live_streams')) for (const s of rows('SELECT * FROM live_streams ORDER BY id')) {
    if (!map(s.user_id)) continue;
    const ended = s.status === 'ended' ? {} : { status: 'ended', ended_at: s.ended_at || s.started_at, ended_reason: s.ended_reason || 'imported' };
    streamMap.set(s.id, insert('live_streams', s, { user_id: map(s.user_id), diamonds: 0, ...ended }));
    report.streams++;
  }
  if (has('live_messages')) for (const m of rows('SELECT * FROM live_messages ORDER BY id')) {
    const sid = streamMap.get(m.stream_id); const uid = map(m.user_id);
    if (sid && uid) { insert('live_messages', m, { stream_id: sid, user_id: uid }); report.liveChat++; }
  }

  const convMap = new Map();
  if (has('conversations')) for (const c of rows('SELECT * FROM conversations ORDER BY id')) {
    let a = map(c.user_a); let b = map(c.user_b);
    if (!a || !b || a === b) continue;
    if (c.user_a > c.user_b !== a > b) [a, b] = [b, a]; // keep the original ordering rule
    const existing = q.get('SELECT id FROM conversations WHERE (user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?)', a, b, b, a);
    convMap.set(c.id, existing ? existing.id : insert('conversations', c, { user_a: a, user_b: b }));
  }
  if (has('messages')) for (const m of rows('SELECT * FROM messages ORDER BY id')) {
    const cid = convMap.get(m.conversation_id); const sid = map(m.sender_id);
    if (cid && sid) { insert('messages', m, { conversation_id: cid, sender_id: sid, video_id: null }); report.messages++; }
  }
});
src.close();

// Media files (avatars and LIVE previews). Never overwrite an existing file.
for (const kind of ['avatars', 'live']) {
  const from = path.join(importDir, 'files', kind);
  if (!auto || !fs.existsSync(from)) continue;
  for (const name of fs.readdirSync(from)) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
    const to = path.join(config.dirs[kind], name);
    if (!fs.existsSync(to)) { fs.copyFileSync(path.join(from, name), to); report.files++; }
  }
}

if (auto) fs.rmSync(importDir, { recursive: true, force: true });
console.log(`Import finished: ${report.added.length} account(s) added${report.added.length ? ` (${report.added.join(', ')})` : ''}, ` +
  `${report.matched.length} matched to existing${report.matched.length ? ` (${report.matched.join(', ')})` : ''}, ` +
  `${report.follows} follows, ${report.streams} past LIVEs, ${report.liveChat} LIVE chat, ${report.messages} messages, ${report.files} files.`);
