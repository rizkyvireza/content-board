// Content board: API, sign-in and file serving, running on Cloudflare Workers.
// On first run it creates its own tables, the four team accounts and the December sample month.
import SEED from './seed.json';
import JAN2027 from './import-2027-01.json';
import EMAIL2611 from './import-email-2026-11.json';

// One-time imports: each runs once, the first time the server starts after it is added.
const NOV26_SENDS = [{ date: '2026-11-25', time: '', tz: 'WIB' }, { date: '2026-11-26', time: '', tz: 'WIB' }];
const IMPORTS = [['2027-01', JAN2027], ['email-2026-11', EMAIL2611]];
const DAY = 86400000;
const SESSION_DAYS = 30;
const MAX_IMAGE = 1900000;

const json = (d, status = 200, headers = {}) =>
  new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const err = (msg, status = 400) => json({ error: msg }, status);
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randomId = (bytes = 16) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const now = () => Date.now();

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'member', pw_hash TEXT, pw_salt TEXT, invite_token TEXT, invite_expires INTEGER, fails INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0)",
  'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, name TEXT NOT NULL, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)',
  'CREATE INDEX IF NOT EXISTS posts_upd ON posts(updated_at)',
  'CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, post_id TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS comments_upd ON comments(updated_at)',
  'CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS activity_at ON activity(at)',
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS summaries (k TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY, post_id TEXT NOT NULL, at INTEGER NOT NULL, by TEXT, body TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS versions_post ON versions(post_id, at)',
];
let ready = false;
async function ensureSetup(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map(q => env.DB.prepare(q)));
  // Columns added after the first version; adding one twice just fails quietly.
  for (const q of ["ALTER TABLE users ADD COLUMN kind TEXT NOT NULL DEFAULT 'team'", 'ALTER TABLE users ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE users ADD COLUMN approver INTEGER NOT NULL DEFAULT 0']) {
    try { await env.DB.prepare(q).run(); } catch {}
  }
  await env.IMG.prepare('CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL, created_at INTEGER NOT NULL)').run();
  const seeded = await env.DB.prepare("SELECT v FROM meta WHERE k = 'seeded'").first();
  if (!seeded) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO users (name, role) VALUES ('Kiki', 'admin'), ('Nabila', 'member'), ('Nanda', 'member'), ('Rinesa', 'member')"),
      env.DB.prepare("INSERT OR IGNORE INTO posts (id, data, created_at, updated_at) SELECT json_extract(value, '$.id'), json_extract(value, '$.data'), json_extract(value, '$.createdAt'), json_extract(value, '$.createdAt') FROM json_each(?)").bind(JSON.stringify(SEED)),
      env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('seeded', ?)").bind(String(now())),
    ]);
  }
  for (const [key, data] of IMPORTS) {
    const done = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind('import:' + key).first();
    if (done) continue;
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO posts (id, data, created_at, updated_at) SELECT json_extract(value, '$.id'), json_extract(value, '$.data'), json_extract(value, '$.createdAt'), ? FROM json_each(?)").bind(now(), JSON.stringify(data.posts)),
      env.DB.prepare("INSERT OR IGNORE INTO comments (id, post_id, data, updated_at) SELECT json_extract(value, '$.id'), json_extract(value, '$.postId'), json_extract(value, '$.data'), ? FROM json_each(?)").bind(now(), JSON.stringify(data.comments)),
      env.DB.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').bind('import:' + key, String(now())),
    ]);
  }
  const fix = await env.DB.prepare("SELECT v FROM meta WHERE k = 'fix:nov26-sends'").first();
  if (!fix) {
    await env.DB.batch([
      env.DB.prepare("UPDATE posts SET data = json_set(data, '$.sends', json(?)) WHERE id = 'nov26-email-itw' AND json_extract(data, '$.sends') IS NULL").bind(JSON.stringify(NOV26_SENDS)),
      env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('fix:nov26-sends', ?)").bind(String(now())),
    ]);
  }
  const appr = await env.DB.prepare("SELECT v FROM meta WHERE k = 'fix:approver-rinesa'").first();
  if (!appr) {
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET approver = 1 WHERE name = 'Rinesa'"),
      env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('fix:approver-rinesa', ?)").bind(String(now())),
    ]);
  }
  ready = true;
}

async function hashPassword(password, saltHex) {
  const salt = saltHex ? Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16))) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return { hash: hex(bits), salt: hex(salt) };
}
function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function cookieOf(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
const sessionCookie = (token, maxAge) => `cb_s=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;

async function startSession(env, name) {
  const token = randomId(32);
  await env.DB.prepare('INSERT INTO sessions (token, name, expires) VALUES (?, ?, ?)').bind(token, name, now() + SESSION_DAYS * DAY).run();
  return token;
}
async function currentUser(req, env) {
  const token = cookieOf(req, 'cb_s');
  if (!token) return null;
  const row = await env.DB.prepare('SELECT u.name, u.role, u.kind, u.approver, u.last_seen FROM sessions s JOIN users u ON u.name = s.name WHERE s.token = ? AND s.expires > ?').bind(token, now()).first();
  return row ? { name: row.name, role: row.role, kind: row.kind || 'team', approver: !!row.approver, lastSeen: row.last_seen, token } : null;
}
async function readJson(req) {
  try { const d = await req.json(); return d && typeof d === 'object' ? d : {}; } catch { return {}; }
}
const rowOut = r => Object.assign(JSON.parse(r.data), { id: r.id, updatedAt: r.updated_at }, r.deleted ? { deleted: true } : {});

// Fields a client may store on a post; anything else is dropped.
const POST_FIELDS = ['kind', 'nlType', 'subject', 'preview', 'schedule', 'sends', 'body', 'brand', 'audience', 'topic', 'source', 'date', 'order', 'status', 'copy', 'visual', 'platform', 'postType', 'format', 'caption', 'captionHtml', 'visualCopy', 'visualCopyHtml', 'slidesCopy', 'slidesHtml', 'extra', 'shots', 'exported', 'sample', 'createdAt'];
function cleanPost(d) {
  const o = {};
  for (const k of POST_FIELDS) if (k in d) o[k] = d[k];
  return o;
}

async function api(req, env, url, user) {
  const path = url.pathname;
  const m = req.method;

  if (user.kind === 'viewer' && m !== 'GET' && path !== '/api/me' && path !== '/api/logout')
    return err('You can look at the board but not change it.', 403);

  if (path === '/api/sync' && m === 'GET') {
    const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
    const t = now();
    const [p, c, a, tm, sm] = await env.DB.batch([
      env.DB.prepare('SELECT id, data, updated_at, deleted FROM posts WHERE updated_at > ?').bind(since),
      env.DB.prepare('SELECT id, data, updated_at FROM comments WHERE updated_at > ?').bind(since),
      env.DB.prepare('SELECT id, at, data FROM activity WHERE at > ? ORDER BY at DESC LIMIT 200').bind(since),
      env.DB.prepare('SELECT name, role, kind, approver FROM users ORDER BY created_at, rowid'),
      env.DB.prepare('SELECT k, data, updated_at FROM summaries WHERE updated_at > ?').bind(since),
    ]);
    return json({
      now: t,
      me: { name: user.name, role: user.role, kind: user.kind, approver: user.approver, lastSeen: user.lastSeen },
      team: tm.results.map(u => ({ name: u.name, role: u.role, kind: u.kind || 'team', approver: !!u.approver })),
      summaries: sm.results.map(r => ({ key: r.k, data: JSON.parse(r.data), updatedAt: r.updated_at })),
      posts: p.results.map(rowOut),
      comments: c.results.map(rowOut),
      activity: a.results.map(r => Object.assign(JSON.parse(r.data), { id: r.id, at: r.at })),
    });
  }

  if (path === '/api/posts' && m === 'POST') {
    const d = cleanPost(await readJson(req));
    if (d.status === 'All Good' && !user.approver) d.status = null;
    const id = randomId(10);
    const t = now();
    d.createdAt = t; d.updatedBy = user.name;
    await env.DB.prepare('INSERT INTO posts (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)').bind(id, JSON.stringify(d), t, t).run();
    return json({ id, updatedAt: t });
  }

  let mm = path.match(/^\/api\/posts\/([\w-]{1,64})$/);
  if (mm) {
    const id = mm[1];
    const row = await env.DB.prepare('SELECT data, deleted FROM posts WHERE id = ?').bind(id).first();
    if (!row) return err('Not found', 404);
    const t = now();
    if (m === 'PATCH') {
      const old = JSON.parse(row.data);
      const raw = await readJson(req);
      const patch = cleanPost(raw);
      if (patch.status === 'All Good' && old.status !== 'All Good' && !user.approver) {
        const ap = await env.DB.prepare("SELECT name FROM users WHERE approver = 1 ORDER BY created_at, rowid").all();
        const names = ap.results.map(x => x.name);
        return err('Only ' + (names.length ? names.join(' or ') : 'an approver') + ' can set a content to All Good.', 403);
      }
      patch.updatedBy = user.name;
      const ptext = JSON.stringify(patch);
      if (ptext.length + row.data.length > 1800000 || ptext.length > 900000) return err('This is too long to save. Make it shorter or move large images out.');
      // Merge only the fields that changed, in one statement, so two saves arriving together can't undo each other.
      const ops = [env.DB.prepare('UPDATE posts SET data = json_patch(data, ?), updated_at = ? WHERE id = ?').bind(ptext, t, id)];
      // Keep a version of an email body at most every 10 minutes per person, and always the one before a restore.
      if ('body' in patch && typeof old.body === 'string' && old.body !== patch.body) {
        const last = await env.DB.prepare('SELECT at, by FROM versions WHERE post_id = ? ORDER BY at DESC LIMIT 1').bind(id).first();
        if (!last || t - last.at > 10 * 60000 || last.by !== user.name || raw.restored)
          ops.push(env.DB.prepare('INSERT INTO versions (id, post_id, at, by, body) VALUES (?, ?, ?, ?, ?)').bind(randomId(10), id, t, old.updatedBy || user.name, old.body));
      }
      await env.DB.batch(ops);
      return json({ ok: true, updatedAt: t });
    }
    if (m === 'DELETE') {
      await env.DB.prepare('UPDATE posts SET deleted = 1, updated_at = ? WHERE id = ?').bind(t, id).run();
      return json({ ok: true });
    }
  }

  mm = path.match(/^\/api\/summaries\/([a-z]{2,10}:\d{4}-\d{2})$/);
  if (mm && m === 'PUT') {
    const b = await readJson(req);
    const d = { sections: b.sections && typeof b.sections === 'object' ? b.sections : {}, total: b.total ?? null, by: user.name };
    const text = JSON.stringify(d);
    if (text.length > 60000) return err('That summary is too long.');
    const t = now();
    await env.DB.prepare('INSERT INTO summaries (k, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').bind(mm[1], text, t).run();
    return json({ ok: true, updatedAt: t });
  }

  mm = (() => { try { return decodeURIComponent(path); } catch { return ''; } })().match(/^\/api\/folders\/(folder-(?:ep|mail):[a-z]{2,10}:\d{4}-\d{2})$/);
  if (mm && m === 'PUT') {
    const b = await readJson(req);
    const url = String(b.url || '').trim();
    if (url && (!/^https:\/\/\S+$/i.test(url) || url.length > 2000)) return err('Paste a full link starting with https://');
    const t = now();
    await env.DB.prepare('INSERT INTO summaries (k, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').bind(mm[1], JSON.stringify({ url, by: user.name }), t).run();
    return json({ ok: true, updatedAt: t });
  }

  mm = path.match(/^\/api\/posts\/([\w-]{1,64})\/versions$/);
  if (mm && m === 'GET') {
    const r = await env.DB.prepare('SELECT id, at, by, length(body) AS size FROM versions WHERE post_id = ? ORDER BY at DESC LIMIT 100').bind(mm[1]).all();
    return json(r.results);
  }
  mm = path.match(/^\/api\/versions\/([a-f0-9]{20})$/);
  if (mm && m === 'GET') {
    const v = await env.DB.prepare('SELECT id, post_id, at, by, body FROM versions WHERE id = ?').bind(mm[1]).first();
    return v ? json(v) : err('Not found', 404);
  }
  if (path === '/api/activity' && m === 'GET') {
    const mo = String(url.searchParams.get('month') || '');
    if (!/^\d{4}-\d{2}$/.test(mo)) return err('Pick a month.');
    const [y, mn] = mo.split('-').map(Number);
    const from = Date.UTC(y, mn - 1, 1) - 14 * 3600000, to = Date.UTC(y, mn, 1) + 14 * 3600000;
    const r = await env.DB.prepare('SELECT id, at, data FROM activity WHERE at >= ? AND at < ? ORDER BY at DESC LIMIT 2000').bind(from, to).all();
    return json(r.results.map(x => Object.assign(JSON.parse(x.data), { id: x.id, at: x.at })));
  }

  if (path === '/api/comments' && m === 'POST') {
    const b = await readJson(req);
    const text = String(b.text || '').slice(0, 5000).trim();
    const postId = String(b.postId || '');
    if (!text || !postId) return err('A comment needs text.');
    const id = randomId(10), t = now();
    const d = { postId, text, by: user.name, at: t, done: false };
    const replyTo = String(b.replyTo || '');
    if (/^[\w-]{1,80}$/.test(replyTo)) d.replyTo = replyTo;
    const anchor = String(b.anchor || '');
    if (/^[\w-]{1,40}$/.test(anchor)) d.anchor = anchor;
    if (b.quote) d.quote = String(b.quote).slice(0, 400);
    const image = String(b.image || '');
    if (/^\/(img|seed|_blob)\/[\w.\/-]{1,160}$/.test(image) && !image.includes('..')) d.image = image;
    if (Array.isArray(b.mentions)) d.mentions = b.mentions.map(String).slice(0, 10);
    await env.DB.prepare('INSERT INTO comments (id, post_id, data, updated_at) VALUES (?, ?, ?, ?)').bind(id, postId, JSON.stringify(d), t).run();
    return json(Object.assign(d, { id, updatedAt: t }));
  }
  mm = path.match(/^\/api\/comments\/([\w-]{1,64})$/);
  if (mm && m === 'PATCH') {
    const row = await env.DB.prepare('SELECT data FROM comments WHERE id = ?').bind(mm[1]).first();
    if (!row) return err('Not found', 404);
    const b = await readJson(req), t = now();
    const d = JSON.parse(row.data);
    if ('done' in b) {
      if (b.done) Object.assign(d, { done: true, doneBy: user.name, doneAt: t });
      else Object.assign(d, { done: false, doneBy: null, doneAt: null });
    }
    if ('seen' in b) {
      if (b.seen) Object.assign(d, { seen: true, seenBy: user.name, seenAt: t });
      else Object.assign(d, { seen: false, seenBy: null, seenAt: null });
    }
    await env.DB.prepare('UPDATE comments SET data = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(d), t, mm[1]).run();
    return json({ ok: true, updatedAt: t });
  }

  if (path === '/api/activity' && m === 'POST') {
    const b = await readJson(req);
    const keep = ['kind', 'postId', 'topic', 'source', 'date', 'brand', 'from', 'to', 'slot', 'field', 'text', 'n'];
    const d = {};
    for (const k of keep) if (k in b) d[k] = typeof b[k] === 'string' ? b[k].slice(0, 300) : b[k];
    d.by = user.name;
    const t = now();
    await env.DB.prepare('INSERT INTO activity (id, at, data) VALUES (?, ?, ?)').bind(randomId(10), t, JSON.stringify(d)).run();
    return json({ ok: true });
  }

  if (path === '/api/me' && m === 'POST') {
    const b = await readJson(req);
    await env.DB.prepare('UPDATE users SET last_seen = ? WHERE name = ?').bind(Number(b.lastSeen) || now(), user.name).run();
    return json({ ok: true });
  }

  if (path === '/api/logout' && m === 'POST') {
    await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(user.token).run();
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
  }

  if (path === '/api/images' && m === 'POST') {
    const mime = (req.headers.get('content-type') || '').split(';')[0];
    if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) return err('Only images can be uploaded.');
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength > MAX_IMAGE) return err('That image is too big. Keep it under 1.9 MB.');
    const id = randomId(12);
    await env.IMG.prepare('INSERT INTO images (id, mime, bytes, created_at) VALUES (?, ?, ?, ?)').bind(id, mime, bytes, now()).run();
    return json({ id, url: '/img/' + id });
  }
  mm = path.match(/^\/api\/images\/([a-f0-9]{24})$/);
  if (mm && m === 'DELETE') {
    await env.IMG.prepare('DELETE FROM images WHERE id = ?').bind(mm[1]).run();
    return json({ ok: true });
  }

  if (path === '/api/users' && m === 'GET') {
    if (user.role !== 'admin') return err('Only an admin can see this.', 403);
    const r = await env.DB.prepare('SELECT name, role, kind, approver, pw_hash IS NOT NULL AS has_pw, invite_expires FROM users ORDER BY created_at, rowid').all();
    return json(r.results.map(u => ({ name: u.name, role: u.role, kind: u.kind || 'team', approver: !!u.approver, hasPassword: !!u.has_pw, inviteOpen: !!u.invite_expires && u.invite_expires > now() })));
  }
  if (path === '/api/users' && m === 'POST') {
    if (user.role !== 'admin') return err('Only an admin can add people.', 403);
    const b = await readJson(req);
    const name = String(b.name || '').replace(/\s+/g, ' ').trim();
    const kind = b.kind === 'team' ? 'team' : 'viewer';
    if (!/^[\p{L}][\p{L} .'-]{0,29}$/u.test(name)) return err('Use a name of 1 to 30 letters (spaces, dots and dashes are fine).');
    const clash = await env.DB.prepare('SELECT name FROM users WHERE lower(name) = lower(?)').bind(name).first();
    if (clash) return err('Someone called ' + clash.name + ' is already on the board.');
    const token = randomId(24);
    await env.DB.prepare('INSERT INTO users (name, role, kind, invite_token, invite_expires, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(name, 'member', kind, token, now() + 7 * DAY, now()).run();
    return json({ name, kind, link: url.origin + '/?invite=' + token });
  }
  mm = path.match(/^\/api\/users\/([^/]{1,90})$/);
  if (mm && m === 'PATCH') {
    if (user.role !== 'admin') return err('Only an admin can do this.', 403);
    let name;
    try { name = decodeURIComponent(mm[1]); } catch { return err('Unknown person.', 404); }
    const target = await env.DB.prepare('SELECT name, role, kind, approver FROM users WHERE name = ?').bind(name).first();
    if (!target) return err('Unknown person.', 404);
    const b = await readJson(req);
    const ops = [];
    if ('role' in b) {
      const role = b.role === 'admin' ? 'admin' : 'member';
      if (role === 'admin' && (target.kind || 'team') === 'viewer') return err('Viewers can\'t be admins. Add them as a team member first.');
      if (role === 'member' && target.role === 'admin') {
        const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND name != ?").bind(name).first();
        if (!n.n) return err('There has to be at least one admin. Make someone else admin first.');
      }
      ops.push(env.DB.prepare('UPDATE users SET role = ? WHERE name = ?').bind(role, name));
    }
    if ('approver' in b) {
      const on = b.approver ? 1 : 0;
      if (on && (target.kind || 'team') === 'viewer') return err('Viewers can\'t approve content.');
      if (!on && target.approver) {
        const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE approver = 1 AND name != ?').bind(name).first();
        if (!n.n) return err('Someone has to be able to approve. Give another person approval first.');
      }
      ops.push(env.DB.prepare('UPDATE users SET approver = ? WHERE name = ?').bind(on, name));
    }
    if (ops.length) await env.DB.batch(ops);
    return json({ ok: true });
  }
  mm = path.match(/^\/api\/users\/([^/]{1,90})(\/invite)?$/);
  if (mm && (m === 'POST' || m === 'DELETE')) {
    if (user.role !== 'admin') return err('Only the admin can do this.', 403);
    let name;
    try { name = decodeURIComponent(mm[1]); } catch { return err('Unknown person.', 404); }
    const target = await env.DB.prepare('SELECT name, role, approver FROM users WHERE name = ?').bind(name).first();
    if (!target) return err('Unknown person.', 404);
    if (m === 'POST' && mm[2]) {
      const token = randomId(24);
      await env.DB.prepare('UPDATE users SET invite_token = ?, invite_expires = ? WHERE name = ?').bind(token, now() + 7 * DAY, name).run();
      return json({ link: url.origin + '/?invite=' + token });
    }
    if (m === 'DELETE' && !mm[2]) {
      if (target.role === 'admin') return err('Admins can\'t be removed. Turn off their admin first.');
      if (target.approver) {
        const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE approver = 1 AND name != ?').bind(name).first();
        if (!n.n) return err('This is the only person who can approve. Give someone else approval first.');
      }
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE name = ?').bind(name),
        env.DB.prepare('DELETE FROM users WHERE name = ?').bind(name),
      ]);
      return json({ ok: true });
    }
  }

  return err('Not found', 404);
}

async function publicApi(req, env, url) {
  const path = url.pathname;
  if (path === '/api/login' && req.method === 'POST') {
    const b = await readJson(req);
    const name = String(b.name || '');
    const u = await env.DB.prepare('SELECT name, pw_hash, pw_salt, fails, lock_until FROM users WHERE name = ?').bind(name).first();
    if (!u || !u.pw_hash) return err('That name or password is not right.', 401);
    if (u.lock_until > now()) return err('Too many tries. Wait 10 minutes and try again.', 429);
    const { hash } = await hashPassword(String(b.password || ''), u.pw_salt);
    if (!sameText(hash, u.pw_hash)) {
      const fails = u.fails + 1;
      await env.DB.prepare('UPDATE users SET fails = ?, lock_until = ? WHERE name = ?').bind(fails >= 5 ? 0 : fails, fails >= 5 ? now() + 10 * 60000 : 0, name).run();
      return err('That name or password is not right.', 401);
    }
    await env.DB.prepare('UPDATE users SET fails = 0, lock_until = 0 WHERE name = ?').bind(name).run();
    const token = await startSession(env, name);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
  }
  if (path === '/api/people' && req.method === 'GET') {
    const r = await env.DB.prepare('SELECT name, kind FROM users WHERE pw_hash IS NOT NULL ORDER BY created_at, rowid').all();
    return json(r.results.map(u => ({ name: u.name, kind: u.kind || 'team' })));
  }
  if (path === '/api/setup') {
    const admin = await env.DB.prepare("SELECT pw_hash, lock_until FROM users WHERE name = 'Kiki'").first();
    const needed = !!admin && !admin.pw_hash;
    if (req.method === 'GET') return json({ needed, hasCode: !!env.SETUP_CODE });
    if (req.method === 'POST') {
      if (!needed) return err('Setup is already done. Sign in instead.', 403);
      if (!env.SETUP_CODE) return err('Add the SETUP_CODE secret in Cloudflare first, then try again.', 400);
      if (admin.lock_until > now()) return err('Too many tries. Wait 10 minutes and try again.', 429);
      const b = await readJson(req);
      if (!sameText(String(b.code || ''), String(env.SETUP_CODE))) {
        await env.DB.prepare("UPDATE users SET fails = fails + 1, lock_until = CASE WHEN fails + 1 >= 5 THEN ? ELSE 0 END WHERE name = 'Kiki'").bind(now() + 10 * 60000).run();
        return err('That setup code is not right.', 401);
      }
      const password = String(b.password || '');
      if (password.length < 8) return err('Use at least 8 characters for your password.');
      const { hash, salt } = await hashPassword(password);
      await env.DB.prepare("UPDATE users SET pw_hash = ?, pw_salt = ?, fails = 0, lock_until = 0 WHERE name = 'Kiki'").bind(hash, salt).run();
      const token = await startSession(env, 'Kiki');
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
    }
  }
  let mm = path.match(/^\/api\/invite\/([a-f0-9]{48})$/);
  if (mm && req.method === 'GET') {
    const u = await env.DB.prepare('SELECT name FROM users WHERE invite_token = ? AND invite_expires > ?').bind(mm[1], now()).first();
    return u ? json({ name: u.name }) : err('This invite link has expired or was already used. Ask Kiki for a new one.', 404);
  }
  if (path === '/api/invite' && req.method === 'POST') {
    const b = await readJson(req);
    const password = String(b.password || '');
    if (password.length < 8) return err('Use at least 8 characters.');
    const u = await env.DB.prepare('SELECT name FROM users WHERE invite_token = ? AND invite_expires > ?').bind(String(b.token || ''), now()).first();
    if (!u) return err('This invite link has expired or was already used. Ask Kiki for a new one.', 404);
    const { hash, salt } = await hashPassword(password);
    await env.DB.prepare('UPDATE users SET pw_hash = ?, pw_salt = ?, invite_token = NULL, invite_expires = NULL, fails = 0, lock_until = 0 WHERE name = ?').bind(hash, salt, u.name).run();
    await env.DB.prepare('DELETE FROM sessions WHERE name = ?').bind(u.name).run();
    const token = await startSession(env, u.name);
    return json({ ok: true, name: u.name }, 200, { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
  }
  return null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.startsWith('/api/') || path.startsWith('/img/') || path.startsWith('/seed/')) await ensureSetup(env);
      if (path.startsWith('/api/')) {
        if (req.method !== 'GET') {
          const origin = req.headers.get('origin');
          if (origin && origin !== url.origin) return err('Not allowed.', 403);
        }
        const pub = await publicApi(req, env, url);
        if (pub) return pub;
        const user = await currentUser(req, env);
        if (!user) return err('Please sign in.', 401);
        return await api(req, env, url, user);
      }
      if (path.startsWith('/img/')) {
        const user = await currentUser(req, env);
        if (!user) return new Response('Please sign in.', { status: 401 });
        const id = path.slice(5);
        if (!/^[a-f0-9]{24}$/.test(id)) return new Response('Not found', { status: 404 });
        const row = await env.IMG.prepare('SELECT mime, bytes FROM images WHERE id = ?').bind(id).first();
        if (!row) return new Response('Not found', { status: 404 });
        return new Response(new Uint8Array(row.bytes), { headers: { 'content-type': row.mime, 'cache-control': 'private, max-age=31536000, immutable' } });
      }
      if (path.startsWith('/seed/')) {
        const user = await currentUser(req, env);
        if (!user) return new Response('Please sign in.', { status: 401 });
      }
      const res = await env.ASSETS.fetch(req);
      const h = new Headers(res.headers);
      h.set('x-content-type-options', 'nosniff');
      h.set('referrer-policy', 'same-origin');
      h.set('x-frame-options', 'DENY');
      return new Response(res.body, { status: res.status, headers: h });
    } catch (e) {
      return err('Something went wrong on the server: ' + (e && e.message || e), 500);
    }
  },
};
