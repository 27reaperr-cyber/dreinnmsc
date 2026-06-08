// =============================================================================
//  Reelify — музыкальный Telegram Mini App + бот в одном файле (Node.js)
//  Зависимости: express, better-sqlite3, ytmusic-api
//  Источники данных: YouTube Music (метаданные, обложки, артисты, треки),
//                    воспроизведение — YouTube IFrame Player (полные треки),
//                    синхронизированный текст — LRCLIB + YouTube Music.
//  Запуск:  node server.js
// =============================================================================

'use strict';

const fs       = require('fs');
const path     = require('path');
const crypto   = require('crypto');
const express  = require('express');
const Database = require('better-sqlite3');

// -----------------------------------------------------------------------------
//  .env (минимальный загрузчик, без сторонних зависимостей)
// -----------------------------------------------------------------------------
function loadEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv();

const BOT_TOKEN  = process.env.BOT_TOKEN || '';
const ADMIN_ID   = parseInt(process.env.ADMIN_ID || '0', 10);
const WEBAPP_URL = (process.env.WEBAPP_URL || '').replace(/\/+$/, ''); // публичный https-домен Mini App
const APP_NAME   = process.env.APP_NAME || 'Reelify';
const HOME_QUERY = process.env.HOME_QUERY || 'Top Hits';
const PORT       = parseInt(process.env.PORT || '3000', 10);

if (!BOT_TOKEN)  console.warn('[warn] BOT_TOKEN не задан — бот и валидация initData работать не будут.');
if (!ADMIN_ID)   console.warn('[warn] ADMIN_ID не задан — админ-панель недоступна.');
if (!WEBAPP_URL) console.warn('[warn] WEBAPP_URL не задан — кнопка запуска Mini App не настроится.');

// -----------------------------------------------------------------------------
//  База данных (SQLite, WAL)
// -----------------------------------------------------------------------------
const db = new Database(path.join(__dirname, 'reelify.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER UNIQUE NOT NULL,
  username TEXT, first_name TEXT, last_name TEXT, photo_url TEXT,
  bio TEXT NOT NULL DEFAULT '', accent TEXT NOT NULL DEFAULT '#1db954',
  haptics INTEGER NOT NULL DEFAULT 1,
  banned INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0, is_author INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS likes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL, item_id TEXT NOT NULL,
  title TEXT, artist TEXT, cover TEXT, preview TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, item_type, item_id)
);
CREATE TABLE IF NOT EXISTS playlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL, title TEXT, artist TEXT, cover TEXT, preview TEXT,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(playlist_id, track_id)
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL, track_title TEXT, track_artist TEXT, cover TEXT,
  rarity INTEGER NOT NULL, integrity INTEGER NOT NULL, depth INTEGER NOT NULL,
  realization INTEGER NOT NULL, charisma INTEGER NOT NULL, relevance INTEGER NOT NULL,
  total INTEGER NOT NULL, body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, track_id)
);
CREATE TABLE IF NOT EXISTS editorial (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position INTEGER NOT NULL DEFAULT 0,
  track_id TEXT NOT NULL, title TEXT, artist TEXT, cover TEXT, preview TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS play_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL, track_id TEXT, title TEXT, artist TEXT,
  ts TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS settings ( key TEXT PRIMARY KEY, value TEXT );
CREATE INDEX IF NOT EXISTS idx_likes_user ON likes(user_id);
CREATE INDEX IF NOT EXISTS idx_pl_user ON playlists(user_id);
CREATE INDEX IF NOT EXISTS idx_plt_pl ON playlist_tracks(playlist_id);
CREATE INDEX IF NOT EXISTS idx_rev_track ON reviews(track_id);
CREATE INDEX IF NOT EXISTS idx_rev_user ON reviews(user_id);
CREATE INDEX IF NOT EXISTS idx_ph_ts ON play_history(ts);
`);

if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get('editorial_enabled')) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('editorial_enabled', '1');
}
const getSetting = (k, def = null) => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : def; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

// -----------------------------------------------------------------------------
//  Кэш + fetch (для LRCLIB)
// -----------------------------------------------------------------------------
const cache = new Map();
function cacheGet(key) { const e = cache.get(key); if (!e) return null; if (Date.now() > e.exp) { cache.delete(key); return null; } return e.val; }
function cacheSet(key, val, ttlMs) { cache.set(key, { val, exp: Date.now() + ttlMs }); }
async function fetchJSON(url, opts = {}, ttlMs = 0) {
  if (ttlMs) { const c = cacheGet(url); if (c) return c; }
  const res = await fetch(url, { ...opts, headers: { 'User-Agent': `${APP_NAME}/1.0`, ...(opts.headers || {}) } });
  if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
  const data = await res.json();
  if (ttlMs) cacheSet(url, data, ttlMs);
  return data;
}

// -----------------------------------------------------------------------------
//  YouTube Music (ytmusic-api, ESM — подключаем через динамический import)
// -----------------------------------------------------------------------------
let yt = null;
async function initYt() {
  try {
    const mod = await import('ytmusic-api');
    const YTMusic = mod.default || mod.YTMusic || mod;
    const inst = new YTMusic();
    await inst.initialize();
    yt = inst;
    console.log('[ytmusic] инициализирован');
  } catch (e) {
    console.error('[ytmusic] ошибка инициализации:', e.message, '— повтор через 15с');
    setTimeout(initYt, 15000);
  }
}
async function waitYt(ms) {
  if (yt) return yt;
  const start = Date.now();
  while (!yt && Date.now() - start < ms) await new Promise(r => setTimeout(r, 200));
  return yt;
}

// ── нормализация данных под фронтенд ─────────────────────────────────────────
function pickThumb(thumbs) {
  if (!Array.isArray(thumbs) || !thumbs.length) return '';
  let url = (thumbs[thumbs.length - 1] && thumbs[thumbs.length - 1].url) || (thumbs[0] && thumbs[0].url) || '';
  return url.replace(/=w\d+-h\d+[^&]*/, '=w544-h544').replace(/=s\d+[^&]*/, '=s544');
}
function parseFeatures(title, mainArtist, extraArtists) {
  const feats = [];
  if (Array.isArray(extraArtists)) {
    for (const a of extraArtists) { const n = a && a.name ? a.name : a; if (n && typeof n === 'string' && n !== mainArtist) feats.push(n); }
  }
  const t = String(title || '');
  const m = t.match(/\((?:feat\.?|ft\.?|с участием)\s+([^)]+)\)/i) || t.match(/(?:\bfeat\.?|\bft\.?)\s+(.+)$/i);
  if (m && m[1]) m[1].split(/,|&|;|\sи\s|\sx\s/i).map(s => s.trim()).forEach(n => { if (n && n !== mainArtist && feats.indexOf(n) === -1) feats.push(n); });
  return feats;
}
function normDuration(d) {
  if (d && typeof d === 'object') d = d.totalSeconds || d.seconds || 0;
  if (typeof d === 'string') {
    if (d.indexOf(':') >= 0) { const p = d.split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; }
    d = parseInt(d, 10) || 0;
  }
  d = Number(d) || 0;
  return d > 10000 ? Math.round(d / 1000) : d;
}
function mapSong(s) {
  if (!s || !s.videoId) return null;
  const artistName = s.artist ? (s.artist.name || '') : (Array.isArray(s.artists) && s.artists[0] ? s.artists[0].name : '');
  const artistId   = s.artist ? (s.artist.artistId || null) : (Array.isArray(s.artists) && s.artists[0] ? s.artists[0].artistId : null);
  const title = s.name || s.title || '';
  return {
    id: s.videoId, videoId: s.videoId, title,
    artist: artistName, artistId,
    album: s.album ? (s.album.name || '') : '',
    albumId: s.album ? (s.album.albumId || null) : null,
    cover: pickThumb(s.thumbnails),
    duration: normDuration(s.duration),
    features: parseFeatures(title, artistName, s.artists),
  };
}
function mapAlbum(a) {
  if (!a || !a.albumId) return null;
  return {
    id: a.albumId, albumId: a.albumId, title: a.name || '',
    artist: a.artist ? (a.artist.name || '') : (Array.isArray(a.artists) && a.artists[0] ? a.artists[0].name : ''),
    artistId: a.artist ? (a.artist.artistId || null) : null,
    cover: pickThumb(a.thumbnails), year: a.year || '',
  };
}
function mapArtist(a) {
  if (!a || !a.artistId) return null;
  return { id: a.artistId, artistId: a.artistId, name: a.name || '', picture: pickThumb(a.thumbnails) };
}

// -----------------------------------------------------------------------------
//  Валидация Telegram initData (HMAC-SHA256, по docs core.telegram.org)
// -----------------------------------------------------------------------------
function validateInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  let params;
  try { params = new URLSearchParams(initData); } catch { return null; }
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheckString = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calcHash  = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (calcHash !== hash) return null;
  const authDate = parseInt(params.get('auth_date') || '0', 10);
  if (authDate && Date.now() / 1000 - authDate > 86400) return null;
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { return null; }
  if (!user || !user.id) return null;
  return user;
}
function upsertUser(tgUser) {
  const existing = db.prepare('SELECT * FROM users WHERE tg_id=?').get(tgUser.id);
  if (existing) {
    db.prepare('UPDATE users SET username=?, first_name=?, last_name=?, photo_url=? WHERE tg_id=?')
      .run(tgUser.username || null, tgUser.first_name || null, tgUser.last_name || null, tgUser.photo_url || existing.photo_url || null, tgUser.id);
    return db.prepare('SELECT * FROM users WHERE tg_id=?').get(tgUser.id);
  }
  db.prepare('INSERT INTO users(tg_id, username, first_name, last_name, photo_url) VALUES(?,?,?,?,?)')
    .run(tgUser.id, tgUser.username || null, tgUser.first_name || null, tgUser.last_name || null, tgUser.photo_url || null);
  return db.prepare('SELECT * FROM users WHERE tg_id=?').get(tgUser.id);
}
function publicUser(u) {
  if (!u) return null;
  return {
    tg_id: u.tg_id, username: u.username, first_name: u.first_name, last_name: u.last_name, photo_url: u.photo_url,
    bio: u.bio, accent: u.accent, haptics: !!u.haptics, verified: !!u.verified, is_author: !!u.is_author,
    banned: !!u.banned, is_admin: u.tg_id === ADMIN_ID, created_at: u.created_at,
  };
}

// -----------------------------------------------------------------------------
//  Express
// -----------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '256kb' }));

function auth(req, res, next) {
  const tgUser = validateInitData(req.get('X-Init-Data') || '');
  if (!tgUser) return res.status(401).json({ error: 'unauthorized' });
  const u = upsertUser(tgUser);
  if (u.banned) return res.status(403).json({ error: 'banned' });
  req.user = u;
  next();
}
function adminOnly(req, res, next) {
  if (!req.user || req.user.tg_id !== ADMIN_ID) return res.status(403).json({ error: 'forbidden' });
  next();
}
async function ytGuard(req, res) {
  const m = await waitYt(8000);
  if (!m) { res.status(503).json({ error: 'music_initializing' }); return null; }
  return m;
}

const RAW_SELF = fs.readFileSync(__filename, 'utf8');
const _S = '/*' + '__HTML__';
const _E = '__HTML__' + '*/';
const INDEX_HTML = RAW_SELF.slice(RAW_SELF.indexOf(_S) + _S.length, RAW_SELF.indexOf(_E)).trim();

app.get('/', (req, res) => res.type('html').send(INDEX_HTML));
app.get('/health', (req, res) => res.json({ ok: true, music: !!yt }));

// ── профиль / настройки ──────────────────────────────────────────────────────
app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

app.post('/api/profile', auth, (req, res) => {
  const bio = String(req.body.bio ?? req.user.bio).slice(0, 300);
  const accent = /^#[0-9a-fA-F]{6}$/.test(req.body.accent || '') ? req.body.accent : req.user.accent;
  db.prepare('UPDATE users SET bio=?, accent=? WHERE id=?').run(bio, accent, req.user.id);
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id)) });
});
app.post('/api/settings/haptics', auth, (req, res) => {
  const v = req.body.enabled ? 1 : 0;
  db.prepare('UPDATE users SET haptics=? WHERE id=?').run(v, req.user.id);
  res.json({ haptics: !!v });
});

// ── главная: «Выбрано редакцией» + популярное ────────────────────────────────
app.get('/api/home', auth, async (req, res) => {
  const m = await ytGuard(req, res); if (!m) return;
  try {
    const editorialEnabled = getSetting('editorial_enabled', '1') === '1';
    const editorial = editorialEnabled
      ? db.prepare('SELECT track_id AS id, track_id AS videoId, title, artist, cover FROM editorial ORDER BY position, id').all()
      : [];
    const [songs, albums] = await Promise.all([ m.searchSongs(HOME_QUERY), m.searchAlbums(HOME_QUERY) ]);
    res.json({
      editorialEnabled, editorial,
      tracks: (songs || []).slice(0, 12).map(mapSong).filter(Boolean),
      albums: (albums || []).slice(0, 10).map(mapAlbum).filter(Boolean),
    });
  } catch (e) { res.status(502).json({ error: 'ytmusic_error', detail: String(e.message || e) }); }
});

// ── поиск ─────────────────────────────────────────────────────────────────────
app.get('/api/search', auth, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ tracks: [], albums: [], artists: [] });
  const m = await ytGuard(req, res); if (!m) return;
  try {
    const [songs, albums, artists] = await Promise.all([
      m.searchSongs(q).catch(() => []),
      m.searchAlbums(q).catch(() => []),
      m.searchArtists(q).catch(() => []),
    ]);
    res.json({
      tracks:  (songs   || []).slice(0, 25).map(mapSong).filter(Boolean),
      albums:  (albums  || []).slice(0, 12).map(mapAlbum).filter(Boolean),
      artists: (artists || []).slice(0, 8).map(mapArtist).filter(Boolean),
    });
  } catch (e) { res.status(502).json({ error: 'ytmusic_error', detail: String(e.message || e) }); }
});

// ── альбом ────────────────────────────────────────────────────────────────────
app.get('/api/album/:id', auth, async (req, res) => {
  const m = await ytGuard(req, res); if (!m) return;
  try {
    const a = await m.getAlbum(req.params.id);
    if (!a) return res.status(404).json({ error: 'not_found' });
    const cover = pickThumb(a.thumbnails);
    const mainArtist = a.artist ? (a.artist.name || '') : '';
    const songs = (a.songs || []).map(s => {
      const tr = mapSong(s);
      if (tr && !tr.cover) tr.cover = cover;
      if (tr) { tr.album = a.name || tr.album; tr.albumId = a.albumId; }
      return tr;
    }).filter(Boolean);
    res.json({
      id: a.albumId, title: a.name || '', artist: mainArtist,
      artistId: a.artist ? (a.artist.artistId || null) : null,
      cover, year: a.year || '', features: [], tracks: songs,
    });
  } catch (e) { res.status(502).json({ error: 'ytmusic_error', detail: String(e.message || e) }); }
});

// ── артист ──────────────────────────────────────────────────────────────────
app.get('/api/artist/:id', auth, async (req, res) => {
  const m = await ytGuard(req, res); if (!m) return;
  try {
    const a = await m.getArtist(req.params.id);
    if (!a) return res.status(404).json({ error: 'not_found' });
    const top = (a.topSongs || a.songs || []).map(mapSong).filter(Boolean);
    const albums = (a.topAlbums || a.albums || []).map(mapAlbum).filter(Boolean);
    res.json({ id: a.artistId, name: a.name || '', picture: pickThumb(a.thumbnails), subscribers: a.subscribers || '', top, albums });
  } catch (e) { res.status(502).json({ error: 'ytmusic_error', detail: String(e.message || e) }); }
});

// ── один трек ─────────────────────────────────────────────────────────────────
app.get('/api/song/:id', auth, async (req, res) => {
  const m = await ytGuard(req, res); if (!m) return;
  try {
    const s = await m.getSong(req.params.id);
    const tr = mapSong(s);
    if (!tr) return res.status(404).json({ error: 'not_found' });
    res.json(tr);
  } catch (e) { res.status(502).json({ error: 'ytmusic_error', detail: String(e.message || e) }); }
});

// ── синхронизированный текст (LRCLIB → YouTube Music fallback) ────────────────
function normalizeTimed(raw) {
  // приводим разные форматы timed-lyrics к LRC-строке
  const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.lyrics) ? raw.lyrics : null);
  if (!arr) return null;
  const lines = [];
  for (const it of arr) {
    const text = it.text || it.line || it.lyric || '';
    let ms = it.start ?? it.startTimeMs ?? it.startMs ?? it.time ?? null;
    if (ms == null) continue;
    ms = Number(ms);
    if (ms < 1000 && it.start != null) ms = ms * 1000; // секунды → мс
    const total = Math.floor(ms / 1000), mm = Math.floor(total / 60), ss = total % 60, cs = Math.floor((ms % 1000) / 10);
    lines.push(`[${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}] ${text}`);
  }
  return lines.length ? lines.join('\n') : null;
}
app.get('/api/lyrics', auth, async (req, res) => {
  const artist = String(req.query.artist || '').trim();
  const title  = String(req.query.title  || '').trim();
  const videoId = String(req.query.videoId || '').trim();
  const dur    = parseInt(req.query.duration || '0', 10);
  let synced = null, plain = null;
  // 1) LRCLIB по артисту+названию
  if (artist && title) {
    try {
      let url = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(artist)}&track_name=${encodeURIComponent(title)}`;
      if (dur) url += `&duration=${dur}`;
      let data;
      try { data = await fetchJSON(url, {}, 60 * 60 * 1000); }
      catch { const s = await fetchJSON(`https://lrclib.net/api/search?artist_name=${encodeURIComponent(artist)}&track_name=${encodeURIComponent(title)}`, {}, 60 * 60 * 1000); data = Array.isArray(s) && s.length ? s[0] : null; }
      if (data) { synced = data.syncedLyrics || null; plain = data.plainLyrics || null; }
    } catch {}
  }
  // 2) YouTube Music timed/plain как запасной вариант
  if (!synced && videoId && yt) {
    try { if (yt.getTimedLyrics) { const t = await yt.getTimedLyrics(videoId); synced = normalizeTimed(t); } } catch {}
    if (!synced && !plain) { try { if (yt.getLyrics) { const l = await yt.getLyrics(videoId); plain = typeof l === 'string' ? l : (l && l.lyrics ? l.lyrics : null); } } catch {} }
  }
  res.json({ synced, plain });
});

// ── лайки ─────────────────────────────────────────────────────────────────────
app.get('/api/likes', auth, (req, res) => {
  const rows = db.prepare('SELECT item_type, item_id, title, artist, cover FROM likes WHERE user_id=? ORDER BY created_at DESC').all(req.user.id);
  res.json({
    tracks: rows.filter(r => r.item_type === 'track').map(r => ({ id: r.item_id, videoId: r.item_id, title: r.title, artist: r.artist, cover: r.cover })),
    albums: rows.filter(r => r.item_type === 'album').map(r => ({ id: r.item_id, title: r.title, artist: r.artist, cover: r.cover })),
  });
});
app.post('/api/like', auth, (req, res) => {
  const { item_type, item_id, title, artist, cover } = req.body || {};
  if (!['track', 'album'].includes(item_type) || !item_id) return res.status(400).json({ error: 'bad_request' });
  const existing = db.prepare('SELECT id FROM likes WHERE user_id=? AND item_type=? AND item_id=?').get(req.user.id, item_type, String(item_id));
  if (existing) { db.prepare('DELETE FROM likes WHERE id=?').run(existing.id); return res.json({ liked: false }); }
  db.prepare('INSERT INTO likes(user_id,item_type,item_id,title,artist,cover) VALUES(?,?,?,?,?,?)')
    .run(req.user.id, item_type, String(item_id), title || '', artist || '', cover || '');
  res.json({ liked: true });
});
app.get('/api/like/status', auth, (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean);
  const type = req.query.type === 'album' ? 'album' : 'track';
  const liked = {};
  const stmt = db.prepare('SELECT 1 FROM likes WHERE user_id=? AND item_type=? AND item_id=?');
  for (const id of ids) liked[id] = !!stmt.get(req.user.id, type, id);
  res.json({ liked });
});

// ── плейлисты ─────────────────────────────────────────────────────────────────
app.get('/api/playlists', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT p.id, p.name,
      (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id=p.id) AS count,
      (SELECT cover FROM playlist_tracks pt WHERE pt.playlist_id=p.id ORDER BY added_at LIMIT 1) AS cover
    FROM playlists p WHERE p.user_id=? ORDER BY p.created_at DESC`).all(req.user.id);
  res.json({ playlists: rows });
});
app.post('/api/playlists', auth, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'name_required' });
  if (db.prepare('SELECT COUNT(*) c FROM playlists WHERE user_id=?').get(req.user.id).c >= 50) return res.status(400).json({ error: 'limit' });
  const info = db.prepare('INSERT INTO playlists(user_id,name) VALUES(?,?)').run(req.user.id, name);
  res.json({ id: info.lastInsertRowid, name });
});
app.delete('/api/playlists/:id', auth, (req, res) => { db.prepare('DELETE FROM playlists WHERE id=? AND user_id=?').run(req.params.id, req.user.id); res.json({ ok: true }); });
app.get('/api/playlists/:id', auth, (req, res) => {
  const p = db.prepare('SELECT * FROM playlists WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!p) return res.status(404).json({ error: 'not_found' });
  const tracks = db.prepare('SELECT track_id AS id, track_id AS videoId, title, artist, cover FROM playlist_tracks WHERE playlist_id=? ORDER BY added_at').all(p.id);
  res.json({ id: p.id, name: p.name, tracks });
});
app.post('/api/playlists/:id/tracks', auth, (req, res) => {
  const p = db.prepare('SELECT id FROM playlists WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!p) return res.status(404).json({ error: 'not_found' });
  const { track_id, title, artist, cover } = req.body || {};
  if (!track_id) return res.status(400).json({ error: 'bad_request' });
  try { db.prepare('INSERT INTO playlist_tracks(playlist_id,track_id,title,artist,cover) VALUES(?,?,?,?,?)').run(p.id, String(track_id), title || '', artist || '', cover || ''); res.json({ ok: true }); }
  catch { res.json({ ok: true, duplicate: true }); }
});
app.delete('/api/playlists/:id/tracks/:trackId', auth, (req, res) => {
  const p = db.prepare('SELECT id FROM playlists WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!p) return res.status(404).json({ error: 'not_found' });
  db.prepare('DELETE FROM playlist_tracks WHERE playlist_id=? AND track_id=?').run(p.id, req.params.trackId);
  res.json({ ok: true });
});

// ── рецензии (6 критериев × 5, итог × 3 = до 90) ─────────────────────────────
const CRITERIA = ['rarity', 'integrity', 'depth', 'realization', 'charisma', 'relevance'];
app.get('/api/track/:id/reviews', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT r.*, u.first_name, u.username, u.verified, u.is_author
    FROM reviews r JOIN users u ON u.id=r.user_id
    WHERE r.track_id=? ORDER BY r.created_at DESC LIMIT 50`).all(req.params.id);
  const agg = db.prepare('SELECT AVG(total) avg, COUNT(*) c FROM reviews WHERE track_id=?').get(req.params.id);
  const mine = db.prepare('SELECT * FROM reviews WHERE track_id=? AND user_id=?').get(req.params.id, req.user.id);
  res.json({
    average: agg.c ? Math.round(agg.avg) : null, count: agg.c, mine: mine || null,
    reviews: rows.map(r => ({
      id: r.id, total: r.total, body: r.body, created_at: r.created_at,
      rarity: r.rarity, integrity: r.integrity, depth: r.depth, realization: r.realization, charisma: r.charisma, relevance: r.relevance,
      author: { name: r.first_name || r.username || 'User', username: r.username, verified: !!r.verified, is_author: !!r.is_author },
    })),
  });
});
app.post('/api/reviews', auth, (req, res) => {
  const b = req.body || {};
  if (!b.track_id) return res.status(400).json({ error: 'bad_request' });
  const vals = {};
  for (const c of CRITERIA) { const n = parseInt(b[c], 10); if (!(n >= 1 && n <= 5)) return res.status(400).json({ error: `bad_${c}` }); vals[c] = n; }
  const total = CRITERIA.reduce((s, c) => s + vals[c], 0) * 3; // максимум (6×5)×3 = 90
  const body = String(b.body || '').slice(0, 1500);
  db.prepare(`
    INSERT INTO reviews(user_id,track_id,track_title,track_artist,cover,rarity,integrity,depth,realization,charisma,relevance,total,body)
    VALUES(@user_id,@track_id,@track_title,@track_artist,@cover,@rarity,@integrity,@depth,@realization,@charisma,@relevance,@total,@body)
    ON CONFLICT(user_id,track_id) DO UPDATE SET
      rarity=@rarity, integrity=@integrity, depth=@depth, realization=@realization,
      charisma=@charisma, relevance=@relevance, total=@total, body=@body, created_at=datetime('now')`)
    .run({ user_id: req.user.id, track_id: String(b.track_id), track_title: b.title || '', track_artist: b.artist || '', cover: b.cover || '', ...vals, total, body });
  res.json({ ok: true, total });
});
app.delete('/api/reviews/:trackId', auth, (req, res) => { db.prepare('DELETE FROM reviews WHERE track_id=? AND user_id=?').run(req.params.trackId, req.user.id); res.json({ ok: true }); });

// ── профиль с агрегатами ─────────────────────────────────────────────────────
app.get('/api/profile', auth, (req, res) => {
  const u = req.user;
  const likes = db.prepare('SELECT COUNT(*) c FROM likes WHERE user_id=?').get(u.id).c;
  const pls   = db.prepare('SELECT COUNT(*) c FROM playlists WHERE user_id=?').get(u.id).c;
  const revs  = db.prepare('SELECT * FROM reviews WHERE user_id=? ORDER BY created_at DESC LIMIT 50').all(u.id);
  res.json({
    user: publicUser(u), stats: { likes, playlists: pls, reviews: revs.length },
    reviews: revs.map(r => ({ track_id: r.track_id, title: r.track_title, artist: r.track_artist, cover: r.cover, total: r.total, body: r.body, created_at: r.created_at })),
  });
});
app.post('/api/play', auth, (req, res) => {
  const b = req.body || {};
  if (b.track_id) db.prepare('INSERT INTO play_history(user_id,track_id,title,artist) VALUES(?,?,?,?)').run(req.user.id, String(b.track_id), b.title || '', b.artist || '');
  res.json({ ok: true });
});

// =============================================================================
//  АДМИН-ПАНЕЛЬ
// =============================================================================
app.get('/api/admin/stats', auth, adminOnly, (req, res) => {
  const one = (sql) => db.prepare(sql).get();
  res.json({
    users: one('SELECT COUNT(*) c FROM users').c,
    banned: one('SELECT COUNT(*) c FROM users WHERE banned=1').c,
    verified: one('SELECT COUNT(*) c FROM users WHERE verified=1').c,
    authors: one('SELECT COUNT(*) c FROM users WHERE is_author=1').c,
    newUsers7d: one(`SELECT COUNT(*) c FROM users WHERE created_at >= datetime('now','-7 days')`).c,
    reviews: one('SELECT COUNT(*) c FROM reviews').c,
    playlists: one('SELECT COUNT(*) c FROM playlists').c,
    likes: one('SELECT COUNT(*) c FROM likes').c,
    plays24h: one(`SELECT COUNT(*) c FROM play_history WHERE ts >= datetime('now','-1 day')`).c,
    editorialEnabled: getSetting('editorial_enabled', '1') === '1',
    editorialCount: one('SELECT COUNT(*) c FROM editorial').c,
  });
});
app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  const q = String(req.query.q || '').trim();
  const rows = q
    ? db.prepare('SELECT * FROM users WHERE username LIKE ? OR first_name LIKE ? OR CAST(tg_id AS TEXT) LIKE ? ORDER BY created_at DESC LIMIT 40').all(`%${q}%`, `%${q}%`, `%${q}%`)
    : db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 40').all();
  res.json({ users: rows.map(publicUser) });
});
function adminFlag(field) {
  return (req, res) => {
    const tgId = parseInt(req.body.tg_id, 10);
    const value = req.body.value ? 1 : 0;
    if (!tgId) return res.status(400).json({ error: 'bad_request' });
    db.prepare(`UPDATE users SET ${field}=? WHERE tg_id=?`).run(value, tgId);
    res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE tg_id=?').get(tgId)) });
  };
}
app.post('/api/admin/ban',    auth, adminOnly, adminFlag('banned'));
app.post('/api/admin/verify', auth, adminOnly, adminFlag('verified'));
app.post('/api/admin/author', auth, adminOnly, adminFlag('is_author'));

app.get('/api/admin/editorial', auth, adminOnly, (req, res) => {
  res.json({
    enabled: getSetting('editorial_enabled', '1') === '1',
    items: db.prepare('SELECT track_id AS id, title, artist, cover, position FROM editorial ORDER BY position, id').all(),
  });
});
app.post('/api/admin/editorial/toggle', auth, adminOnly, (req, res) => {
  setSetting('editorial_enabled', req.body.enabled ? '1' : '0');
  res.json({ enabled: !!req.body.enabled });
});
app.post('/api/admin/editorial/add', auth, adminOnly, async (req, res) => {
  const q = String(req.body.query || '').trim();
  if (!q) return res.status(400).json({ error: 'bad_request' });
  const m = await ytGuard(req, res); if (!m) return;
  try {
    const songs = await m.searchSongs(q);
    const tr = (songs || []).map(mapSong).filter(Boolean)[0];
    if (!tr) return res.status(404).json({ error: 'track_not_found' });
    const pos = (db.prepare('SELECT MAX(position) m FROM editorial').get().m || 0) + 1;
    db.prepare('INSERT INTO editorial(position,track_id,title,artist,cover) VALUES(?,?,?,?,?)').run(pos, tr.id, tr.title, tr.artist, tr.cover);
    res.json({ ok: true, track: tr });
  } catch (e) { res.status(502).json({ error: 'ytmusic_error' }); }
});
app.delete('/api/admin/editorial/:trackId', auth, adminOnly, (req, res) => { db.prepare('DELETE FROM editorial WHERE track_id=?').run(req.params.trackId); res.json({ ok: true }); });

// =============================================================================
//  TELEGRAM-БОТ (raw fetch long-polling, без сторонних библиотек)
// =============================================================================
const TG = `https://api.telegram.org/bot${BOT_TOKEN}`;
async function tg(method, params = {}) {
  const res = await fetch(`${TG}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
  return res.json();
}
const E = {
  app: '5778672437122045013', info: '6028435952299413210', bot: '6030400221232501136',
  party: '6041731551845159060', link: '5769289093221454192', settings: '5870982283724328568',
};
const pe = (id, fb) => `<tg-emoji emoji-id="${id}">${fb}</tg-emoji>`;
function escapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function startKeyboard() {
  if (!WEBAPP_URL) return undefined;
  return { inline_keyboard: [[{ text: 'Открыть приложение', web_app: { url: WEBAPP_URL }, icon_custom_emoji_id: E.app }]] };
}
async function handleUpdate(u) {
  try {
    const msg = u.message;
    if (!msg || !msg.text) return;
    const chatId = msg.chat.id, text = msg.text.trim(), from = msg.from;
    upsertUser({ id: from.id, username: from.username, first_name: from.first_name, last_name: from.last_name });
    const dbUser = db.prepare('SELECT banned FROM users WHERE tg_id=?').get(from.id);
    if (dbUser && dbUser.banned) { await tg('sendMessage', { chat_id: chatId, text: `${pe('5870657884844462243', '❌')} <b>Доступ ограничен.</b>`, parse_mode: 'HTML' }); return; }

    if (text.startsWith('/start')) {
      const name = from.first_name ? `, ${escapeHtml(from.first_name)}` : '';
      const body = `${pe(E.party, '🎉')} <b>Привет${name}!</b>\n\n` +
        `${pe(E.bot, '🤖')} Это <b>${escapeHtml(APP_NAME)}</b> — музыка, плейлисты, рецензии и синхронизированный текст прямо в Telegram.\n\n` +
        (WEBAPP_URL ? `${pe(E.app, '📦')} Нажми кнопку ниже, чтобы открыть приложение.` : `${pe(E.info, 'ℹ️')} Приложение пока настраивается администратором.`);
      await tg('sendMessage', { chat_id: chatId, text: body, parse_mode: 'HTML', reply_markup: startKeyboard() });
      return;
    }
    if (text.startsWith('/app')) {
      await tg('sendMessage', { chat_id: chatId, text: WEBAPP_URL ? `${pe(E.link, '🔗')} <b>Запуск приложения:</b>` : `${pe(E.info, 'ℹ️')} URL приложения не настроен.`, parse_mode: 'HTML', reply_markup: startKeyboard() });
      return;
    }
    if (text.startsWith('/help')) {
      await tg('sendMessage', { chat_id: chatId, text: `${pe(E.info, 'ℹ️')} <b>Команды</b>\n\n/start — главное меню\n/app — открыть приложение\n/help — справка\n\nВесь функционал теперь внутри Mini App ${pe(E.app, '📦')}`, parse_mode: 'HTML', reply_markup: startKeyboard() });
      return;
    }
    await tg('sendMessage', { chat_id: chatId, text: `${pe(E.app, '📦')} Открой приложение, чтобы слушать музыку и оставлять рецензии.`, parse_mode: 'HTML', reply_markup: startKeyboard() });
  } catch (e) { console.error('[bot] update error:', e.message); }
}
async function setupBot() {
  if (!BOT_TOKEN) return;
  try {
    const me = await tg('getMe');
    if (me.ok) console.log(`[bot] @${me.result.username} запущен.`);
    await tg('setMyCommands', { commands: [
      { command: 'start', description: 'Главное меню' },
      { command: 'app', description: 'Открыть приложение' },
      { command: 'help', description: 'Справка' },
    ]});
    if (WEBAPP_URL) await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Открыть', web_app: { url: WEBAPP_URL } } });
  } catch (e) { console.error('[bot] setup error:', e.message); }
}
async function pollLoop() {
  if (!BOT_TOKEN) { console.warn('[bot] polling выключен (нет BOT_TOKEN).'); return; }
  let offset = 0;
  try { const init = await tg('getUpdates', { offset: -1, timeout: 0 }); if (init.ok && init.result.length) offset = init.result[init.result.length - 1].update_id + 1; } catch {}
  while (true) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      if (r.ok && r.result.length) for (const u of r.result) { offset = u.update_id + 1; handleUpdate(u); }
    } catch (e) { await new Promise(res => setTimeout(res, 3000)); }
  }
}

// =============================================================================
//  СТАРТ
// =============================================================================
app.listen(PORT, () => {
  console.log(`[http] ${APP_NAME} на :${PORT}  (Mini App: ${WEBAPP_URL || 'не задан'})`);
  initYt();
  setupBot();
  pollLoop();
});

/*__HTML__
<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover, user-scalable=no">
<title>Reelify</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<script src="https://www.youtube.com/iframe_api"></script>
<style>
:root{
  --bg:#0b0b0d; --bg1:#141416; --bg2:#1c1c20; --bg3:#27272c;
  --text:#ffffff; --muted:#9b9ba3; --muted2:#6c6c75;
  --accent:#1db954; --accent-soft:rgba(29,185,84,.14);
  --line:rgba(255,255,255,.06);
  --radius:16px; --nav-h:64px; --player-h:64px;
  --safe-b:env(safe-area-inset-bottom,0px);
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
html,body{margin:0;padding:0;height:100%;background:var(--bg);color:var(--text);
  font-family:'Manrope',system-ui,-apple-system,sans-serif;overscroll-behavior:none;}
body{overflow:hidden;}
button{font-family:inherit;color:inherit;border:none;background:none;cursor:pointer;}
input,textarea{font-family:inherit;}
img{display:block;}
::-webkit-scrollbar{width:8px;height:8px;}
::-webkit-scrollbar-thumb{background:var(--bg3);border-radius:8px;}

.app{display:flex;height:100%;}
.sidebar{width:236px;flex-shrink:0;background:var(--bg);border-right:1px solid var(--line);
  padding:22px 12px;display:flex;flex-direction:column;gap:4px;}
.logo{font-weight:800;font-size:22px;letter-spacing:-.5px;padding:6px 12px 18px;display:flex;align-items:center;gap:9px;}
.logo .dot{width:13px;height:13px;border-radius:50%;background:var(--accent);box-shadow:0 0 14px var(--accent);}
.nav-item{display:flex;align-items:center;gap:14px;padding:11px 14px;border-radius:12px;color:var(--muted);
  font-weight:600;font-size:15px;width:100%;text-align:left;transition:.15s;}
.nav-item:hover{color:var(--text);background:var(--bg1);}
.nav-item.active{color:var(--text);background:var(--bg2);}
.nav-item svg{width:22px;height:22px;flex-shrink:0;}

.main-wrap{flex:1;display:flex;flex-direction:column;min-width:0;position:relative;}
.content{flex:1;overflow-y:auto;overflow-x:hidden;padding:0 0 calc(var(--player-h) + 40px);scroll-behavior:smooth;}
.scrollpad{padding:18px 26px 20px;}

.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:12px;
  padding:14px 26px;background:linear-gradient(180deg,var(--bg) 60%,transparent);
  backdrop-filter:blur(6px);}
.back-btn{width:36px;height:36px;border-radius:50%;background:rgba(0,0,0,.5);display:none;align-items:center;justify-content:center;}
.back-btn svg{width:20px;height:20px;}
.back-btn.show{display:flex;}
.topbar h1{font-size:24px;font-weight:800;margin:0;letter-spacing:-.5px;}

.search-box{display:flex;align-items:center;gap:10px;background:var(--bg2);border-radius:30px;
  padding:11px 18px;margin:4px 0 18px;}
.search-box svg{width:20px;height:20px;color:var(--muted);flex-shrink:0;}
.search-box input{flex:1;background:none;border:none;outline:none;color:var(--text);font-size:15px;font-weight:500;}

.section-title{font-size:19px;font-weight:800;margin:22px 0 12px;letter-spacing:-.3px;}

.hero{position:relative;border-radius:20px;overflow:hidden;margin-bottom:8px;min-height:188px;
  display:flex;align-items:flex-end;cursor:pointer;}
.hero .bg{position:absolute;inset:0;background-size:cover;background-position:center;transform:scale(1.05);filter:saturate(1.1);}
.hero .shade{position:absolute;inset:0;background:linear-gradient(90deg,rgba(0,0,0,.85) 10%,rgba(0,0,0,.25) 70%);}
.hero .inner{position:relative;padding:22px;z-index:1;max-width:78%;}
.hero .tag{font-size:12px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:var(--accent);}
.hero .ttl{font-size:26px;font-weight:800;line-height:1.1;margin:8px 0 4px;letter-spacing:-.5px;}
.hero .art{font-size:14px;color:var(--muted);font-weight:600;}
.hero .play-fab{position:absolute;right:20px;bottom:20px;width:52px;height:52px;border-radius:50%;
  background:var(--accent);display:flex;align-items:center;justify-content:center;box-shadow:0 8px 24px rgba(0,0,0,.4);z-index:2;}
.hero .play-fab svg{width:24px;height:24px;color:#000;}

.row-scroll{display:flex;gap:14px;overflow-x:auto;padding:2px 0 8px;scroll-snap-type:x mandatory;}
.row-scroll::-webkit-scrollbar{display:none;}
.card{flex-shrink:0;width:148px;scroll-snap-align:start;}
.card .cov{width:148px;height:148px;border-radius:12px;object-fit:cover;background:var(--bg2);box-shadow:0 6px 18px rgba(0,0,0,.3);}
.card .ttl{font-size:14px;font-weight:700;margin-top:9px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.card .sub{font-size:12.5px;color:var(--muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.card.artist .cov{border-radius:50%;}

.tracklist{display:flex;flex-direction:column;}
.track{display:flex;align-items:center;gap:13px;padding:9px 8px;border-radius:10px;transition:.12s;cursor:pointer;}
.track:hover{background:var(--bg1);}
.track .idx{width:22px;text-align:center;color:var(--muted2);font-size:14px;font-weight:700;flex-shrink:0;}
.track .cov{width:46px;height:46px;border-radius:8px;object-fit:cover;background:var(--bg2);flex-shrink:0;}
.track .meta{flex:1;min-width:0;}
.track .meta .t{font-size:14.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.track .meta .a{font-size:12.5px;color:var(--muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.track.playing .t{color:var(--accent);}
.track .dur{font-size:12.5px;color:var(--muted2);font-weight:600;flex-shrink:0;}
.track .heart{flex-shrink:0;padding:6px;}
.track .heart svg{width:18px;height:18px;color:var(--muted2);}
.track .heart.on svg{color:var(--accent);fill:var(--accent);}

.feat{font-size:12.5px;color:var(--muted);font-weight:600;}

.grid2{display:grid;grid-template-columns:repeat(2,1fr);gap:14px;}
.tab-row{display:flex;gap:8px;margin:6px 0 16px;}
.tab{padding:8px 16px;border-radius:30px;background:var(--bg2);font-size:13.5px;font-weight:700;color:var(--muted);}
.tab.active{background:var(--text);color:#000;}

.empty{text-align:center;color:var(--muted2);padding:50px 20px;font-size:14px;font-weight:600;}
.empty svg{width:46px;height:46px;margin-bottom:12px;opacity:.5;}

.pill-btn{display:inline-flex;align-items:center;gap:8px;background:var(--accent);color:#000;
  font-weight:800;font-size:14px;padding:11px 20px;border-radius:30px;}
.pill-btn.ghost{background:var(--bg2);color:var(--text);}
.pill-btn.danger{color:#ff6b6b;}
.pill-btn svg{width:18px;height:18px;}

.albumhead{display:flex;gap:18px;align-items:flex-end;margin-bottom:18px;}
.albumhead .cov{width:160px;height:160px;border-radius:14px;object-fit:cover;box-shadow:0 12px 36px rgba(0,0,0,.5);flex-shrink:0;}
.albumhead .info .k{font-size:11px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted);}
.albumhead .info .ttl{font-size:30px;font-weight:800;line-height:1.05;margin:6px 0;letter-spacing:-.6px;}
.albumhead .info .sub{font-size:14px;color:var(--muted);font-weight:600;}

.badge{display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;margin-left:5px;}
.badge.verify{width:18px;height:18px;}
.badge.verify svg{width:18px;height:18px;}
.badge.author{width:19px;height:19px;border-radius:50%;background:linear-gradient(135deg,#8b46ff,#5e2bd6);
  display:inline-flex;align-items:center;justify-content:center;}
.badge.author svg{width:11px;height:11px;color:#fff;}

.profhead{display:flex;flex-direction:column;align-items:center;text-align:center;padding:26px 0 14px;}
.profhead .ava{width:96px;height:96px;border-radius:50%;object-fit:cover;background:var(--bg3);
  border:3px solid var(--accent);box-shadow:0 0 0 6px var(--accent-soft);}
.profhead .nm{font-size:23px;font-weight:800;margin-top:14px;display:flex;align-items:center;gap:2px;}
.profhead .un{font-size:13.5px;color:var(--muted);font-weight:600;margin-top:2px;}
.profhead .bio{font-size:14px;color:var(--muted);margin-top:10px;max-width:340px;line-height:1.5;}
.stats{display:flex;justify-content:center;gap:30px;margin:18px 0 6px;}
.stat{text-align:center;}
.stat .n{font-size:21px;font-weight:800;}
.stat .l{font-size:11.5px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:.6px;margin-top:2px;}

.rev{background:var(--bg1);border-radius:14px;padding:14px;margin-bottom:12px;}
.rev .top{display:flex;align-items:center;gap:11px;}
.rev .top .cov{width:46px;height:46px;border-radius:8px;object-fit:cover;flex-shrink:0;}
.rev .top .meta{flex:1;min-width:0;}
.rev .top .meta .t{font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.rev .top .meta .a{font-size:12.5px;color:var(--muted);}
.rev .score{font-size:18px;font-weight:800;color:var(--accent);flex-shrink:0;}
.rev .body{font-size:13.5px;color:var(--muted);margin-top:10px;line-height:1.5;white-space:pre-wrap;}
.rev .author{font-size:12.5px;color:var(--muted);font-weight:700;display:flex;align-items:center;}

.field{margin:14px 0;}
.field label{display:block;font-size:12.5px;font-weight:700;color:var(--muted);margin-bottom:7px;text-transform:uppercase;letter-spacing:.5px;}
.field input,.field textarea{width:100%;background:var(--bg2);border:1px solid var(--line);border-radius:12px;
  padding:13px 15px;color:var(--text);font-size:15px;outline:none;font-weight:500;}
.field textarea{resize:vertical;min-height:90px;line-height:1.5;}
.color-row{display:flex;gap:10px;flex-wrap:wrap;}
.color-dot{width:34px;height:34px;border-radius:50%;border:2px solid transparent;}
.color-dot.sel{border-color:#fff;transform:scale(1.08);}
.toggle{display:flex;align-items:center;justify-content:space-between;padding:14px 0;border-bottom:1px solid var(--line);}
.toggle .lbl{font-size:15px;font-weight:600;}
.toggle .lbl small{display:block;font-size:12.5px;color:var(--muted);font-weight:500;margin-top:3px;}
.sw{width:48px;height:28px;border-radius:30px;background:var(--bg3);position:relative;transition:.2s;flex-shrink:0;}
.sw.on{background:var(--accent);}
.sw::after{content:'';position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff;transition:.2s;}
.sw.on::after{left:23px;}

.mini{position:absolute;left:0;right:0;bottom:0;height:var(--player-h);background:var(--bg2);
  border-top:1px solid var(--line);display:none;align-items:center;gap:12px;padding:0 14px;z-index:40;cursor:pointer;}
.mini.show{display:flex;}
.mini .cov{width:46px;height:46px;border-radius:8px;object-fit:cover;flex-shrink:0;background:var(--bg3);}
.mini .meta{flex:1;min-width:0;}
.mini .meta .t{font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mini .meta .a{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mini .pp{width:40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex-shrink:0;}
.mini .pp svg{width:26px;height:26px;}
.mini .bar{position:absolute;left:0;bottom:0;height:2px;background:var(--accent);width:0;}

.full{position:fixed;inset:0;z-index:100;background:var(--bg);transform:translateY(100%);transition:transform .32s cubic-bezier(.4,0,.2,1);
  display:flex;flex-direction:column;}
.full.show{transform:translateY(0);}
.full .fbg{position:absolute;inset:0;background-size:cover;background-position:center;filter:blur(60px) saturate(1.4) brightness(.5);transform:scale(1.3);opacity:.7;}
.full .fov{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.35),rgba(0,0,0,.85));}
.full .fc{position:relative;z-index:1;display:flex;flex-direction:column;height:100%;padding:calc(18px + env(safe-area-inset-top,0px)) 24px calc(28px + var(--safe-b));}
.full .fhead{display:flex;align-items:center;justify-content:space-between;}
.full .fhead button{width:40px;height:40px;display:flex;align-items:center;justify-content:center;}
.full .fhead button svg{width:24px;height:24px;}
.full .fhead .lbl{font-size:12px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:var(--muted);}
.full .fart{flex:1;display:flex;align-items:center;justify-content:center;padding:18px 0;}
.full .fart img{width:min(72vw,330px);height:min(72vw,330px);border-radius:18px;object-fit:cover;box-shadow:0 24px 60px rgba(0,0,0,.6);}
.full .finfo{display:flex;align-items:center;justify-content:space-between;gap:14px;}
.full .finfo .t{font-size:23px;font-weight:800;letter-spacing:-.4px;line-height:1.15;}
.full .finfo .a{font-size:15px;color:var(--muted);font-weight:600;margin-top:4px;}
.full .finfo .heart{flex-shrink:0;padding:6px;}
.full .finfo .heart svg{width:28px;height:28px;color:var(--text);}
.full .finfo .heart.on svg{color:var(--accent);fill:var(--accent);}
.seek{margin:20px 0 6px;}
.seek .tr{height:5px;border-radius:5px;background:rgba(255,255,255,.18);position:relative;cursor:pointer;}
.seek .tr .fill{position:absolute;left:0;top:0;bottom:0;background:#fff;border-radius:5px;width:0;}
.seek .tr .knob{position:absolute;top:50%;transform:translate(-50%,-50%);width:13px;height:13px;border-radius:50%;background:#fff;left:0;}
.seek .tm{display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted);font-weight:600;margin-top:7px;}
.controls{display:flex;align-items:center;justify-content:center;gap:26px;margin:8px 0 18px;}
.controls button svg{width:30px;height:30px;}
.controls .play{width:64px;height:64px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;}
.controls .play svg{width:30px;height:30px;color:#000;}
.full .factions{display:flex;justify-content:space-around;align-items:center;}
.full .factions button{display:flex;flex-direction:column;align-items:center;gap:5px;color:var(--muted);font-size:11px;font-weight:700;}
.full .factions button svg{width:22px;height:22px;}

.lyrics-ov{position:absolute;inset:0;z-index:2;background:rgba(0,0,0,.55);backdrop-filter:blur(8px);
  transform:translateY(100%);transition:transform .3s;display:flex;flex-direction:column;
  padding:calc(18px + env(safe-area-inset-top,0px)) 24px calc(24px + var(--safe-b));}
.lyrics-ov.show{transform:translateY(0);}
.lyrics-ov .lh{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;}
.lyrics-ov .lh .lbl{font-size:12px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:var(--muted);}
.lyrics-ov .lh button svg{width:24px;height:24px;}
.lyrics-scroll{flex:1;overflow-y:auto;padding:30vh 0;}
.lyrics-scroll::-webkit-scrollbar{display:none;}
.lyr-line{font-size:23px;font-weight:800;line-height:1.35;color:rgba(255,255,255,.35);transition:.25s;padding:5px 0;letter-spacing:-.3px;}
.lyr-line.active{color:#fff;transform:scale(1.02);transform-origin:left;}
.lyr-line.plain{font-size:16px;font-weight:600;color:rgba(255,255,255,.7);}

.bottomnav{display:none;position:absolute;left:0;right:0;bottom:0;height:calc(var(--nav-h) + var(--safe-b));
  padding-bottom:var(--safe-b);background:var(--bg2);border-top:1px solid var(--line);z-index:45;}
.bottomnav .inner{display:flex;height:var(--nav-h);}
.bottomnav button{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;color:var(--muted2);font-size:10.5px;font-weight:700;}
.bottomnav button svg{width:23px;height:23px;}
.bottomnav button.active{color:var(--text);}

.modal-bd{position:fixed;inset:0;z-index:120;background:rgba(0,0,0,.6);display:none;align-items:flex-end;justify-content:center;}
.modal-bd.show{display:flex;}
.modal{background:var(--bg1);width:100%;max-width:520px;border-radius:22px 22px 0 0;max-height:88vh;overflow-y:auto;
  padding:22px 22px calc(26px + var(--safe-b));animation:slideup .28s ease;}
@keyframes slideup{from{transform:translateY(40px);opacity:.5;}to{transform:translateY(0);opacity:1;}}
.modal .mtitle{font-size:19px;font-weight:800;margin-bottom:4px;}
.modal .msub{font-size:13px;color:var(--muted);margin-bottom:16px;}
.crit{margin:16px 0;}
.crit .ch{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px;}
.crit .ch .nm{font-size:14.5px;font-weight:700;}
.crit .ch .nm small{display:block;font-size:11.5px;color:var(--muted);font-weight:500;margin-top:2px;}
.crit .ch .v{font-size:16px;font-weight:800;color:var(--accent);}
.dots{display:flex;gap:8px;}
.dots .d{flex:1;height:8px;border-radius:6px;background:var(--bg3);cursor:pointer;transition:.12s;}
.dots .d.on{background:var(--accent);}
.totalbar{display:flex;align-items:center;justify-content:space-between;background:var(--bg2);border-radius:14px;padding:14px 18px;margin:18px 0;}
.totalbar .lbl{font-size:13px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.5px;}
.totalbar .val{font-size:26px;font-weight:800;}
.totalbar .val span{font-size:15px;color:var(--muted);font-weight:700;}
.pl-item{display:flex;align-items:center;gap:12px;padding:13px 10px;border-radius:12px;cursor:pointer;}
.pl-item:hover{background:var(--bg2);}
.pl-item .ic{width:46px;height:46px;border-radius:10px;background:var(--bg3);display:flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden;}
.pl-item .ic svg{width:22px;height:22px;color:var(--muted);}
.pl-item .ic img{width:100%;height:100%;object-fit:cover;}
.pl-item .nm{flex:1;font-size:15px;font-weight:700;}
.pl-item .cnt{font-size:12.5px;color:var(--muted);}

.adm-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:14px;}
.adm-stat{background:var(--bg1);border-radius:12px;padding:14px;}
.adm-stat .n{font-size:24px;font-weight:800;}
.adm-stat .l{font-size:12px;color:var(--muted);font-weight:600;margin-top:2px;}
.adm-card{background:var(--bg1);border-radius:14px;padding:16px;margin-bottom:12px;}
.adm-user{display:flex;align-items:center;gap:10px;padding:11px 0;border-bottom:1px solid var(--line);}
.adm-user .ava{width:40px;height:40px;border-radius:50%;background:var(--bg3);object-fit:cover;flex-shrink:0;}
.adm-user .meta{flex:1;min-width:0;}
.adm-user .meta .t{font-size:14px;font-weight:700;display:flex;align-items:center;}
.adm-user .meta .a{font-size:12px;color:var(--muted);}
.adm-act{display:flex;gap:6px;flex-wrap:wrap;}
.adm-act button{font-size:11px;font-weight:700;padding:6px 10px;border-radius:8px;background:var(--bg3);}
.adm-act button.on{background:var(--accent);color:#000;}
.adm-act button.danger.on{background:#e64545;color:#fff;}

.toast{position:fixed;left:50%;bottom:calc(90px + var(--safe-b));transform:translateX(-50%) translateY(20px);
  background:var(--bg3);color:#fff;padding:12px 20px;border-radius:30px;font-size:13.5px;font-weight:700;
  z-index:200;opacity:0;transition:.25s;pointer-events:none;box-shadow:0 8px 26px rgba(0,0,0,.4);}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0);}

.spinner{width:30px;height:30px;border:3px solid var(--bg3);border-top-color:var(--accent);border-radius:50%;
  animation:spin .8s linear infinite;margin:50px auto;}
@keyframes spin{to{transform:rotate(360deg);}}

@media(max-width:820px){
  .sidebar{display:none;}
  .bottomnav{display:block;}
  .content{padding-bottom:calc(var(--player-h) + var(--nav-h) + var(--safe-b) + 8px);}
  .mini{bottom:calc(var(--nav-h) + var(--safe-b));border-radius:12px;left:8px;right:8px;height:58px;}
  .scrollpad{padding:14px 16px 20px;}
  .topbar{padding:12px 16px;}
  .topbar h1{font-size:21px;}
  .albumhead{flex-direction:column;align-items:flex-start;}
  .albumhead .cov{width:140px;height:140px;}
}
</style>
</head>
<body>
<div class="app">
  <aside class="sidebar">
    <div class="logo"><span class="dot"></span> Reelify</div>
    <button class="nav-item" data-nav="home">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 10.5 12 3l9 7.5V21H3z"/></svg> Главная</button>
    <button class="nav-item" data-nav="search">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg> Поиск</button>
    <button class="nav-item" data-nav="library">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h16M4 18h10"/></svg> Медиатека</button>
    <button class="nav-item" data-nav="profile">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M5 21c0-3.9 3.1-7 7-7s7 3.1 7 7"/></svg> Профиль</button>
    <button class="nav-item" data-nav="admin" id="navAdmin" style="display:none">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m12 2 7 4v6c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/></svg> Админка</button>
  </aside>

  <div class="main-wrap">
    <div class="content" id="content"><div class="spinner"></div></div>

    <div class="mini" id="mini" onclick="openFull()">
      <img class="cov" id="miniCov" src="" alt="">
      <div class="meta"><div class="t" id="miniT"></div><div class="a" id="miniA"></div></div>
      <button class="pp" id="miniPP" onclick="event.stopPropagation();togglePlay()"></button>
      <div class="bar" id="miniBar"></div>
    </div>

    <nav class="bottomnav">
      <div class="inner">
        <button data-nav="home"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 10.5 12 3l9 7.5V21H3z"/></svg>Главная</button>
        <button data-nav="search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>Поиск</button>
        <button data-nav="library"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h16M4 18h10"/></svg>Медиатека</button>
        <button data-nav="profile"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M5 21c0-3.9 3.1-7 7-7s7 3.1 7 7"/></svg>Профиль</button>
        <button data-nav="admin" id="navAdminM" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m12 2 7 4v6c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/></svg>Админ</button>
      </div>
    </nav>
  </div>
</div>

<div class="full" id="full">
  <div class="fbg" id="fbg"></div><div class="fov"></div>
  <div class="fc">
    <div class="fhead">
      <button onclick="closeFull()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg></button>
      <span class="lbl">Сейчас играет</span>
      <button onclick="openReviewFromPlayer()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2 15 9l7 .5-5.5 4.5L18 21l-6-3.8L6 21l1.5-7L2 9.5 9 9z"/></svg></button>
    </div>
    <div class="fart"><img id="fCov" src="" alt=""></div>
    <div class="finfo">
      <div style="min-width:0">
        <div class="t" id="fT"></div>
        <div class="a" id="fA"></div>
      </div>
      <button class="heart" id="fHeart" onclick="toggleLikeCurrent()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-4.5-9.5-9C1 8.5 2.5 5 6 5c2 0 3.2 1.2 4 2.3C10.8 6.2 12 5 14 5c3.5 0 5 3.5 3.5 7-2.5 4.5-9.5 9-9.5 9z"/></svg></button>
    </div>
    <div class="seek">
      <div class="tr" id="seekTrack"><div class="fill" id="seekFill"></div><div class="knob" id="seekKnob"></div></div>
      <div class="tm"><span id="tCur">0:00</span><span id="tDur">0:30</span></div>
    </div>
    <div class="controls">
      <button onclick="prevTrack()"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zM20 6 9 12l11 6z"/></svg></button>
      <button class="play" id="bigPP" onclick="togglePlay()"></button>
      <button onclick="nextTrack()"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 6h2v12h-2zM4 6l11 6L4 18z"/></svg></button>
    </div>
    <div class="factions">
      <button id="actLyr" onclick="openLyrics()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 5h16M4 10h10M4 15h13M4 20h7"/></svg>Текст</button>
      <button onclick="openAddToPlaylist(currentTrack())"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>В плейлист</button>
      <button onclick="openReviewFromPlayer()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2 15 9l7 .5-5.5 4.5L18 21l-6-3.8L6 21l1.5-7L2 9.5 9 9z"/></svg>Оценить</button>
    </div>
  </div>

  <div class="lyrics-ov" id="lyricsOv">
    <div class="lh">
      <span class="lbl">Текст песни</span>
      <button onclick="closeLyrics()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg></button>
    </div>
    <div class="lyrics-scroll" id="lyricsScroll"></div>
  </div>
</div>

<div class="modal-bd" id="modalBd"><div class="modal" id="modalBox"></div></div>
<div class="toast" id="toast"></div>
<div id="ytplayer" style="position:fixed;width:1px;height:1px;left:-200px;top:-200px;opacity:0;pointer-events:none"></div>
<script>
const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
if (tg) { tg.ready(); tg.expand(); try{ tg.setHeaderColor('#0b0b0d'); tg.setBackgroundColor('#0b0b0d'); }catch(e){} }
const INIT_DATA = tg && tg.initData ? tg.initData : '';
let ME = null;
let HAPTICS = true;

function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function fmtTime(s){s=Math.max(0,Math.floor(s||0));const m=Math.floor(s/60);return m+':'+String(s%60).padStart(2,'0');}
function haptic(t){ if(HAPTICS && tg && tg.HapticFeedback){ try{ tg.HapticFeedback.impactOccurred(t||'light'); }catch(e){} } }
function toast(msg){const t=document.getElementById('toast');t.textContent=msg;t.classList.add('show');clearTimeout(t._t);t._t=setTimeout(function(){t.classList.remove('show');},2000);}
function cssUrl(u){ return "'"+String(u||'').replace(/'/g,'')+"'"; }
function jq(obj){ return "JSON.parse(decodeURIComponent('"+encodeURIComponent(JSON.stringify(obj))+"'))"; }

async function api(path, opts){
  opts = opts || {};
  const headers = Object.assign({ 'X-Init-Data': INIT_DATA }, opts.headers || {});
  if (opts.body && typeof opts.body !== 'string'){ headers['Content-Type']='application/json'; opts.body = JSON.stringify(opts.body); }
  const res = await fetch('/api'+path, Object.assign({}, opts, { headers }));
  if (res.status === 401){ document.getElementById('content').innerHTML = '<div class="empty">Откройте приложение внутри Telegram, чтобы авторизоваться.</div>'; throw new Error('unauthorized'); }
  if (res.status === 403){ const j = await res.json().catch(function(){return {};}); if(j.error==='banned'){ document.body.innerHTML='<div class="empty" style="padding-top:40vh">Ваш доступ ограничен.</div>'; } throw new Error('forbidden'); }
  if (!res.ok) throw new Error('http_'+res.status);
  return res.json();
}

const VERIFY_SVG = '<span class="badge verify"><svg viewBox="0 0 24 24" fill="#3b9eff"><path d="M12 2 14.2 4.3 17.4 4 18 7.1 20.8 8.6 19.8 11.7 21 14.6 18.6 16.6 18.3 19.8 15.1 19.7 12.6 22 10.1 19.7 6.9 19.8 6.6 16.6 4.2 14.6 5.4 11.7 4.4 8.6 7.2 7.1 7.8 4 11 4.3z"/><path d="m8.5 12 2.3 2.3 4.7-4.7" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
const AUTHOR_SVG = '<span class="badge author"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 17V5l10-2v12"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/></svg></span>';
function badges(u){ let h=''; if(u && u.verified) h+=VERIFY_SVG; if(u && u.is_author) h+=AUTHOR_SVG; return h; }

function applyAccent(){ if(ME && ME.accent){ document.documentElement.style.setProperty('--accent', ME.accent); } }

let viewStack = [];
function setNav(view){ document.querySelectorAll('[data-nav]').forEach(function(b){ b.classList.toggle('active', b.dataset.nav===view); }); }
function navigate(view, params, isSub){
  haptic('light');
  if(!isSub){ viewStack=[{view:view,params:params}]; setNav(view); }
  else { viewStack.push({view:view,params:params}); }
  render(view, params);
  document.getElementById('content').scrollTop = 0;
}
function back(){ if(viewStack.length>1){ viewStack.pop(); const s=viewStack[viewStack.length-1]; render(s.view,s.params); haptic('light'); } }
document.querySelectorAll('[data-nav]').forEach(function(b){ b.addEventListener('click',function(){ navigate(b.dataset.nav); }); });

function render(view, params){
  const c = document.getElementById('content');
  c.innerHTML = '<div class="spinner"></div>';
  if(view==='home') return renderHome(c);
  if(view==='search') return renderSearch(c);
  if(view==='library') return renderLibrary(c);
  if(view==='profile') return renderProfile(c);
  if(view==='admin') return renderAdmin(c);
  if(view==='album') return renderAlbum(c, params);
  if(view==='artist') return renderArtist(c, params);
  if(view==='playlist') return renderPlaylist(c, params);
}
function topbar(title, withBack){
  return '<div class="topbar">'+(withBack?'<button class="back-btn show" onclick="back()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="m15 6-6 6 6 6"/></svg></button>':'')+'<h1>'+esc(title)+'</h1></div>';
}

function trackCard(t, onclick){
  return '<div class="card" onclick="'+onclick+'"><img class="cov" src="'+esc(t.cover)+'" loading="lazy" alt="">'+
    '<div class="ttl">'+esc(t.title)+'</div><div class="sub">'+esc(t.artist)+'</div></div>';
}
function albumCard(a){
  return '<div class="card" onclick="navigate(\'album\',{id:\''+a.id+'\'},true)"><img class="cov" src="'+esc(a.cover)+'" loading="lazy" alt="">'+
    '<div class="ttl">'+esc(a.title)+'</div><div class="sub">'+esc(a.artist)+'</div></div>';
}
function artistCard(a){
  return '<div class="card artist" onclick="navigate(\'artist\',{id:\''+a.id+'\'},true)"><img class="cov" src="'+esc(a.picture)+'" loading="lazy" alt="">'+
    '<div class="ttl" style="text-align:center">'+esc(a.name)+'</div></div>';
}
function trackRow(t, idx, onclick){
  const dur = t.duration ? fmtTime(t.duration) : '';
  const feat = (t.features && t.features.length) ? (' · feat. '+esc(t.features.join(', '))) : '';
  return '<div class="track" data-tid="'+t.id+'" onclick="'+onclick+'">'+
    (idx?'<div class="idx">'+idx+'</div>':'')+
    '<img class="cov" src="'+esc(t.cover)+'" loading="lazy" alt="">'+
    '<div class="meta"><div class="t">'+esc(t.title)+'</div><div class="a">'+esc(t.artist)+feat+'</div></div>'+
    (dur?'<div class="dur">'+dur+'</div>':'')+
    '<button class="heart" data-like="'+t.id+'" onclick="event.stopPropagation();toggleLike(this,'+jq(t)+')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-4.5-9.5-9C1 8.5 2.5 5 6 5c2 0 3.2 1.2 4 2.3C10.8 6.2 12 5 14 5c3.5 0 5 3.5 3.5 7-2.5 4.5-9.5 9-9.5 9z"/></svg></button></div>';
}
async function syncHearts(items, type){
  try{
    const ids = items.map(function(i){return i.id;}).join(',');
    if(!ids) return;
    const r = await api('/like/status?type='+type+'&ids='+encodeURIComponent(ids));
    Object.keys(r.liked).forEach(function(id){ document.querySelectorAll('[data-like="'+id+'"]').forEach(function(b){ b.classList.toggle('on', r.liked[id]); }); });
    refreshHeartUI();
  }catch(e){}
}

async function renderHome(c){
  try{
    const d = await api('/home');
    let h = topbar('Главная') + '<div class="scrollpad">';
    if(d.editorialEnabled && d.editorial && d.editorial.length){
      const ed = d.editorial[0];
      h += '<div class="hero" onclick="playFromData('+jq(d.editorial)+',0)">'+
           '<div class="bg" style="background-image:url('+cssUrl(ed.cover)+')"></div><div class="shade"></div>'+
           '<div class="inner"><div class="tag">Выбрано редакцией</div>'+
           '<div class="ttl">'+esc(ed.title)+'</div><div class="art">'+esc(ed.artist)+'</div></div>'+
           '<div class="play-fab"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></div></div>';
      if(d.editorial.length>1){
        h += '<div class="section-title">Ещё в подборке</div><div class="row-scroll">';
        d.editorial.slice(1).forEach(function(t,i){ h+=trackCard(t, 'playFromData('+jq(d.editorial)+','+(i+1)+')'); });
        h += '</div>';
      }
    }
    h += '<div class="section-title">Сейчас в чарте</div><div class="tracklist">';
    d.tracks.forEach(function(t,i){ h += trackRow(t, i+1, 'playFromData('+jq(d.tracks)+','+i+')'); });
    h += '</div>';
    h += '<div class="section-title">Популярные альбомы</div><div class="row-scroll">';
    d.albums.forEach(function(a){ h += albumCard(a); });
    h += '</div></div>';
    c.innerHTML = h;
    syncHearts(d.tracks,'track');
  }catch(e){ if(e.message!=='unauthorized') c.innerHTML = topbar('Главная')+'<div class="empty">Не удалось загрузить ленту. Попробуйте позже.</div>'; }
}

let searchTimer=null, lastQuery='';
function renderSearch(c){
  c.innerHTML = topbar('Поиск')+
    '<div class="scrollpad"><div class="search-box">'+
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>'+
    '<input id="sInput" placeholder="Треки, альбомы, артисты" value="'+esc(lastQuery)+'"></div><div id="sResults"></div></div>';
  const inp = document.getElementById('sInput');
  inp.addEventListener('input', function(){ clearTimeout(searchTimer); searchTimer=setTimeout(function(){ doSearch(inp.value); },350); });
  inp.focus();
  if(lastQuery) doSearch(lastQuery);
}
async function doSearch(q){
  lastQuery = q;
  const box = document.getElementById('sResults');
  if(!box) return;
  if(!q.trim()){ box.innerHTML=''; return; }
  box.innerHTML='<div class="spinner"></div>';
  try{
    const d = await api('/search?q='+encodeURIComponent(q));
    let h='';
    if(d.artists && d.artists.length){ h+='<div class="section-title">Артисты</div><div class="row-scroll">'+d.artists.map(artistCard).join('')+'</div>'; }
    if(d.tracks && d.tracks.length){ h+='<div class="section-title">Треки</div><div class="tracklist">'+d.tracks.map(function(t,i){return trackRow(t,0,'playFromData('+jq(d.tracks)+','+i+')');}).join('')+'</div>'; }
    if(d.albums && d.albums.length){ h+='<div class="section-title">Альбомы</div><div class="row-scroll">'+d.albums.map(albumCard).join('')+'</div>'; }
    if(!h) h='<div class="empty">Ничего не найдено</div>';
    box.innerHTML=h;
    syncHearts(d.tracks||[],'track');
  }catch(e){ if(e.message!=='unauthorized') box.innerHTML='<div class="empty">Ошибка поиска</div>'; }
}

async function renderAlbum(c, p){
  try{
    const a = await api('/album/'+p.id);
    let h = topbar('Альбом', true)+'<div class="scrollpad">';
    h += '<div class="albumhead"><img class="cov" src="'+esc(a.cover)+'" alt="">'+
      '<div class="info"><div class="k">Альбом</div><div class="ttl">'+esc(a.title)+'</div>'+
      '<div class="sub" onclick="navigate(\'artist\',{id:\''+a.artistId+'\'},true)" style="cursor:pointer">'+esc(a.artist)+'</div>'+
      (a.features&&a.features.length?'<div class="feat" style="margin-top:6px">При участии: '+esc(a.features.join(', '))+'</div>':'')+
      '<div class="sub" style="margin-top:4px">'+a.tracks.length+' треков</div></div></div>';
    h += '<div style="display:flex;gap:10px;margin-bottom:14px">'+
      '<button class="pill-btn" onclick="playFromData('+jq(a.tracks)+',0)"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg> Слушать</button>'+
      '<button class="pill-btn ghost" data-like="'+a.id+'" onclick="toggleLikeAlbum(this,'+jq({id:a.id,title:a.title,artist:a.artist,cover:a.cover})+')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-4.5-9.5-9C1 8.5 2.5 5 6 5c2 0 3.2 1.2 4 2.3C10.8 6.2 12 5 14 5c3.5 0 5 3.5 3.5 7-2.5 4.5-9.5 9-9.5 9z"/></svg> В лайки</button></div>';
    h += '<div class="tracklist">'+a.tracks.map(function(t,i){return trackRow(t,i+1,'playFromData('+jq(a.tracks)+','+i+')');}).join('')+'</div></div>';
    c.innerHTML = h;
    syncHearts(a.tracks,'track');
    syncHearts([{id:a.id}],'album');
  }catch(e){ if(e.message!=='unauthorized') c.innerHTML=topbar('Альбом',true)+'<div class="empty">Не удалось загрузить альбом</div>'; }
}

async function renderArtist(c, p){
  try{
    const a = await api('/artist/'+p.id);
    let h = topbar('', true)+'<div class="scrollpad">';
    h += '<div style="text-align:center;margin-bottom:14px"><img src="'+esc(a.picture)+'" style="width:130px;height:130px;border-radius:50%;object-fit:cover;box-shadow:0 12px 36px rgba(0,0,0,.5)">'+
      '<div style="font-size:26px;font-weight:800;margin-top:12px">'+esc(a.name)+'</div>'+
      '<div class="sub" style="color:var(--muted);font-weight:600">'+(a.subscribers?esc(a.subscribers)+' слушателей':'Исполнитель')+'</div></div>';
    if(a.top&&a.top.length){
      h += '<button class="pill-btn" style="margin-bottom:14px" onclick="playFromData('+jq(a.top)+',0)"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg> Слушать</button>';
      h += '<div class="section-title">Популярные треки</div><div class="tracklist">'+a.top.map(function(t,i){return trackRow(t,i+1,'playFromData('+jq(a.top)+','+i+')');}).join('')+'</div>';
    }
    if(a.albums&&a.albums.length){ h += '<div class="section-title">Альбомы</div><div class="row-scroll">'+a.albums.map(albumCard).join('')+'</div>'; }
    h += '</div>';
    c.innerHTML = h;
    syncHearts(a.top||[],'track');
  }catch(e){ if(e.message!=='unauthorized') c.innerHTML=topbar('',true)+'<div class="empty">Не удалось загрузить артиста</div>'; }
}
let libTab='playlists';
async function renderLibrary(c){
  let h = topbar('Медиатека')+'<div class="scrollpad">'+
    '<div class="tab-row">'+
    '<button class="tab '+(libTab==='playlists'?'active':'')+'" onclick="libTab=\'playlists\';renderLibrary(document.getElementById(\'content\'))">Плейлисты</button>'+
    '<button class="tab '+(libTab==='likes'?'active':'')+'" onclick="libTab=\'likes\';renderLibrary(document.getElementById(\'content\'))">Лайки</button></div>'+
    '<div id="libBody"><div class="spinner"></div></div></div>';
  c.innerHTML = h;
  const body = document.getElementById('libBody');
  try{
    if(libTab==='playlists'){
      const d = await api('/playlists');
      let b = '<button class="pill-btn ghost" style="margin-bottom:14px" onclick="createPlaylistPrompt()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg> Новый плейлист</button>';
      if(!d.playlists.length){ b+='<div class="empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg><br>Плейлистов пока нет</div>'; }
      else{ b+=d.playlists.map(function(pl){ return '<div class="pl-item" onclick="navigate(\'playlist\',{id:'+pl.id+'},true)">'+
        '<div class="ic">'+(pl.cover?'<img src="'+esc(pl.cover)+'">':'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>')+'</div>'+
        '<div style="flex:1;min-width:0"><div class="nm">'+esc(pl.name)+'</div><div class="cnt">'+pl.count+' треков</div></div></div>'; }).join(''); }
      body.innerHTML = b;
    } else {
      const d = await api('/likes');
      let b='';
      if(d.tracks.length){ b+='<div class="section-title" style="margin-top:0">Треки</div><div class="tracklist">'+d.tracks.map(function(t,i){return trackRow(t,i+1,'playFromData('+jq(d.tracks)+','+i+')');}).join('')+'</div>'; }
      if(d.albums.length){ b+='<div class="section-title">Альбомы</div><div class="row-scroll">'+d.albums.map(albumCard).join('')+'</div>'; }
      if(!b) b='<div class="empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 21s-7-4.5-9.5-9C1 8.5 2.5 5 6 5c2 0 3.2 1.2 4 2.3C10.8 6.2 12 5 14 5c3.5 0 5 3.5 3.5 7-2.5 4.5-9.5 9-9.5 9z"/></svg><br>Вы ещё ничего не лайкнули</div>';
      body.innerHTML=b;
      if(d.tracks.length){ d.tracks.forEach(function(t){ document.querySelectorAll('[data-like="'+t.id+'"]').forEach(function(x){x.classList.add('on');}); }); refreshHeartUI(); }
    }
  }catch(e){ if(e.message!=='unauthorized') body.innerHTML='<div class="empty">Ошибка загрузки</div>'; }
}

async function renderPlaylist(c, p){
  try{
    const d = await api('/playlists/'+p.id);
    let h = topbar(d.name, true)+'<div class="scrollpad">';
    h += '<div style="display:flex;gap:10px;margin-bottom:14px">'+
      (d.tracks.length?'<button class="pill-btn" onclick="playFromData('+jq(d.tracks)+',0)"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg> Слушать</button>':'')+
      '<button class="pill-btn ghost danger" onclick="deletePlaylist('+d.id+')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13"/></svg> Удалить</button></div>';
    if(!d.tracks.length){ h+='<div class="empty">Плейлист пуст</div>'; }
    else{ h+='<div class="tracklist">'+d.tracks.map(function(t,i){ return '<div class="track" data-tid="'+t.id+'" onclick="playFromData('+jq(d.tracks)+','+i+')">'+
      '<div class="idx">'+(i+1)+'</div><img class="cov" src="'+esc(t.cover)+'" alt="">'+
      '<div class="meta"><div class="t">'+esc(t.title)+'</div><div class="a">'+esc(t.artist)+'</div></div>'+
      '<button class="heart" onclick="event.stopPropagation();removeFromPlaylist('+d.id+',\''+t.id+'\')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>'; }).join('')+'</div>'; }
    h+='</div>';
    c.innerHTML=h;
  }catch(e){ if(e.message!=='unauthorized') c.innerHTML=topbar('Плейлист',true)+'<div class="empty">Не найдено</div>'; }
}

function createPlaylistPrompt(){
  showModal('<div class="mtitle">Новый плейлист</div>'+
    '<div class="field"><label>Название</label><input id="plName" placeholder="Мой плейлист" maxlength="60"></div>'+
    '<button class="pill-btn" style="width:100%;justify-content:center" onclick="createPlaylist()">Создать</button>');
  setTimeout(function(){const i=document.getElementById('plName');if(i)i.focus();},100);
}
async function createPlaylist(){
  const name=(document.getElementById('plName').value||'').trim();
  if(!name) return;
  try{ await api('/playlists',{method:'POST',body:{name:name}}); closeModal(); toast('Плейлист создан'); haptic('medium'); renderLibrary(document.getElementById('content')); }
  catch(e){ toast('Ошибка'); }
}
async function deletePlaylist(id){ try{ await api('/playlists/'+id,{method:'DELETE'}); toast('Удалено'); haptic('medium'); back(); }catch(e){} }
async function removeFromPlaylist(pid,tid){ try{ await api('/playlists/'+pid+'/tracks/'+tid,{method:'DELETE'}); toast('Убрано из плейлиста'); haptic('light'); renderPlaylist(document.getElementById('content'),{id:pid}); }catch(e){} }

async function renderProfile(c){
  try{
    const d = await api('/profile');
    const u = d.user; ME = u; applyAccent();
    let h = topbar('Профиль')+'<div class="scrollpad"><div class="profhead">'+
      '<img class="ava" src="'+(u.photo_url?esc(u.photo_url):'')+'" onerror="this.style.visibility=\'hidden\'" alt="">'+
      '<div class="nm">'+esc(u.first_name||u.username||'Пользователь')+badges(u)+'</div>'+
      (u.username?'<div class="un">@'+esc(u.username)+'</div>':'')+
      (u.bio?'<div class="bio">'+esc(u.bio)+'</div>':'')+'</div>';
    h += '<div class="stats"><div class="stat"><div class="n">'+d.stats.likes+'</div><div class="l">Лайки</div></div>'+
      '<div class="stat"><div class="n">'+d.stats.playlists+'</div><div class="l">Плейлисты</div></div>'+
      '<div class="stat"><div class="n">'+d.stats.reviews+'</div><div class="l">Рецензии</div></div></div>';
    h += '<div style="display:flex;gap:10px;justify-content:center;margin:14px 0 6px">'+
      '<button class="pill-btn ghost" onclick="editProfile()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 4 18 8 8 18H4v-4z"/></svg> Изменить</button>'+
      '<button class="pill-btn ghost" onclick="openSettings()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 13a7.8 7.8 0 0 0 0-2l2-1.5-2-3.5-2.4 1a7.6 7.6 0 0 0-1.7-1L15 3H9l-.3 2.5a7.6 7.6 0 0 0-1.7 1l-2.4-1-2 3.5L4.6 11a7.8 7.8 0 0 0 0 2l-2 1.5 2 3.5 2.4-1c.5.4 1.1.7 1.7 1L9 21h6l.3-2.5c.6-.3 1.2-.6 1.7-1l2.4 1 2-3.5z"/></svg> Настройки</button></div>';
    if(d.reviews.length){
      h += '<div class="section-title">Мои рецензии</div>';
      h += d.reviews.map(function(r){ return '<div class="rev"><div class="top"><img class="cov" src="'+esc(r.cover)+'" alt="">'+
        '<div class="meta"><div class="t">'+esc(r.title)+'</div><div class="a">'+esc(r.artist)+'</div></div>'+
        '<div class="score">'+r.total+'<span style="font-size:13px;color:var(--muted)">/90</span></div></div>'+
        (r.body?'<div class="body">'+esc(r.body)+'</div>':'')+'</div>'; }).join('');
    } else { h+='<div class="empty" style="padding:30px">Вы ещё не писали рецензий</div>'; }
    h += '</div>';
    c.innerHTML=h;
  }catch(e){ if(e.message!=='unauthorized') c.innerHTML=topbar('Профиль')+'<div class="empty">Ошибка загрузки</div>'; }
}

const ACCENTS = ['#1db954','#3b9eff','#ff4d6d','#ffb020','#a45bff','#1ed3c4'];
let pickedAccent=null;
function editProfile(){
  const u = ME; pickedAccent=null;
  showModal('<div class="mtitle">Редактировать профиль</div>'+
    '<div class="field"><label>О себе</label><textarea id="pBio" maxlength="300" placeholder="Расскажите о себе">'+esc(u.bio||'')+'</textarea></div>'+
    '<div class="field"><label>Акцентный цвет</label><div class="color-row">'+
    ACCENTS.map(function(col){ return '<button class="color-dot '+(u.accent===col?'sel':'')+'" data-acc="'+col+'" style="background:'+col+'" onclick="selAccent(\''+col+'\')"></button>'; }).join('')+
    '</div></div>'+
    '<button class="pill-btn" style="width:100%;justify-content:center" onclick="saveProfile()">Сохранить</button>');
}
function selAccent(col){ pickedAccent=col; document.querySelectorAll('[data-acc]').forEach(function(b){ b.classList.toggle('sel',b.dataset.acc===col); }); }
async function saveProfile(){
  const bio=document.getElementById('pBio').value;
  const body={bio:bio};
  if(pickedAccent) body.accent=pickedAccent;
  try{ const d=await api('/profile',{method:'POST',body:body}); ME=d.user; applyAccent(); closeModal(); toast('Сохранено'); haptic('medium'); renderProfile(document.getElementById('content')); }
  catch(e){ toast('Ошибка'); }
}

function openSettings(){
  showModal('<div class="mtitle">Настройки</div>'+
    '<div class="toggle"><div class="lbl">Вибрация<small>Тактильный отклик на действия</small></div>'+
    '<div class="sw '+(HAPTICS?'on':'')+'" id="hapSw" onclick="toggleHaptics()"></div></div>'+
    '<div style="font-size:12.5px;color:var(--muted2);margin-top:18px;line-height:1.5">Reelify — музыка через YouTube Music, синхронизированный текст через LRCLIB и YouTube. Воспроизведение полных треков.</div>');
}
async function toggleHaptics(){
  HAPTICS=!HAPTICS;
  document.getElementById('hapSw').classList.toggle('on',HAPTICS);
  haptic('light');
  try{ await api('/settings/haptics',{method:'POST',body:{enabled:HAPTICS}}); }catch(e){}
}

async function toggleLike(btn, t){
  try{
    const r = await api('/like',{method:'POST',body:{item_type:'track',item_id:t.id,title:t.title,artist:t.artist,cover:t.cover,preview:t.preview}});
    document.querySelectorAll('[data-like="'+t.id+'"]').forEach(function(b){ b.classList.toggle('on',r.liked); });
    refreshHeartUI(); haptic('light');
    if(currentTrack() && currentTrack().id===t.id) updateFullHeart(r.liked);
  }catch(e){}
}
async function toggleLikeAlbum(btn, a){
  try{
    const r = await api('/like',{method:'POST',body:{item_type:'album',item_id:a.id,title:a.title,artist:a.artist,cover:a.cover}});
    document.querySelectorAll('[data-like="'+a.id+'"]').forEach(function(b){ b.classList.toggle('on',r.liked); });
    haptic('light'); toast(r.liked?'Добавлено в лайки':'Убрано из лайков');
  }catch(e){}
}
function toggleLikeCurrent(){ const t=currentTrack(); if(!t) return; toggleLike(null,t); }
function updateFullHeart(on){ document.getElementById('fHeart').classList.toggle('on',!!on); }
function refreshHeartUI(){ const t=currentTrack(); if(!t) return; const liked = document.querySelector('[data-like="'+t.id+'"].on'); updateFullHeart(!!liked); }
let queue=[], qIndex=0, isPlaying=false, lyricsData=null, curLine=-1;
let ytPlayer=null, ytApiReady=false, pollTimer=null, pendingVideo=null;
function currentTrack(){ return queue[qIndex]||null; }

window.onYouTubeIframeAPIReady=function(){
  ytPlayer=new YT.Player('ytplayer',{
    height:'1', width:'1',
    playerVars:{ playsinline:1, controls:0, disablekb:1, fs:0, rel:0, modestbranding:1 },
    events:{
      onReady:function(){ ytApiReady=true; if(pendingVideo){ ytPlayer.loadVideoById(pendingVideo); pendingVideo=null; } },
      onStateChange:onYtState,
      onError:function(){ toast('Трек недоступен для воспроизведения'); }
    }
  });
};
function onYtState(e){
  if(!window.YT) return;
  if(e.data===YT.PlayerState.PLAYING){ isPlaying=true; startPoll(); }
  else if(e.data===YT.PlayerState.PAUSED){ isPlaying=false; }
  else if(e.data===YT.PlayerState.ENDED){ isPlaying=false; if(qIndex<queue.length-1) nextTrack(); }
  updatePlayerUI();
}
function loadVid(id){ if(ytApiReady && ytPlayer && ytPlayer.loadVideoById){ ytPlayer.loadVideoById(id); } else { pendingVideo=id; } }

function playFromData(arr, idx){ haptic('light'); queue = arr; qIndex = idx; playCurrent(); openFull(); }

function playCurrent(){
  const t = currentTrack();
  if(!t) return;
  document.querySelectorAll('.track').forEach(function(el){ el.classList.toggle('playing', el.dataset.tid===t.id); });
  loadVid(t.videoId || t.id);
  isPlaying = true;
  updatePlayerUI();
  lyricsData=null; curLine=-1;
  loadLyrics(t);
  try{ api('/play',{method:'POST',body:{track_id:t.id,title:t.title,artist:t.artist}}); }catch(e){}
  refreshHeartUI();
}
function updatePlayerUI(){
  const t = currentTrack(); if(!t) return;
  document.getElementById('mini').classList.add('show');
  document.getElementById('miniCov').src=t.cover;
  document.getElementById('miniT').textContent=t.title;
  document.getElementById('miniA').textContent=t.artist;
  document.getElementById('fCov').src=t.cover;
  document.getElementById('fbg').style.backgroundImage='url('+cssUrl(t.cover)+')';
  document.getElementById('fT').textContent=t.title;
  document.getElementById('fA').textContent=t.artist+((t.features&&t.features.length)?(' · feat. '+t.features.join(', ')):'');
  const playIcon='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  const pauseIcon='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';
  document.getElementById('miniPP').innerHTML=isPlaying?pauseIcon:playIcon;
  document.getElementById('bigPP').innerHTML=isPlaying?pauseIcon:playIcon;
}
function togglePlay(){
  if(!currentTrack() || !ytPlayer) return;
  if(isPlaying){ if(ytPlayer.pauseVideo) ytPlayer.pauseVideo(); } else { if(ytPlayer.playVideo) ytPlayer.playVideo(); }
  haptic('light');
}
function nextTrack(){ if(qIndex<queue.length-1){ qIndex++; playCurrent(); } }
function prevTrack(){
  const ct = (ytPlayer && ytPlayer.getCurrentTime) ? ytPlayer.getCurrentTime() : 0;
  if(ct>3){ ytPlayer.seekTo(0,true); } else if(qIndex>0){ qIndex--; playCurrent(); }
}
function startPoll(){ if(pollTimer) return; pollTimer=setInterval(tick,250); }
function tick(){
  if(!ytPlayer || !ytPlayer.getDuration) return;
  const d=ytPlayer.getDuration()||0, c=ytPlayer.getCurrentTime()||0;
  const pct=d?(c/d)*100:0;
  document.getElementById('seekFill').style.width=pct+'%';
  document.getElementById('seekKnob').style.left=pct+'%';
  document.getElementById('miniBar').style.width=pct+'%';
  document.getElementById('tCur').textContent=fmtTime(c);
  document.getElementById('tDur').textContent=fmtTime(d);
  syncLyrics(c);
}
const seekTrack=document.getElementById('seekTrack');
seekTrack.addEventListener('click',function(e){
  if(!ytPlayer || !ytPlayer.getDuration) return;
  const r=seekTrack.getBoundingClientRect(); const p=(e.clientX-r.left)/r.width;
  ytPlayer.seekTo(p*(ytPlayer.getDuration()||0),true);
});

function openFull(){ if(!currentTrack())return; document.getElementById('full').classList.add('show'); }
function closeFull(){ document.getElementById('full').classList.remove('show'); closeLyrics(); }

async function loadLyrics(t){
  try{
    const d = await api('/lyrics?artist='+encodeURIComponent(t.artist)+'&title='+encodeURIComponent(t.title)+'&duration='+(t.duration||0)+'&videoId='+encodeURIComponent(t.videoId||t.id||''));
    lyricsData = parseLyrics(d);
    if(document.getElementById('lyricsOv').classList.contains('show')) renderLyricsList();
  }catch(e){ lyricsData={lines:[],synced:false}; }
}
function parseLyrics(d){
  if(d && d.synced){
    const lines=[];
    d.synced.split('\n').forEach(function(l){
      const m=l.match(/\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)/);
      if(m){ const tm=parseInt(m[1])*60+parseFloat(m[2]); lines.push({t:tm,text:m[3]||'\u266a'}); }
    });
    if(lines.length) return {lines:lines,synced:true};
  }
  if(d && d.plain){ return {lines:d.plain.split('\n').map(function(text){return {t:-1,text:text};}),synced:false}; }
  return {lines:[],synced:false};
}
function renderLyricsList(){
  const box=document.getElementById('lyricsScroll');
  if(!lyricsData||!lyricsData.lines.length){ box.innerHTML='<div class="empty" style="color:rgba(255,255,255,.5)">Текст недоступен</div>'; return; }
  box.innerHTML=lyricsData.lines.map(function(l,i){ return '<div class="lyr-line'+(lyricsData.synced?'':' plain')+'" data-li="'+i+'">'+esc(l.text||'\u266a')+'</div>'; }).join('');
}
function syncLyrics(c){
  if(!lyricsData||!lyricsData.synced) return;
  if(!document.getElementById('lyricsOv').classList.contains('show')) return;
  let idx=-1;
  for(let i=0;i<lyricsData.lines.length;i++){ if(lyricsData.lines[i].t<=c) idx=i; else break; }
  if(idx!==curLine){
    curLine=idx;
    const box=document.getElementById('lyricsScroll');
    box.querySelectorAll('.lyr-line').forEach(function(el,i){ el.classList.toggle('active',i===idx); });
    const act=box.querySelector('.lyr-line[data-li="'+idx+'"]');
    if(act){ box.scrollTo({top:act.offsetTop-box.clientHeight/2,behavior:'smooth'}); }
  }
}
function openLyrics(){ curLine=-1; renderLyricsList(); document.getElementById('lyricsOv').classList.add('show'); haptic('light'); }
function closeLyrics(){ document.getElementById('lyricsOv').classList.remove('show'); }

async function openAddToPlaylist(t){
  if(!t) return;
  haptic('light');
  try{
    const d=await api('/playlists');
    let h='<div class="mtitle">В плейлист</div><div class="msub">'+esc(t.title)+'</div>';
    h+='<div class="pl-item" onclick="createAndAdd('+jq(t)+')"><div class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg></div><div class="nm">Новый плейлист</div></div>';
    h+=d.playlists.map(function(pl){ return '<div class="pl-item" onclick="addToPlaylist('+pl.id+','+jq(t)+')"><div class="ic">'+(pl.cover?'<img src="'+esc(pl.cover)+'">':'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>')+'</div><div style="flex:1"><div class="nm">'+esc(pl.name)+'</div><div class="cnt">'+pl.count+' треков</div></div></div>'; }).join('');
    showModal(h);
  }catch(e){}
}
async function addToPlaylist(pid, t){
  try{ const r=await api('/playlists/'+pid+'/tracks',{method:'POST',body:{track_id:t.id,title:t.title,artist:t.artist,cover:t.cover,preview:t.preview}});
    closeModal(); haptic('medium'); toast(r.duplicate?'Уже в плейлисте':'Добавлено в плейлист'); }catch(e){ toast('Ошибка'); }
}
function createAndAdd(t){
  closeModal();
  showModal('<div class="mtitle">Новый плейлист</div><div class="field"><label>Название</label><input id="plName2" maxlength="60" placeholder="Мой плейлист"></div><button class="pill-btn" style="width:100%;justify-content:center" onclick="doCreateAndAdd('+jq(t)+')">Создать и добавить</button>');
  setTimeout(function(){const i=document.getElementById('plName2');if(i)i.focus();},100);
}
async function doCreateAndAdd(t){
  const name=(document.getElementById('plName2').value||'').trim(); if(!name)return;
  try{ const p=await api('/playlists',{method:'POST',body:{name:name}}); await api('/playlists/'+p.id+'/tracks',{method:'POST',body:{track_id:t.id,title:t.title,artist:t.artist,cover:t.cover,preview:t.preview}}); closeModal(); haptic('medium'); toast('Создано и добавлено'); }catch(e){ toast('Ошибка'); }
}

const CRIT_DEF=[
  ['rarity','Редкость','Уникальность и распространённость жанра в РУ-индустрии'],
  ['integrity','Целостность','Соблюдение жанровой и смысловой концепции'],
  ['depth','Глубина','Смысловая нагрузка, интересные темы и образы'],
  ['realization','Реализация','Ритмика, сведение, владение голосом'],
  ['charisma','Харизма / Атмосфера','Убедительность исполнителя и передача эмоций'],
  ['relevance','Актуальность','Соответствие современным тенденциям'],
];
let critVals={};
function openReviewFromPlayer(){ const t=currentTrack(); if(t) openReview(t); }
async function openReview(t){
  haptic('light');
  critVals={rarity:3,integrity:3,depth:3,realization:3,charisma:3,relevance:3};
  try{ const d=await api('/track/'+t.id+'/reviews'); let existing=null; if(d.mine){ existing=d.mine; CRIT_DEF.forEach(function(c){ critVals[c[0]]=d.mine[c[0]]; }); } renderReviewModal(t,existing,d); }
  catch(e){ renderReviewModal(t,null,{reviews:[],average:null,count:0}); }
}
function renderReviewModal(t, existing, d){
  let h='<div class="mtitle">Рецензия</div><div class="msub">'+esc(t.title)+' — '+esc(t.artist)+'</div>';
  h+=CRIT_DEF.map(function(c){ return '<div class="crit"><div class="ch"><div class="nm">'+c[1]+'<small>'+c[2]+'</small></div><div class="v" id="v_'+c[0]+'">'+critVals[c[0]]+'</div></div>'+
    '<div class="dots" data-crit="'+c[0]+'">'+[1,2,3,4,5].map(function(n){ return '<div class="d '+(n<=critVals[c[0]]?'on':'')+'" onclick="setCrit(\''+c[0]+'\','+n+')"></div>'; }).join('')+'</div></div>'; }).join('');
  h+='<div class="totalbar"><div class="lbl">Итоговая оценка</div><div class="val" id="critTotal">'+critTotal()+'<span>/90</span></div></div>';
  h+='<div class="field"><label>Отзыв</label><textarea id="revBody" maxlength="1500" placeholder="Поделитесь впечатлением (необязательно)">'+(existing?esc(existing.body):'')+'</textarea></div>';
  h+='<button class="pill-btn" style="width:100%;justify-content:center" onclick="submitReview('+jq(t)+')">'+(existing?'Обновить рецензию':'Опубликовать')+'</button>';
  if(existing) h+='<button class="pill-btn ghost danger" style="width:100%;justify-content:center;margin-top:10px" onclick="deleteReview(\''+t.id+'\')">Удалить рецензию</button>';
  if(d && d.reviews && d.reviews.length){
    h+='<div class="section-title">Рецензии ('+d.count+(d.average!=null?' · средняя '+d.average+'/90':'')+')</div>';
    h+=d.reviews.map(function(r){ return '<div class="rev"><div style="display:flex;justify-content:space-between;align-items:center"><div class="author">'+esc(r.author.name)+badges(r.author)+'</div><div class="score">'+r.total+'<span style="font-size:12px;color:var(--muted)">/90</span></div></div>'+(r.body?'<div class="body">'+esc(r.body)+'</div>':'')+'</div>'; }).join('');
  }
  showModal(h);
}
function setCrit(k,n){ critVals[k]=n; document.getElementById('v_'+k).textContent=n;
  document.querySelectorAll('[data-crit="'+k+'"] .d').forEach(function(el,i){ el.classList.toggle('on',i<n); });
  document.getElementById('critTotal').innerHTML=critTotal()+'<span>/90</span>'; haptic('light'); }
function critTotal(){ return (critVals.rarity+critVals.integrity+critVals.depth+critVals.realization+critVals.charisma+critVals.relevance)*3; }
async function submitReview(t){
  const body=Object.assign({track_id:t.id,title:t.title,artist:t.artist,cover:t.cover,body:document.getElementById('revBody').value},critVals);
  try{ await api('/reviews',{method:'POST',body:body}); closeModal(); haptic('medium'); toast('Рецензия сохранена'); }catch(e){ toast('Ошибка'); }
}
async function deleteReview(tid){ try{ await api('/reviews/'+tid,{method:'DELETE'}); closeModal(); haptic('medium'); toast('Удалено'); }catch(e){} }

function admStat(n,l){ return '<div class="adm-stat"><div class="n">'+n+'</div><div class="l">'+l+'</div></div>'; }
async function renderAdmin(c){
  if(!ME || !ME.is_admin){ c.innerHTML=topbar('Админка')+'<div class="empty">Нет доступа</div>'; return; }
  try{
    const s=await api('/admin/stats');
    let h=topbar('Админка')+'<div class="scrollpad">';
    h+='<div class="adm-grid">'+
      admStat(s.users,'Пользователей')+admStat(s.plays24h,'Прослушиваний 24ч')+
      admStat(s.reviews,'Рецензий')+admStat(s.playlists,'Плейлистов')+
      admStat(s.likes,'Лайков')+admStat(s.newUsers7d,'Новых за 7д')+
      admStat(s.verified,'Верифицировано')+admStat(s.authors,'Авторов')+'</div>';
    h+='<div class="section-title">Блок «Выбрано редакцией»</div>'+
      '<div class="adm-card"><div class="toggle" style="border:none;padding:4px 0"><div class="lbl">Показывать блок<small>На главной у всех пользователей</small></div><div class="sw '+(s.editorialEnabled?'on':'')+'" id="edSw" onclick="toggleEditorial()"></div></div></div>';
    h+='<div class="adm-card"><div class="field" style="margin:0 0 10px"><label>Трек: название или исполнитель</label><input id="edTrackId" placeholder="например The Weeknd Blinding Lights"></div>'+
      '<button class="pill-btn" style="width:100%;justify-content:center" onclick="addEditorial()">Найти и добавить</button>'+
      '<div id="edList" style="margin-top:14px"></div></div>';
    h+='<div class="section-title">Пользователи</div>'+
      '<div class="search-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input id="admSearch" placeholder="Имя, @username или ID"></div>'+
      '<div id="admUsers"><div class="spinner"></div></div></div>';
    c.innerHTML=h;
    loadEditorialList();
    loadAdminUsers('');
    const si=document.getElementById('admSearch');
    let t2=null;
    si.addEventListener('input',function(){ clearTimeout(t2); t2=setTimeout(function(){ loadAdminUsers(si.value); },350); });
  }catch(e){ if(e.message!=='unauthorized') c.innerHTML=topbar('Админка')+'<div class="empty">Ошибка загрузки</div>'; }
}
async function toggleEditorial(){
  const sw=document.getElementById('edSw'); const on=!sw.classList.contains('on');
  sw.classList.toggle('on',on); haptic('light');
  try{ await api('/admin/editorial/toggle',{method:'POST',body:{enabled:on}}); }catch(e){}
}
async function addEditorial(){
  const q=(document.getElementById('edTrackId').value||'').trim(); if(!q) return;
  try{ await api('/admin/editorial/add',{method:'POST',body:{query:q}}); document.getElementById('edTrackId').value=''; toast('Добавлено'); haptic('medium'); loadEditorialList(); }
  catch(e){ toast('Трек не найден'); }
}
async function loadEditorialList(){
  try{
    const d=await api('/admin/editorial');
    const box=document.getElementById('edList'); if(!box) return;
    if(!d.items.length){ box.innerHTML='<div style="color:var(--muted2);font-size:13px">Подборка пуста</div>'; return; }
    box.innerHTML=d.items.map(function(t){ return '<div class="track"><img class="cov" src="'+esc(t.cover)+'" alt="">'+
      '<div class="meta"><div class="t">'+esc(t.title)+'</div><div class="a">'+esc(t.artist)+'</div></div>'+
      '<button class="heart" onclick="delEditorial(\''+t.id+'\')"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>'; }).join('');
  }catch(e){}
}
async function delEditorial(id){ try{ await api('/admin/editorial/'+id,{method:'DELETE'}); haptic('light'); loadEditorialList(); }catch(e){} }
async function loadAdminUsers(q){
  try{
    const d=await api('/admin/users?q='+encodeURIComponent(q||''));
    const box=document.getElementById('admUsers'); if(!box) return;
    if(!d.users.length){ box.innerHTML='<div class="empty">Не найдено</div>'; return; }
    box.innerHTML=d.users.map(function(u){ return '<div class="adm-user">'+
      '<img class="ava" src="'+(u.photo_url?esc(u.photo_url):'')+'" onerror="this.style.visibility=\'hidden\'">'+
      '<div class="meta"><div class="t">'+esc(u.first_name||u.username||'User')+badges(u)+'</div><div class="a">'+(u.username?'@'+esc(u.username)+' · ':'')+'ID '+u.tg_id+'</div></div>'+
      '<div class="adm-act">'+
      '<button class="'+(u.verified?'on':'')+'" onclick="admFlag(this,\'verify\','+u.tg_id+','+(u.verified?0:1)+')">Галочка</button>'+
      '<button class="'+(u.is_author?'on':'')+'" onclick="admFlag(this,\'author\','+u.tg_id+','+(u.is_author?0:1)+')">Автор</button>'+
      '<button class="danger '+(u.banned?'on':'')+'" onclick="admFlag(this,\'ban\','+u.tg_id+','+(u.banned?0:1)+')">'+(u.banned?'Разбан':'Бан')+'</button>'+
      '</div></div>'; }).join('');
  }catch(e){}
}
async function admFlag(btn, action, tgId, value){
  haptic('light');
  try{ await api('/admin/'+action,{method:'POST',body:{tg_id:tgId,value:value}}); toast('Готово'); loadAdminUsers(document.getElementById('admSearch')?document.getElementById('admSearch').value:''); }
  catch(e){ toast('Ошибка'); }
}

function showModal(html){ document.getElementById('modalBox').innerHTML=html; document.getElementById('modalBd').classList.add('show'); }
function closeModal(){ document.getElementById('modalBd').classList.remove('show'); }
document.getElementById('modalBd').addEventListener('click',function(e){ if(e.target.id==='modalBd') closeModal(); });
if(tg){ tg.onEvent('backButtonClicked',function(){ if(document.getElementById('modalBd').classList.contains('show')) closeModal(); else if(document.getElementById('full').classList.contains('show')) closeFull(); else back(); }); }

async function init(){
  try{
    const d = await api('/me');
    ME = d.user;
    HAPTICS = ME.haptics !== false;
    applyAccent();
    if(ME.is_admin){ document.getElementById('navAdmin').style.display='flex'; document.getElementById('navAdminM').style.display='flex'; }
    navigate('home');
  }catch(e){
    if(e.message==='unauthorized'){
      document.getElementById('content').innerHTML='<div class="empty" style="padding-top:30vh">Откройте приложение через кнопку в Telegram-боте, чтобы авторизоваться.</div>';
    } else {
      document.getElementById('content').innerHTML='<div class="empty" style="padding-top:30vh">Не удалось подключиться. Попробуйте позже.</div>';
    }
  }
}
init();
</script>
</body>
</html>

__HTML__*/
