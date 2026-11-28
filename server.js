// AtlasMeat — signaling server (Express + WebSocket)
// Serves the frontend from ./public and relays WebRTC signaling between peers.

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const { WebSocketServer } = require('ws');

// SFU mode: set SFU=1 to relay media through the server (one uplink per client)
// instead of the peer-to-peer mesh. Falls back to mesh when the module is missing.
const SFU_REQUESTED = process.env.SFU === '1';
let sfu = null;

const PORT = process.env.PORT || 3000;

// Persistent data lives outside the deploy directory on a VPS so a redeploy or
// restart never loses channels, passwords or chat history.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(DATA_DIR, 'uploads');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'atlasmeat.db');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (_) {}

if (SFU_REQUESTED) {
  try {
    const { Sfu } = require('./sfu-server');
    sfu = new Sfu({ send: (user, msg) => send(user.ws, msg), log: (m) => console.log(m) });
    console.log('SFU mode: enabled');
  } catch (e) {
    console.warn('SFU requested but unavailable, using mesh:', e.message);
  }
}
const SFU_ON = !!sfu;

const app = express();
app.set('trust proxy', 'loopback');

// Real client address. nginx proxies to 127.0.0.1 and forwards the original
// address, so the forwarded header is only trusted when that hop is loopback.
function clientIp(req) {
  const sock = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const loopback = sock === '127.0.0.1' || sock === '::1';
  const fwd = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim();
  if (loopback && fwd) return fwd.replace(/^::ffff:/, '');
  return sock;
}

app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/favicon.ico', (req, res) => res.status(204).end());

// Blocked addresses get nothing at all: no page, no image, no signalling.
app.use((req, res, next) => {
  if (isBanned(clientIp(req))) return res.status(403).type('text/plain').send('Access blocked.');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ---- Chat images ----
// Uploaded files are named by us and served with nosniff; only raster formats
// are accepted (no SVG, so an upload can never run script on our origin).
const UPLOAD_MAX = 6 * 1024 * 1024;
const UPLOAD_NAME_RE = /^\/uploads\/[a-f0-9]{18}\.(png|jpg|webp|gif)$/;

app.use('/uploads', express.static(UPLOAD_DIR, {
  immutable: true,
  maxAge: '30d',
  index: false,
  dotfiles: 'deny',
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  },
}));

function sniffImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buf.length > 6) {
    const head = buf.toString('ascii', 0, 6);
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  }
  return null;
}

app.post('/upload', express.raw({ type: '*/*', limit: UPLOAD_MAX }), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = String(req.get('x-upload-token') || '');
  const user = token ? [...users.values()].find((u) => u.uploadToken && u.uploadToken === token) : null;
  if (!user) return res.status(401).json({ error: 'Not signed in. Reconnect and try again.' });

  const now = Date.now();
  if (!user.uploadWindow || now > user.uploadWindow.reset) user.uploadWindow = { count: 0, reset: now + 60000 };
  user.uploadWindow.count += 1;
  if (user.uploadWindow.count > 12) return res.status(429).json({ error: 'Too many images. Wait a minute.' });

  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || buf.length < 32) return res.status(400).json({ error: 'Empty upload.' });
  const ext = sniffImage(buf);
  if (!ext) return res.status(415).json({ error: 'Only PNG, JPEG, WebP or GIF images.' });
  const name = crypto.randomBytes(9).toString('hex') + '.' + ext;
  try {
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  } catch (e) {
    console.error('upload write failed:', e.message);
    return res.status(500).json({ error: 'Could not store the image.' });
  }
  res.json({ url: '/uploads/' + name });
});

// ---- TURN credentials (Cloudflare Realtime TURN, free tier) ----
// Set CF_TURN_KEY_ID and CF_TURN_API_TOKEN in the environment (Render → Environment).
// Without them the app still works, but only STUN is used and strict NATs may fail.
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const CF_TURN_API_TOKEN = process.env.CF_TURN_API_TOKEN || '';
const TURN_TTL = 86400; // seconds
let turnCache = null; // { iceServers, expires }
let meteredCache = null; // { iceServers, expires }

app.get('/turn', async (req, res) => {
  res.set('Cache-Control', 'no-store');

  // Generic TURN relay (e.g. your own coturn on an Iranian VPS).
  // TURN_URL is a comma-separated list of turn:/turns: URLs.
  const gUrl = process.env.TURN_URL || '';
  const gUser = process.env.TURN_USERNAME || '';
  const gPass = process.env.TURN_PASSWORD || '';
  if (gUrl && gUser && gPass) {
    const urls = gUrl.split(',').map((s) => s.trim()).filter(Boolean);
    if (urls.length) {
      return res.json({ iceServers: [{ urls, username: gUser, credential: gPass }] });
    }
  }

  // Metered Open Relay (free 20 GB/month, no card). Tries a Middle East PoP
  // first so Iranian users get a much shorter relay path than Europe.
  const mKey = process.env.METERED_API_KEY || '';
  const mApp = process.env.METERED_APP || '';
  const mRegion = process.env.METERED_REGION || 'middle_east';
  if (mKey && mApp) {
    if (meteredCache && meteredCache.expires > Date.now()) {
      return res.json({ iceServers: meteredCache.iceServers });
    }
    try {
      const u = `https://${mApp}.metered.live/api/v1/turn/credentials` +
        `?apiKey=${encodeURIComponent(mKey)}&region=${encodeURIComponent(mRegion)}`;
      const r = await fetch(u);
      if (r.ok) {
        const list = await r.json();
        if (Array.isArray(list) && list.length) {
          meteredCache = { iceServers: list, expires: Date.now() + 30 * 60 * 1000 };
          return res.json({ iceServers: list });
        }
      } else {
        console.error('Metered TURN failed:', r.status, await r.text());
      }
    } catch (e) {
      console.error('Metered TURN error:', e.message);
    }
  }

  // ExpressTURN free plan (1 TB/month, email signup, no card).
  // Set EXPRESSTURN_USERNAME and EXPRESSTURN_PASSWORD in the environment.
  const eu = process.env.EXPRESSTURN_USERNAME || '';
  const ep = process.env.EXPRESSTURN_PASSWORD || '';
  if (eu && ep) {
    return res.json({
      iceServers: [
        {
          urls: [
            'turn:free.expressturn.com:3478?transport=udp',
            'turn:free.expressturn.com:3478?transport=tcp',
            'turn:free.expressturn.com:80?transport=tcp',
            'turn:free.expressturn.com:443?transport=tcp',
          ],
          username: eu,
          credential: ep,
        },
      ],
    });
  }

  if (!CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) {
    return res.json({ iceServers: [] });
  }
  if (turnCache && turnCache.expires > Date.now()) {
    return res.json({ iceServers: turnCache.iceServers });
  }
  try {
    const keyUrl = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(CF_TURN_KEY_ID)}`;
    const payload = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CF_TURN_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: TURN_TTL }),
    };
    // Current Cloudflare API path; fall back to the older one if needed.
    let r = await fetch(`${keyUrl}/credentials/generate-ice-servers`, payload);
    if (r.status === 404) {
      r = await fetch(`${keyUrl}/credentials/generate`, payload);
    }
    if (!r.ok) {
      console.error('TURN credentials failed:', r.status, await r.text());
      return res.json({ iceServers: [] });
    }
    const data = await r.json();
    // Cloudflare returns { iceServers: [ {urls:[...]}, {urls:[...], username, credential} ] }
    const ice = data && data.iceServers ? data.iceServers : null;
    const list = ice ? (Array.isArray(ice) ? ice : [ice]) : [];
    turnCache = { iceServers: list, expires: Date.now() + (TURN_TTL - 300) * 1000 };
    res.json({ iceServers: list });
  } catch (e) {
    console.error('TURN credentials error:', e.message);
    res.json({ iceServers: [] });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ---- In-memory state ----
const users = new Map();    // userId -> { id, name, ws, channelId, muted, deafened, sharing }
const channels = new Map(); // channelId -> { id, name, messages: [...] }
let idSeq = 1;

function newUserId() {
  return 'u' + (idSeq++) + '_' + Math.random().toString(36).slice(2, 7);
}
function newChannelId() {
  return 'c' + Math.random().toString(36).slice(2, 8);
}

function normalizeName(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 24);
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  try {
    const [salt, hash] = String(stored || '').split(':');
    if (!salt || !hash) return false;
    const actual = crypto.scryptSync(String(password || ''), salt, 32);
    const expected = Buffer.from(hash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

const MAX_CHAT = 200;

// ---- Persistence (SQLite through node:sqlite) ----
// Channels, their password hashes and chat history survive restarts; users stay
// in memory because they are tied to an open socket.
let db = null;
try {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      password_hash TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      user_id TEXT,
      name TEXT,
      text TEXT,
      image TEXT,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_channel_ts ON messages (channel_id, ts);
    CREATE TABLE IF NOT EXISTS bans (
      ip TEXT PRIMARY KEY,
      reason TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  try { db.exec('ALTER TABLE messages ADD COLUMN edited INTEGER NOT NULL DEFAULT 0'); }
  catch (_) { /* column already there */ }
  console.log('state store:', DB_PATH);
} catch (e) {
  console.warn('state persistence disabled:', e.message);
}

function dbRun(sql, params) {
  if (!db) return;
  try { db.prepare(sql).run(...params); }
  catch (e) { console.warn('db write failed:', e.message); }
}
function saveChannelRow(ch) {
  dbRun(
    `INSERT INTO channels (id, name, password_hash, position, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, password_hash = excluded.password_hash`,
    [ch.id, ch.name, ch.passwordHash || null, ch.position || 0, ch.createdAt || Date.now()]
  );
}
function deleteChannelRows(id) {
  dbRun('DELETE FROM messages WHERE channel_id = ?', [id]);
  dbRun('DELETE FROM channels WHERE id = ?', [id]);
}

// ---- IP bans (admin panel) ----
function listBans() {
  if (!db) return [];
  try {
    return db.prepare('SELECT ip, reason, created_at FROM bans ORDER BY created_at DESC').all()
      .map((r) => ({ ip: r.ip, reason: r.reason || '', ts: r.created_at }));
  } catch (_) { return []; }
}
function isBanned(ip) {
  if (!db || !ip) return false;
  try { return !!db.prepare('SELECT 1 AS hit FROM bans WHERE ip = ?').get(ip); }
  catch (_) { return false; }
}
function banIp(ip, reason) {
  dbRun(
    `INSERT INTO bans (ip, reason, created_at) VALUES (?, ?, ?)
     ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason`,
    [ip, String(reason || '').slice(0, 200), Date.now()]
  );
}
function unbanIp(ip) {
  dbRun('DELETE FROM bans WHERE ip = ?', [ip]);
}
function saveMessageRow(channelId, m) {
  dbRun(
    'INSERT OR REPLACE INTO messages (id, channel_id, user_id, name, text, image, ts, edited) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [m.id, channelId, m.userId || null, m.name || '', m.text || '', m.image || null, m.ts, m.edited ? 1 : 0]
  );
  dbRun(
    `DELETE FROM messages WHERE channel_id = ? AND id NOT IN (
       SELECT id FROM messages WHERE channel_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?
     )`,
    [channelId, channelId, MAX_CHAT]
  );
}
function channelHistory(channelId) {
  if (!db) return [];
  try {
    const rows = db.prepare(
      'SELECT id, user_id, name, text, image, ts, edited FROM messages WHERE channel_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?'
    ).all(channelId, MAX_CHAT);
    return rows.reverse().map((r) => {
      const m = { id: r.id, userId: r.user_id || '', name: r.name || '', text: r.text || '', ts: r.ts };
      if (r.image) m.image = r.image;
      if (r.edited) m.edited = true;
      return m;
    });
  } catch (e) { console.warn('db read failed:', e.message); return []; }
}
// Drop the file behind a deleted image message, unless another message still
// points at the same upload.
function deleteUploadFile(imageRef) {
  const name = path.basename(String(imageRef || ''));
  if (!name || !UPLOAD_NAME_RE.test(`/uploads/${name}`)) return;
  try {
    if (db && db.prepare('SELECT 1 AS hit FROM messages WHERE image = ? LIMIT 1').get(`/uploads/${name}`)) return;
    fs.unlinkSync(path.join(UPLOAD_DIR, name));
  } catch (_) { /* already gone */ }
}

// Images whose message fell out of the history (or whose channel was deleted)
// are invisible but still on disk, so sweep them once in a while. Files newer
// than a day are kept: an upload that is still in flight has no message yet.
const UPLOAD_GRACE_MS = 24 * 60 * 60 * 1000;
function cleanupOrphanUploads() {
  if (!db) return;
  try {
    const used = new Set();
    db.prepare('SELECT image FROM messages WHERE image IS NOT NULL').all()
      .forEach((r) => { if (r.image) used.add(path.basename(r.image)); });
    const now = Date.now();
    let removed = 0;
    for (const name of fs.readdirSync(UPLOAD_DIR)) {
      if (!/^[a-f0-9]{18}\.(png|jpg|webp|gif)$/.test(name) || used.has(name)) continue;
      const full = path.join(UPLOAD_DIR, name);
      try {
        if (now - fs.statSync(full).mtimeMs < UPLOAD_GRACE_MS) continue;
        fs.unlinkSync(full);
        removed += 1;
      } catch (_) { /* already gone */ }
    }
    if (removed) console.log('uploads cleanup: removed', removed, 'orphan file(s)');
  } catch (e) {
    console.warn('uploads cleanup failed:', e.message);
  }
}

function loadChannels() {
  channels.clear();
  let rows = [];
  if (db) {
    try {
      rows = db.prepare('SELECT id, name, password_hash, position, created_at FROM channels ORDER BY position, created_at').all();
    } catch (e) { console.warn('db read failed:', e.message); }
  }
  if (!rows.length) {
    [['c_lounge', 'Lounge'], ['c_gaming', 'Gaming'], ['c_study', 'Study']].forEach(([id, name], i) => {
      const ch = { id, name, messages: [], passwordHash: null, position: i, createdAt: Date.now() };
      channels.set(id, ch);
      saveChannelRow(ch);
    });
    return;
  }
  rows.forEach((r) => {
    channels.set(r.id, {
      id: r.id,
      name: r.name,
      messages: channelHistory(r.id),
      passwordHash: r.password_hash || null,
      position: r.position || 0,
      createdAt: r.created_at || Date.now(),
    });
  });
}
loadChannels();

// ---- Helpers ----
function send(ws, msg) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(msg)); } catch (_) { /* ignore */ }
  }
}
// Disconnect a client for good (kick or ban). The close handler does the cleanup.
function kickUser(user, reason) {
  if (!user) return false;
  send(user.ws, { type: 'kicked', message: reason || 'An admin removed you.' });
  try { user.ws.close(4002, 'kicked'); } catch (_) { /* ignore */ }
  return true;
}
function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const u of users.values()) {
    if (u.ws.readyState === 1) {
      try { u.ws.send(s); } catch (_) { /* ignore */ }
    }
  }
}
function channelMembers(channelId) {
  return [...users.values()].filter((u) => u.channelId === channelId);
}
function broadcastChannel(channelId, msg, exceptId) {
  const s = JSON.stringify(msg);
  for (const u of channelMembers(channelId)) {
    if (u.id !== exceptId && u.ws.readyState === 1) {
      try { u.ws.send(s); } catch (_) { /* ignore */ }
    }
  }
}
function publicUsers() {
  return [...users.values()].map((u) => ({
    id: u.id,
    name: u.name,
    channelId: u.channelId,
    muted: u.muted,
    deafened: u.deafened,
    sharing: u.sharing,
  }));
}
function publicChannels() {
  return [...channels.values()].map((c) => ({ id: c.id, name: c.name, locked: !!c.passwordHash }));
}
function broadcastState() {
  broadcast({ type: 'state', users: publicUsers(), channels: publicChannels() });
}

// ---- Admin-enforced audio ----
// A forced mute/deafen is owned by the server, not the browser: the client's own
// update messages cannot clear it, and it is remembered per address so a
// reconnect does not shed it. Only the admin panel can lift it.
const forcedAudio = new Map(); // ip -> { muted: bool, deafened: bool }

function applyForcedAudio(user) {
  const f = forcedAudio.get(user.ip);
  user.forcedMute = !!(f && f.muted);
  user.forcedDeafen = !!(f && f.deafened);
  if (user.forcedMute) user.muted = true;
  if (user.forcedDeafen) { user.deafened = true; user.muted = true; }
  return user.forcedMute || user.forcedDeafen;
}

function setForcedAudio(ip, patch) {
  const cur = forcedAudio.get(ip) || { muted: false, deafened: false };
  if (typeof patch.muted === 'boolean') cur.muted = patch.muted;
  if (typeof patch.deafened === 'boolean') cur.deafened = patch.deafened;
  if (cur.deafened) cur.muted = true;
  if (!cur.muted && !cur.deafened) forcedAudio.delete(ip);
  else forcedAudio.set(ip, cur);
  return cur;
}

function leaveChannel(user) {
  const old = user.channelId;
  if (!old) return;
  user.channelId = null;
  user.sharing = false;
  broadcastChannel(old, { type: 'peer-left', peerId: user.id });
  broadcastState();
}

function joinChannel(user, channelId, password) {
  const ch = channels.get(channelId);
  if (!ch) {
    send(user.ws, { type: 'error', message: 'Channel not found.' });
    return;
  }
  if (user.channelId === channelId) return;
  if (ch.passwordHash) {
    const pw = String(password || '');
    if (!pw) {
      send(user.ws, { type: 'channel-join-error', channelId, message: 'This channel is locked.' });
      return;
    }
    if (!verifyPassword(pw, ch.passwordHash)) {
      send(user.ws, { type: 'channel-join-error', channelId, message: 'Wrong password.' });
      return;
    }
  }
  if (user.channelId) leaveChannel(user);
  user.channelId = channelId;
  const peers = channelMembers(channelId)
    .filter((u) => u.id !== user.id)
    .map((u) => ({ id: u.id, name: u.name }));
  send(user.ws, {
    type: 'channel-joined',
    channelId,
    history: ch.messages,
    peers,
  });
  broadcastChannel(channelId, {
    type: 'peer-joined',
    peer: { id: user.id, name: user.name },
  }, user.id);
  broadcastState();
  if (sfu) sfu.syncChannel(user);
}

// ---- Owner admin panel (see admin.js) ----
try {
  require('./admin').attachAdmin({
    app,
    ctx: {
      users,
      channels,
      send,
      broadcastChannel,
      broadcastState,
      channelMembers,
      deleteUploadFile,
      deleteChannelRows,
      saveChannelRow,
      hashPassword,
      dbRun,
      db,
      UPLOAD_DIR,
      MAX_CHAT,
      isBanned,
      banIp,
      unbanIp,
      listBans,
      clientIp,
      kickUser,
      applyForcedAudio,
      setForcedAudio,
      forcedAudio,
      saveMessageRow,
    },
  });
} catch (e) {
  console.warn('admin panel unavailable:', e.message);
}

// ---- Connection handling ----
wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  if (isBanned(ip)) {
    try { ws.close(4003, 'banned'); } catch (_) { /* ignore */ }
    return;
  }
  const user = {
    id: newUserId(),
    ip,
    userAgent: String((req && req.headers && req.headers['user-agent']) || '').slice(0, 220),
    connectedAt: Date.now(),
    name: null,
    nameKey: null,
    clientId: null,
    replaced: false,
    ws,
    channelId: null,
    muted: false,
    deafened: false,
    forcedMute: false,
    forcedDeafen: false,
    sharing: false,
    uploadToken: crypto.randomBytes(18).toString('hex'),
    uploadWindow: null,
  };
  applyForcedAudio(user);
  users.set(user.id, user);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'join': {
        if (user.name) {
          send(ws, { type: 'error', message: 'Already joined.' });
          break;
        }
        const name = normalizeName(msg.name);
        if (!name) {
          send(ws, { type: 'join-error', message: 'Enter a name.' });
          break;
        }
        const nameKey = name.toLowerCase();
        const clientId = String(msg.clientId || '').slice(0, 64);
        const existing = [...users.values()].find((u) => u.id !== user.id && u.nameKey === nameKey);
        if (existing) {
          // Same browser/tab reconnecting before the old socket was cleaned up:
          // let it take over. A different client must pick another name.
          if (clientId && existing.clientId && existing.clientId === clientId) {
            existing.replaced = true;
            if (existing.channelId) {
              broadcastChannel(existing.channelId, { type: 'peer-left', peerId: existing.id }, existing.id);
            }
            send(existing.ws, { type: 'session-replaced', message: 'This session was opened somewhere else.' });
            try { existing.ws.close(4001, 'session replaced'); } catch (_) {}
            users.delete(existing.id);
          } else {
            send(ws, { type: 'join-error', message: 'That name is already in use. Pick another one.' });
            break;
          }
        }
        user.name = name;
        user.nameKey = nameKey;
        user.clientId = clientId;
        send(ws, {
          type: 'welcome',
          id: user.id,
          name: user.name,
          users: publicUsers(),
          channels: publicChannels(),
          uploadToken: user.uploadToken,
          sfu: SFU_ON,
        });
        // Re-assert an admin mute/deafen after a reconnect.
        if (user.forcedMute || user.forcedDeafen) {
          send(ws, { type: 'admin-state', muted: !!user.muted, deafened: !!user.deafened });
        }
        broadcastState();
        break;
      }
      case 'create-channel': {
        const name = String(msg.name || '').trim().slice(0, 32);
        if (!name) break;
        const rawPassword = String(msg.password || '').slice(0, 128);
        const id = newChannelId();
        const ch = {
          id,
          name,
          messages: [],
          passwordHash: rawPassword.trim() ? hashPassword(rawPassword) : null,
          position: channels.size,
          createdAt: Date.now(),
        };
        channels.set(id, ch);
        saveChannelRow(ch);
        broadcastState();
        joinChannel(user, id, rawPassword);
        break;
      }
      case 'set-channel-password': {
        const id = String(msg.channelId || '');
        const ch = channels.get(id);
        if (!ch) { send(ws, { type: 'error', message: 'Channel not found.' }); break; }
        if (user.channelId !== id) {
          send(ws, { type: 'error', message: 'Join the channel first to change its password.' });
          break;
        }
        const rawPassword = String(msg.password || '').slice(0, 128);
        ch.passwordHash = rawPassword.trim() ? hashPassword(rawPassword) : null;
        saveChannelRow(ch);
        broadcastState();
        send(ws, { type: 'channel-password-set', channelId: id, locked: !!ch.passwordHash });
        break;
      }
      case 'rename-channel': {
        const id = String(msg.channelId || '');
        const name = String(msg.name || '').trim().slice(0, 32);
        if (!id || !name) break;
        const ch = channels.get(id);
        if (!ch) { send(ws, { type: 'error', message: 'Channel not found.' }); break; }
        if (user.channelId !== id) {
          send(ws, { type: 'error', message: 'Join the channel first to rename it.' });
          break;
        }
        ch.name = name;
        saveChannelRow(ch);
        broadcastState();
        // also push a system chat so everyone sees the rename
        ch.messages.push({ id: 'm' + Date.now().toString(36), userId: user.id, name: 'System', text: `Channel renamed to "${name}" by ${user.name}`, ts: Date.now() });
        saveMessageRow(id, ch.messages[ch.messages.length - 1]);
        broadcastChannel(id, { type: 'chat', channelId: id, message: ch.messages[ch.messages.length - 1] });
        break;
      }
      case 'delete-channel': {
        const id = String(msg.channelId || '');
        if (!id) break;
        const ch = channels.get(id);
        if (!ch) break;
        if (user.channelId !== id) {
          send(ws, { type: 'error', message: 'Join the channel first to delete it.' });
          break;
        }
        // Prevent deleting the last channel
        if (channels.size <= 1) { send(ws, { type: 'error', message: 'Cannot delete the last channel.' }); break; }
        // Kick everyone out of this channel
        for (const u of channelMembers(id)) {
          u.channelId = null;
          u.sharing = false;
          send(u.ws, { type: 'channel-deleted', channelId: id });
          // also tell peers to close
          broadcastChannel(id, { type: 'peer-left', peerId: u.id }, u.id);
        }
        channels.delete(id);
        deleteChannelRows(id);
        broadcastState();
        break;
      }
      case 'join-channel': {
        if (!user.name) break;
        if (typeof msg.channelId === 'string') {
          joinChannel(user, msg.channelId, typeof msg.password === 'string' ? msg.password : '');
        }
        break;
      }
      case 'leave-channel': {
        leaveChannel(user);
        break;
      }
      case 'signal': {
        // Relay SDP / ICE to the target peer.
        if (typeof msg.to !== 'string' || !msg.data) break;
        const target = users.get(msg.to);
        if (target && target.ws.readyState === 1) {
          send(target.ws, { type: 'signal', from: user.id, data: msg.data });
        }
        break;
      }
      case 'update': {
        // A forced flag wins over whatever the browser claims.
        if (typeof msg.muted === 'boolean' && !user.forcedMute) user.muted = msg.muted;
        if (typeof msg.deafened === 'boolean' && !user.forcedDeafen) user.deafened = msg.deafened;
        if (user.forcedDeafen) user.muted = true;
        if (typeof msg.sharing === 'boolean') user.sharing = msg.sharing;
        if (user.forcedMute || user.forcedDeafen) {
          send(ws, { type: 'admin-state', muted: !!user.muted, deafened: !!user.deafened });
        }
        broadcastState();
        break;
      }
      case 'speaking': {
        if (!user.channelId) break;
        broadcastChannel(user.channelId, {
          type: 'speaking',
          userId: user.id,
          speaking: !!msg.value,
        }, user.id);
        break;
      }
      case 'chat': {
        const text = String(msg.text || '').trim().slice(0, 1000);
        // Images are accepted only as paths we handed out ourselves.
        const image = typeof msg.image === 'string' && UPLOAD_NAME_RE.test(msg.image) ? msg.image : null;
        if ((!text && !image) || !user.channelId) break;
        const ch = channels.get(user.channelId);
        if (!ch) break;
        const message = {
          id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          userId: user.id,
          name: user.name,
          text,
          ts: Date.now(),
        };
        if (image) message.image = image;
        ch.messages.push(message);
        if (ch.messages.length > MAX_CHAT) ch.messages.splice(0, ch.messages.length - MAX_CHAT);
        saveMessageRow(user.channelId, message);
        broadcastChannel(user.channelId, { type: 'chat', channelId: user.channelId, message });
        break;
      }
      case 'edit-message': {
        const id = String(msg.id || '');
        const text = String(msg.text || '').trim().slice(0, 1000);
        if (!id || !text || !user.channelId) break;
        const ch = channels.get(user.channelId);
        if (!ch) break;
        const m = ch.messages.find((x) => x.id === id);
        if (!m) { send(ws, { type: 'chat-action-error', id, message: 'That message no longer exists.' }); break; }
        if (m.userId !== user.id) { send(ws, { type: 'chat-action-error', id, message: 'You can only edit your own messages.' }); break; }
        if (m.image) { send(ws, { type: 'chat-action-error', id, message: 'Images cannot be edited — delete and send a new one.' }); break; }
        if (m.text === text) break;
        m.text = text;
        m.edited = true;
        saveMessageRow(user.channelId, m);
        broadcastChannel(user.channelId, { type: 'chat-edited', channelId: user.channelId, id, text, edited: true });
        break;
      }
      case 'delete-message': {
        const id = String(msg.id || '');
        if (!id || !user.channelId) break;
        const ch = channels.get(user.channelId);
        if (!ch) break;
        const idx = ch.messages.findIndex((x) => x.id === id);
        if (idx === -1) break;
        const m = ch.messages[idx];
        if (m.userId !== user.id) { send(ws, { type: 'chat-action-error', id, message: 'You can only delete your own messages.' }); break; }
        ch.messages.splice(idx, 1);
        dbRun('DELETE FROM messages WHERE id = ?', [id]);
        if (m.image) deleteUploadFile(m.image);
        broadcastChannel(user.channelId, { type: 'chat-deleted', channelId: user.channelId, id });
        break;
      }
      default:
        if (sfu && msg.type.startsWith('sfu-')) sfu.handle(user, msg);
        break;
    }
  });

  ws.on('close', () => {
    if (sfu) sfu.drop(user);
    if (user.replaced) {
      users.delete(user.id);
      return;
    }
    if (user.channelId) {
      const old = user.channelId;
      users.delete(user.id);
      broadcastChannel(old, { type: 'peer-left', peerId: user.id });
    } else {
      users.delete(user.id);
    }
    broadcastState();
  });

  ws.on('error', () => { /* handled by close */ });
});

server.listen(PORT, () => {
  console.log(`AtlasMeat running at http://localhost:${PORT}`);
});

setTimeout(cleanupOrphanUploads, 60 * 1000);
setInterval(cleanupOrphanUploads, 12 * 60 * 60 * 1000).unref();
