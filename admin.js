// AtlasMeat — owner-only admin panel.
// One shared password (ADMIN_PASSWORD) issues a signed cookie; every /admin/api
// call is checked against it. Nothing here is reachable from the chat client.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SESSION_TTL = 12 * 60 * 60 * 1000; // 12 hours
const LOGIN_WINDOW = 10 * 60 * 1000;     // 10 minutes
const LOGIN_MAX = 6;                     // attempts per IP per window
const UPLOAD_NAME_RE = /^[a-f0-9]{18}\.(png|jpg|webp|gif)$/;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 1) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function fmtUa(ua) {
  const s = String(ua || '');
  const browser = /Edg\//.test(s) ? 'Edge' : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Other';
  const os = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android'
    : /iPhone|iPad/.test(s) ? 'iOS' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '?';
  return `${browser} / ${os}`;
}

// Optional address allowlist for the whole panel: ADMIN_ALLOW_IPS="1.2.3.4,5.6.7.*".
// Empty/unset means "reachable from anywhere with the password only", so a
// lockout is fixed by clearing the variable on the server.
function allowList() {
  return String(process.env.ADMIN_ALLOW_IPS || '')
    .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}
function ipAllowed(ip, list) {
  const v4 = String(ip || '').replace(/^::ffff:/, '');
  return list.some((rule) => {
    if (rule === v4) return true;
    if (rule.endsWith('*')) return v4.startsWith(rule.slice(0, -1));
    return false;
  });
}

function attachAdmin({ app, ctx }) {
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!password) {
    console.warn('admin panel disabled: set ADMIN_PASSWORD in the environment');
    return false;
  }
  const key = sha256('atlas-admin:' + password);
  const sign = (exp) => crypto.createHmac('sha256', key).update(String(exp)).digest('hex');
  const verify = (value) => {
    const [exp, sig] = String(value || '').split('.');
    const ms = Number(exp);
    if (!ms || !sig || ms < Date.now()) return false;
    return safeEqual(sig, sign(ms));
  };
  const isAuthed = (req) => verify(parseCookies(req.headers.cookie).am_admin);

  const attempts = new Map(); // ip -> { count, reset }
  function tooMany(ip) {
    const now = Date.now();
    let a = attempts.get(ip);
    if (!a || now > a.reset) { a = { count: 0, reset: now + LOGIN_WINDOW }; attempts.set(ip, a); }
    a.count += 1;
    return a.count > LOGIN_MAX;
  }

  // ── address allowlist ─────────────────────────────────────────────────
  const allow = allowList();
  if (allow.length) {
    app.use('/admin', (req, res, next) => {
      if (ipAllowed(ctx.clientIp(req), allow)) return next();
      res.status(403).type('text/plain').send('Admin panel is restricted to allowed addresses.');
    });
    console.log('admin panel: restricted to ' + allow.join(', '));
  } else {
    console.log('admin panel: open to any address (set ADMIN_ALLOW_IPS to restrict)');
  }

  const json = express_json();
  const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
  const requireAuth = (req, res, next) => {
    if (!isAuthed(req)) return res.status(401).json({ error: 'not signed in' });
    next();
  };
  const route = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (e) { res.status(500).json({ error: e.message }); }
  };

  // ── login / logout ────────────────────────────────────────────────────
  app.post('/admin/login', json, noStore, (req, res) => {
    const ip = ctx.clientIp(req);
    if (tooMany(ip)) return res.status(429).json({ error: 'Too many attempts. Wait 10 minutes.' });
    const given = String((req.body && req.body.password) || '');
    if (!safeEqual(sha256(given).toString('hex'), sha256(password).toString('hex'))) {
      return res.status(403).json({ error: 'Wrong password.' });
    }
    attempts.delete(ip);
    const value = `${Date.now() + SESSION_TTL}.${sign(Date.now() + SESSION_TTL)}`;
    res.cookie('am_admin', value, {
      path: '/admin',
      httpOnly: true,
      sameSite: 'strict',
      secure: !!req.secure,
      maxAge: SESSION_TTL,
    });
    console.log(`admin: login from ${ip}`);
    res.json({ ok: true });
  });

  app.post('/admin/logout', noStore, (req, res) => {
    res.clearCookie('am_admin', { path: '/admin' });
    res.json({ ok: true });
  });

  // ── the panel page ────────────────────────────────────────────────────
  app.get('/admin', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    res.sendFile(path.join(__dirname, 'admin.html'));
  });

  // ── state ─────────────────────────────────────────────────────────────
  app.get('/admin/api/state', requireAuth, noStore, (req, res) => {
    const channelName = (id) => {
      const ch = ctx.channels.get(id);
      return ch ? ch.name : '';
    };
    const users = [...ctx.users.values()].map((u) => ({
      id: u.id,
      name: u.name || '(not signed in)',
      ip: u.ip || '',
      ua: fmtUa(u.userAgent),
      channelId: u.channelId || '',
      channelName: channelName(u.channelId),
      muted: !!u.muted,
      deafened: !!u.deafened,
      forcedMute: !!u.forcedMute,
      forcedDeafen: !!u.forcedDeafen,
      sharing: !!u.sharing,
      connectedAt: u.connectedAt || 0,
    }));
    const channels = [...ctx.channels.values()].map((c) => ({
      id: c.id,
      name: c.name,
      locked: !!c.passwordHash,
      members: [...ctx.users.values()].filter((u) => u.channelId === c.id).length,
      messages: (c.messages || []).length,
    }));
    res.json({
      me: ctx.clientIp(req),
      now: Date.now(),
      users,
      channels,
      bans: ctx.listBans(),
      adminsOnline: 1,
    });
  });

  app.get('/admin/api/messages', requireAuth, noStore, (req, res) => {
    const ch = ctx.channels.get(String(req.query.channel || ''));
    if (!ch) return res.status(404).json({ error: 'channel not found' });
    res.json({
      channel: { id: ch.id, name: ch.name, locked: !!ch.passwordHash },
      messages: (ch.messages || []).map((m) => ({
        id: m.id, userId: m.userId || '', name: m.name || '', text: m.text || '',
        image: m.image || '', ts: m.ts, edited: !!m.edited,
      })),
    });
  });

  // ── users: kick ───────────────────────────────────────────────────────
  app.post('/admin/api/kick', requireAuth, json, noStore, (req, res) => {
    const id = String((req.body && req.body.userId) || '');
    const user = ctx.users.get(id);
    if (!user) return res.status(404).json({ error: 'user not connected' });
    console.log(`admin: kick ${user.name || id} (${user.ip})`);
    ctx.kickUser(user, 'An admin removed you from the room.');
    res.json({ ok: true });
  });

  // ── force mute / deafen ───────────────────────────────────────────────
  // The server owns the flag: the browser is told about it, but cannot clear it
  // with its own update messages, and the flag survives a reconnect because it
  // is keyed by address. Only this endpoint can lift it.
  app.post('/admin/api/user/audio', requireAuth, json, noStore, (req, res) => {
    const body = req.body || {};
    const user = ctx.users.get(String(body.userId || ''));
    if (!user) return res.status(404).json({ error: 'user not connected' });
    const patch = {};
    if (typeof body.muted === 'boolean') patch.muted = body.muted;
    if (typeof body.deafened === 'boolean') patch.deafened = body.deafened;
    const cur = ctx.setForcedAudio(user.ip, patch);
    // Apply to every live connection from that address, not just this one.
    for (const u of ctx.users.values()) {
      if (u.ip !== user.ip) continue;
      u.forcedMute = !!cur.muted;
      u.forcedDeafen = !!cur.deafened;
      if (cur.deafened) { u.deafened = true; u.muted = true; }
      else {
        if (typeof patch.deafened === 'boolean') u.deafened = patch.deafened;
        if (cur.muted) u.muted = true;
        else if (typeof patch.muted === 'boolean') u.muted = patch.muted;
      }
      ctx.send(u.ws, { type: 'admin-state', muted: !!u.muted, deafened: !!u.deafened });
    }
    ctx.broadcastState();
    console.log(`admin: ${user.name || user.id} (${user.ip}) muted=${!!user.muted} deafened=${!!user.deafened} forced`);
    res.json({ ok: true, muted: !!user.muted, deafened: !!user.deafened, forcedMute: !!user.forcedMute, forcedDeafen: !!user.forcedDeafen });
  });

  // ── announcement from the panel ───────────────────────────────────────
  app.post('/admin/api/broadcast', requireAuth, json, noStore, (req, res) => {
    const body = req.body || {};
    const text = String(body.text || '').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'empty message' });
    const targetId = String(body.channelId || '');
    const targets = targetId ? [ctx.channels.get(targetId)].filter(Boolean) : [...ctx.channels.values()];
    if (!targets.length) return res.status(404).json({ error: 'channel not found' });
    const sent = [];
    for (const ch of targets) {
      const message = {
        id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        userId: 'admin',
        name: 'Admin',
        text,
        ts: Date.now(),
        system: true,
      };
      if (!Array.isArray(ch.messages)) ch.messages = [];
      ch.messages.push(message);
      if (ch.messages.length > ctx.MAX_CHAT) ch.messages.splice(0, ch.messages.length - ctx.MAX_CHAT);
      try { ctx.saveMessageRow(ch.id, message); } catch (_) { /* history only */ }
      ctx.broadcastChannel(ch.id, { type: 'chat', channelId: ch.id, message });
      sent.push(ch.name);
    }
    console.log(`admin: announcement in ${sent.join(', ')}`);
    res.json({ ok: true, channels: sent });
  });

  // ── server log ────────────────────────────────────────────────────────
  app.get('/admin/api/logs', requireAuth, noStore, (req, res) => {
    const n = Math.min(500, Math.max(20, Number(req.query.n) || 200));
    execFile('journalctl', ['-u', 'atlasmeat', '-n', String(n), '--no-pager', '-o', 'short-iso'],
      { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) return res.status(500).json({ error: 'journalctl failed: ' + (err.message || 'unknown') });
        res.type('text/plain').send(stdout || '(no log lines)');
      });
  });

  // ── IP bans ───────────────────────────────────────────────────────────
  app.post('/admin/api/ban', requireAuth, json, noStore, (req, res) => {
    const body = req.body || {};
    let ip = String(body.ip || '').trim();
    if (!ip && body.userId) {
      const user = ctx.users.get(String(body.userId));
      if (user) ip = user.ip || '';
    }
    if (!ip) return res.status(400).json({ error: 'no IP address' });
    if (ip === ctx.clientIp(req)) return res.status(400).json({ error: 'That is your own address.' });
    ctx.banIp(ip, String(body.reason || '').slice(0, 200));
    let kicked = 0;
    for (const u of [...ctx.users.values()]) {
      if (u.ip === ip) { ctx.kickUser(u, 'Your address was blocked.'); kicked += 1; }
    }
    console.log(`admin: ban ${ip} (${kicked} connection(s) dropped)`);
    res.json({ ok: true, kicked });
  });

  app.post('/admin/api/unban', requireAuth, json, noStore, (req, res) => {
    const ip = String((req.body && req.body.ip) || '').trim();
    if (!ip) return res.status(400).json({ error: 'no IP address' });
    ctx.unbanIp(ip);
    console.log(`admin: unban ${ip}`);
    res.json({ ok: true });
  });

  // ── chat moderation ───────────────────────────────────────────────────
  function dropMessage(channelId, messageId) {
    const ch = ctx.channels.get(channelId);
    if (!ch) return false;
    const idx = (ch.messages || []).findIndex((m) => m.id === messageId);
    if (idx === -1) return false;
    const m = ch.messages[idx];
    ch.messages.splice(idx, 1);
    ctx.dbRun('DELETE FROM messages WHERE id = ?', [messageId]);
    if (m.image) ctx.deleteUploadFile(m.image);
    ctx.broadcastChannel(channelId, { type: 'chat-deleted', channelId, id: messageId });
    return true;
  }

  app.post('/admin/api/message/delete', requireAuth, json, noStore, (req, res) => {
    const body = req.body || {};
    let channelId = String(body.channelId || '');
    const messageId = String(body.id || '');
    if (!messageId) return res.status(400).json({ error: 'no message id' });
    if (!channelId) {
      for (const ch of ctx.channels.values()) {
        if ((ch.messages || []).some((m) => m.id === messageId)) { channelId = ch.id; break; }
      }
    }
    if (!channelId) return res.status(404).json({ error: 'message not found' });
    if (!dropMessage(channelId, messageId)) return res.status(404).json({ error: 'message not found' });
    console.log(`admin: deleted message ${messageId} in ${channelId}`);
    res.json({ ok: true });
  });

  app.post('/admin/api/message/clear', requireAuth, json, noStore, (req, res) => {
    const channelId = String((req.body && req.body.channelId) || '');
    const ch = ctx.channels.get(channelId);
    if (!ch) return res.status(404).json({ error: 'channel not found' });
    const count = (ch.messages || []).length;
    ch.messages.forEach((m) => { if (m.image) ctx.deleteUploadFile(m.image); });
    ch.messages.length = 0;
    ctx.dbRun('DELETE FROM messages WHERE channel_id = ?', [channelId]);
    ctx.broadcastChannel(channelId, { type: 'chat-cleared', channelId });
    console.log(`admin: cleared ${count} message(s) in ${channelId}`);
    res.json({ ok: true, removed: count });
  });

  // ── channels ──────────────────────────────────────────────────────────
  app.post('/admin/api/channel/password', requireAuth, json, noStore, (req, res) => {
    const body = req.body || {};
    const ch = ctx.channels.get(String(body.channelId || ''));
    if (!ch) return res.status(404).json({ error: 'channel not found' });
    const raw = String(body.password || '');
    ch.passwordHash = raw.trim() ? ctx.hashPassword(raw) : null;
    ctx.saveChannelRow(ch);
    ctx.broadcastState();
    console.log(`admin: channel ${ch.name} ${ch.passwordHash ? 'locked' : 'unlocked'}`);
    res.json({ ok: true, locked: !!ch.passwordHash });
  });

  app.post('/admin/api/channel/delete', requireAuth, json, noStore, (req, res) => {
    const id = String((req.body && req.body.channelId) || '');
    const ch = ctx.channels.get(id);
    if (!ch) return res.status(404).json({ error: 'channel not found' });
    if (ctx.channels.size <= 1) return res.status(400).json({ error: 'last channel' });
    (ch.messages || []).forEach((m) => { if (m.image) ctx.deleteUploadFile(m.image); });
    for (const u of ctx.channelMembers(id)) {
      u.channelId = null;
      u.sharing = false;
      ctx.send(u.ws, { type: 'channel-deleted', channelId: id });
    }
    ctx.channels.delete(id);
    ctx.deleteChannelRows(id);
    ctx.broadcastState();
    console.log(`admin: deleted channel ${ch.name}`);
    res.json({ ok: true });
  });

  // ── stored images ─────────────────────────────────────────────────────
  function uploadFiles() {
    let names = [];
    try { names = fs.readdirSync(ctx.UPLOAD_DIR); } catch (_) { return []; }
    const used = new Set();
    if (ctx.db) {
      try {
        ctx.db.prepare('SELECT image FROM messages WHERE image IS NOT NULL').all()
          .forEach((r) => { if (r.image) used.add(path.basename(r.image)); });
      } catch (_) { /* ignore */ }
    }
    return names.filter((n) => UPLOAD_NAME_RE.test(n)).map((n) => {
      let size = 0, ts = 0;
      try { const st = fs.statSync(path.join(ctx.UPLOAD_DIR, n)); size = st.size; ts = st.mtimeMs; } catch (_) {}
      return { name: n, size, ts, used: used.has(n), url: '/uploads/' + n };
    }).sort((a, b) => b.ts - a.ts);
  }

  app.get('/admin/api/uploads', requireAuth, noStore, (req, res) => {
    res.json({ files: uploadFiles() });
  });

  app.post('/admin/api/upload/delete', requireAuth, json, noStore, (req, res) => {
    const name = path.basename(String((req.body && req.body.name) || ''));
    if (!UPLOAD_NAME_RE.test(name)) return res.status(400).json({ error: 'bad file name' });
    const ref = '/uploads/' + name;
    // Detach the file from every message that still shows it, then drop it.
    for (const ch of ctx.channels.values()) {
      for (const m of [...(ch.messages || [])]) {
        if (m.image !== ref) continue;
        dropMessage(ch.id, m.id);
      }
    }
    try { fs.unlinkSync(path.join(ctx.UPLOAD_DIR, name)); }
    catch (e) { if (e.code !== 'ENOENT') return res.status(500).json({ error: e.message }); }
    console.log(`admin: deleted upload ${name}`);
    res.json({ ok: true });
  });

  console.log('admin panel: enabled at /admin');
  return true;
}

// Small helper so the admin router can parse JSON without depending on the
// caller having configured body parsing globally.
function express_json() {
  // eslint-disable-next-line global-require
  const express = require('express');
  return express.json({ limit: '64kb' });
}

module.exports = { attachAdmin };
