// Blueline — local server.
// Architects log in, create projects, upload floor plans, and share a review link.
// Clients open the link (no login), view the 3D model, and approve or request changes.
import express from 'express';
import multer from 'multer';
import nodemailer from 'nodemailer';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
const UPLOADS = path.join(DATA, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });
const PORT = process.env.PORT || 3000;

// ------------------------------------------------------------------ database
const db = new DatabaseSync(path.join(DATA, 'blueprint.db'));
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, firm TEXT, email TEXT UNIQUE NOT NULL,
    pw_hash TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, client_name TEXT, share_token TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft', created TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS floors (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    level INTEGER NOT NULL, name TEXT NOT NULL, file TEXT NOT NULL, original_name TEXT,
    model_json TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    author_type TEXT NOT NULL, author_name TEXT, kind TEXT NOT NULL, body TEXT,
    created TEXT DEFAULT CURRENT_TIMESTAMP);
`);
const q = sql => db.prepare(sql);
// columns added after v1
if (!q("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'client_email'").get())
  db.exec('ALTER TABLE projects ADD COLUMN client_email TEXT');
// a picture of the drawing, shown on the floors of the 3D model
if (!q("SELECT 1 FROM pragma_table_info('floors') WHERE name = 'plan_file'").get())
  db.exec('ALTER TABLE floors ADD COLUMN plan_file TEXT');

// Settings live in .env (never committed): see .env.example
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

// Address clients use to reach this server (e.g. a tunnel or hosting URL). Falls back to the browser's own address.
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

// Email: sent through a Gmail account with an app password
const GMAIL_USER = (process.env.GMAIL_USER || '').trim();
const GMAIL_PASS = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
const mailer = GMAIL_USER && GMAIL_PASS
  ? nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_PASS } })
  : null;

// ------------------------------------------------------------------ auth helpers
const hashPw = pw => {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
};
const checkPw = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  const a = Buffer.from(hash, 'hex'), b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const token = () => crypto.randomBytes(24).toString('base64url');
const SESSION_DAYS = 30;

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]));
}
function startSession(res, userId) {
  const t = token();
  q('INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)').run(t, userId, Date.now() + SESSION_DAYS * 864e5);
  res.setHeader('Set-Cookie', `bp_session=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
}
function currentUser(req) {
  const t = cookies(req).bp_session;
  if (!t) return null;
  const s = q('SELECT user_id, expires FROM sessions WHERE token = ?').get(t);
  if (!s || s.expires < Date.now()) return null;
  return q('SELECT id, name, firm, email FROM users WHERE id = ?').get(s.user_id);
}
function auth(req, res, next) {
  req.user = currentUser(req);
  if (!req.user) return res.status(401).json({ error: 'Please log in.' });
  next();
}
function ownProject(req, res) {
  const p = q('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
  if (!p) res.status(404).json({ error: 'Project not found.' });
  return p;
}

// ------------------------------------------------------------------ app
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS,
    filename: (req, f, cb) => cb(null, crypto.randomUUID() + path.extname(f.originalname).toLowerCase()),
  }),
  limits: { fileSize: 25 * 1024 * 1024, fieldSize: 5 * 1024 * 1024 },
  fileFilter: (req, f, cb) => cb(null, /\.(pdf|png|jpe?g)$/i.test(f.originalname)),
});

// --- accounts
app.post('/api/register', (req, res) => {
  const { name, firm, email, password } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  const e = String(email).trim().toLowerCase();
  if (q('SELECT 1 FROM users WHERE email = ?').get(e)) return res.status(409).json({ error: 'That email already has an account.' });
  const r = q('INSERT INTO users (name, firm, email, pw_hash) VALUES (?, ?, ?, ?)').run(name.trim(), firm?.trim() || null, e, hashPw(password));
  startSession(res, Number(r.lastInsertRowid));
  res.json({ ok: true });
});
app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const u = q('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
  if (!u || !checkPw(String(password || ''), u.pw_hash)) return res.status(401).json({ error: 'Wrong email or password.' });
  startSession(res, u.id);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  const t = cookies(req).bp_session;
  if (t) q('DELETE FROM sessions WHERE token = ?').run(t);
  res.setHeader('Set-Cookie', 'bp_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/me', auth, (req, res) => res.json(req.user));

// --- projects (architect)
app.get('/api/projects', auth, (req, res) => {
  res.json(q(`SELECT p.id, p.name, p.client_name, p.status, p.created,
      (SELECT COUNT(*) FROM floors f WHERE f.project_id = p.id) AS floors,
      (SELECT COUNT(*) FROM messages m WHERE m.project_id = p.id AND m.author_type = 'client') AS client_messages
    FROM projects p WHERE p.user_id = ? ORDER BY p.id DESC`).all(req.user.id));
});
app.post('/api/projects', auth, (req, res) => {
  const { name, client_name, client_email } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Give the project a name.' });
  const r = q('INSERT INTO projects (user_id, name, client_name, client_email, share_token) VALUES (?, ?, ?, ?, ?)')
    .run(req.user.id, name.trim(), client_name?.trim() || null, client_email?.trim() || null, token());
  res.json({ id: Number(r.lastInsertRowid) });
});
app.get('/api/projects/:id', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  res.json(projectPayload(p, true));
});
app.patch('/api/projects/:id', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  const { client_email, client_name } = req.body || {};
  if (client_email !== undefined) {
    const e = String(client_email).trim();
    if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return res.status(400).json({ error: 'That email address does not look right.' });
    q('UPDATE projects SET client_email = ? WHERE id = ?').run(e || null, p.id);
  }
  if (client_name !== undefined) q('UPDATE projects SET client_name = ? WHERE id = ?').run(String(client_name).trim() || null, p.id);
  res.json({ ok: true });
});
app.delete('/api/projects/:id', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  for (const f of q('SELECT file, plan_file FROM floors WHERE project_id = ?').all(p.id)) removeFloorFiles(f);
  q('DELETE FROM projects WHERE id = ?').run(p.id);
  res.json({ ok: true });
});
app.post('/api/projects/:id/share', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  if (p.status === 'draft') q("UPDATE projects SET status = 'awaiting' WHERE id = ?").run(p.id);
  res.json({ ok: true });
});

// --- email the review link to the client
app.post('/api/projects/:id/email', auth, async (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  if (!mailer) return res.status(503).json({ error: 'Email is not set up yet.' });
  const to = String(req.body?.to || p.client_email || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: "Enter your client's email first." });
  const base = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  const link = `${base}/review/${p.share_token}`;
  const me = req.user;
  const first = p.client_name ? p.client_name.split(' ')[0] : '';
  const text = [
    first ? `Hi ${first},` : 'Hi,', '',
    `Your 3D home design for ${p.name} is ready to view. Open the link below to walk around each floor:`, '',
    link, '',
    'When you have had a look, click "Yes, approve" or "I want changes" and tell me what you would like changed.', '',
    'Kind regards,', me.name, me.firm || '',
  ].join('\n').trim();
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222;line-height:1.5">
    <p>${first ? `Hi ${esc(first)},` : 'Hi,'}</p>
    <p>Your 3D home design for <b>${esc(p.name)}</b> is ready to view.</p>
    <p><a href="${esc(link)}" style="display:inline-block;background:#1f4e8c;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">View your 3D design</a></p>
    <p>When you have had a look, click <b>Yes, approve</b> or <b>I want changes</b> and tell me what you would like changed.</p>
    <p>Kind regards,<br>${esc(me.name)}${me.firm ? `<br>${esc(me.firm)}` : ''}</p>
    <p style="color:#888;font-size:12px">If the button does not work, copy this link: ${esc(link)}</p></div>`;
  try {
    await mailer.sendMail({
      from: { name: me.firm ? `${me.name} (${me.firm})` : me.name, address: GMAIL_USER },
      replyTo: me.email, to, subject: `Your 3D design is ready: ${p.name}`, text, html,
    });
  } catch (e) {
    console.error('Email failed:', e.message);
    const bad = /Invalid login|Username and Password|EAUTH/i.test(e.message + e.code);
    return res.status(502).json({ error: bad ? 'Gmail refused the login. Check the app password in .env.' : 'The email could not be sent. Try again.' });
  }
  q('UPDATE projects SET client_email = ? WHERE id = ?').run(to, p.id);
  if (p.status === 'draft') q("UPDATE projects SET status = 'awaiting' WHERE id = ?").run(p.id);
  res.json({ ok: true, to });
});

// --- floors
// file: the plan as uploaded; plan (optional): the browser's JPEG copy of the drawing for the 3D floors
app.post('/api/projects/:id/floors', auth, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'plan', maxCount: 1 }]), (req, res) => {
  const file = req.files?.file?.[0], plan = req.files?.plan?.[0];
  const drop = () => { for (const f of [file, plan]) if (f) fs.rmSync(f.path, { force: true }); };
  const p = ownProject(req, res);
  if (!p) return drop();
  if (!file) { drop(); return res.status(400).json({ error: 'Upload a PDF, PNG or JPG.' }); }
  let model = null;
  try { model = req.body.model ? JSON.stringify(JSON.parse(req.body.model)) : null; }
  catch { drop(); return res.status(400).json({ error: 'Bad model data.' }); }
  const level = Number.isFinite(Number(req.body.level)) ? Number(req.body.level) : 0;
  q('INSERT INTO floors (project_id, level, name, file, original_name, model_json, plan_file) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(p.id, level, (req.body.name || file.originalname).trim(), file.filename, file.originalname, model, plan?.filename || null);
  // a new upload after feedback means a new revision for the client to review
  if (p.status === 'approved' || p.status === 'changes')
    q("UPDATE projects SET status = 'awaiting' WHERE id = ?").run(p.id);
  res.json({ ok: true });
});
app.delete('/api/projects/:id/floors/:fid', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  const f = q('SELECT * FROM floors WHERE id = ? AND project_id = ?').get(Number(req.params.fid), p.id);
  if (!f) return res.status(404).json({ error: 'Floor not found.' });
  removeFloorFiles(f);
  q('DELETE FROM floors WHERE id = ?').run(f.id);
  res.json({ ok: true });
});
app.get('/api/projects/:id/floors/:fid/file', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  sendFloorFile(res, p.id, req.params.fid);
});
app.get('/api/projects/:id/floors/:fid/plan', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  sendFloorPlan(res, p.id, req.params.fid);
});

// --- messages (architect replies)
app.post('/api/projects/:id/messages', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  const body = String(req.body?.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Write a message.' });
  q("INSERT INTO messages (project_id, author_type, author_name, kind, body) VALUES (?, 'architect', ?, 'comment', ?)")
    .run(p.id, req.user.name, body.slice(0, 5000));
  res.json({ ok: true });
});

// --- client review (no login: the link is the key)
function sharedProject(req, res) {
  const p = q('SELECT * FROM projects WHERE share_token = ?').get(String(req.params.token));
  if (!p) res.status(404).json({ error: 'This review link is not valid.' });
  return p;
}
app.get('/api/share/:token', (req, res) => {
  const p = sharedProject(req, res); if (!p) return;
  res.json(projectPayload(p, false));
});
app.get('/api/share/:token/floors/:fid/file', (req, res) => {
  const p = sharedProject(req, res); if (!p) return;
  sendFloorFile(res, p.id, req.params.fid);
});
app.get('/api/share/:token/floors/:fid/plan', (req, res) => {
  const p = sharedProject(req, res); if (!p) return;
  sendFloorPlan(res, p.id, req.params.fid);
});
app.post('/api/share/:token/feedback', (req, res) => {
  const p = sharedProject(req, res); if (!p) return;
  const { decision, comment, name } = req.body || {};
  const kind = ['approve', 'changes', 'comment'].includes(decision) ? decision : null;
  const body = String(comment || '').trim().slice(0, 5000);
  if (!kind) return res.status(400).json({ error: 'Choose approve or request changes.' });
  if (kind !== 'approve' && !body) return res.status(400).json({ error: 'Tell the architect what you would like changed.' });
  q("INSERT INTO messages (project_id, author_type, author_name, kind, body) VALUES (?, 'client', ?, ?, ?)")
    .run(p.id, String(name || p.client_name || 'Client').trim().slice(0, 100), kind, body);
  if (kind !== 'comment') q('UPDATE projects SET status = ? WHERE id = ?').run(kind === 'approve' ? 'approved' : 'changes', p.id);
  res.json({ ok: true });
});
app.get('/review/:token', (req, res) => res.sendFile(path.join(ROOT, 'public', 'review.html')));

// ------------------------------------------------------------------ shared
function projectPayload(p, forOwner) {
  const architect = q('SELECT name, firm FROM users WHERE id = ?').get(p.user_id);
  const floors = q('SELECT id, level, name, original_name, model_json, plan_file FROM floors WHERE project_id = ? ORDER BY level, id').all(p.id)
    .map(f => ({ id: f.id, level: f.level, name: f.name, original_name: f.original_name,
      model: f.model_json ? JSON.parse(f.model_json) : null, has_plan: !!f.plan_file }));
  const messages = q('SELECT id, author_type, author_name, kind, body, created FROM messages WHERE project_id = ? ORDER BY id').all(p.id);
  return {
    id: forOwner ? p.id : undefined,
    name: p.name, client_name: p.client_name, status: p.status, created: p.created,
    share_token: forOwner ? p.share_token : undefined,
    client_email: forOwner ? p.client_email : undefined,
    public_url: forOwner ? PUBLIC_URL || null : undefined,
    can_email: forOwner ? !!mailer : undefined,
    architect, floors, messages,
  };
}
function sendFloorFile(res, projectId, fid) {
  const f = q('SELECT file, original_name FROM floors WHERE id = ? AND project_id = ?').get(Number(fid), projectId);
  if (!f) return res.status(404).end();
  res.setHeader('Content-Disposition', `inline; filename="${(f.original_name || f.file).replace(/[^\w.\- ]/g, '_')}"`);
  res.sendFile(path.join(UPLOADS, f.file));
}
function sendFloorPlan(res, projectId, fid) {
  const f = q('SELECT plan_file FROM floors WHERE id = ? AND project_id = ?').get(Number(fid), projectId);
  if (!f?.plan_file) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');   // never changes for a floor
  res.sendFile(path.join(UPLOADS, f.plan_file));
}
function removeFloorFiles(f) {
  for (const name of [f.file, f.plan_file]) if (name) fs.rmSync(path.join(UPLOADS, name), { force: true });
}

app.listen(PORT, () => {
  console.log(`Blueline running at http://localhost:${PORT}`);
  if (PUBLIC_URL) console.log(`Client links will use ${PUBLIC_URL}`);
  console.log(mailer ? `Emails will be sent from ${GMAIL_USER}` : 'Email not set up (see .env.example): the email button opens your own email app instead.');
});
