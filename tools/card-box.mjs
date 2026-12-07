#!/usr/bin/env node
// Loopback helper for Stream Quality HUD. Binds 127.0.0.1:9791 only.
// 1) Stores the latest confirmed film card per browser under ~/Library/Caches (not iCloud).
//    Playlist URLs, segment URLs and cookies are rejected.
// 2) Matches macOS display refresh rate to playing video cadence via CoreGraphics (session-only)
//    and shows a non-activating on-display OSD notification. Every /display/* route requires
//    strict Host validation, no CORS, extension-only Origin (if present), and a 256-bit per-install
//    token stored at ~/Library/Caches/stream-quality-hud/refresh-token (mode 0600).
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { RefreshMatcher, createSwiftDriver } from './refresh-matcher.mjs';

const PORT = Number(process.env.SQHUD_PORT || 9791);
const TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY = 4096;
const MAX_CARDS = 80;
const BROWSERS = new Set(['chrome', 'safari', 'firefox', 'edge', 'orion']);
const CACHE_DIR = path.join(os.homedir(), 'Library', 'Caches', 'stream-quality-hud');
let file = process.env.SQHUD_CARDS || path.join(CACHE_DIR, 'cards.json');
const TOKEN_FILE = process.env.SQHUD_TOKEN_FILE || path.join(CACHE_DIR, 'refresh-token');
const CONFIG_FILE = process.env.SQHUD_REFRESH_CONFIG || path.join(CACHE_DIR, 'refresh-config.json');

export function ensureToken(tokenPath = TOKEN_FILE) {
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(existing)) return existing;
  } catch (e) {}
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  const tok = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, tok + '\n', { mode: 0o600 });
  try { fs.chmodSync(tokenPath, 0o600); } catch (e) {}
  return tok;
}

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function authorizeDisplayRequest(req, expectedToken, port = PORT) {
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== '127.0.0.1:' + port) return { ok: false, status: 403, error: 'invalid host' };
  if (req.method === 'OPTIONS') return { ok: false, status: 403, error: 'cors disallowed' };
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== '') {
    if (!/^(chrome-extension|safari-web-extension):\/\/[^\s,]+$/i.test(String(origin))) {
      return { ok: false, status: 403, error: 'disallowed origin' };
    }
  }
  if (req.method === 'POST') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) return { ok: false, status: 415, error: 'json required' };
  }
  const provided = req.headers['x-sqhud-token'];
  if (!tokenMatches(String(provided || ''), expectedToken)) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  return { ok: true };
}

function sanitizeDisplayReport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const playerId = typeof input.playerId === 'string' && /^[A-Za-z0-9._:-]{4,80}$/.test(input.playerId) ? input.playerId : '';
  const state = input.state;
  if (!playerId || !['playing', 'paused', 'ended'].includes(state)) return null;
  const browser = BROWSERS.has(input.browser) ? input.browser : '';
  if (!browser) return null;
  const fps = typeof input.fps === 'number' && Number.isFinite(input.fps) && input.fps >= 0 && input.fps <= 240 ? input.fps : 0;
  const area = typeof input.area === 'number' && Number.isFinite(input.area) && input.area >= 0 && input.area <= 1e8 ? input.area : 0;
  let win = null;
  if (input.window && typeof input.window === 'object') {
    const w = input.window;
    const f = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
    win = {
      screenX: f(w.screenX, -32768, 32768),
      screenY: f(w.screenY, -32768, 32768),
      outerWidth: f(w.outerWidth, 0, 16384),
      outerHeight: f(w.outerHeight, 0, 16384),
      screenWidth: f(w.screenWidth, 0, 16384),
      screenHeight: f(w.screenHeight, 0, 16384),
    };
  }
  return {
    playerId,
    browser,
    state,
    fps,
    exactMeta: Boolean(input.exactMeta),
    fullscreen: Boolean(input.fullscreen),
    muted: Boolean(input.muted),
    interacted: Boolean(input.interacted),
    area,
    window: win,
  };
}

function sanitize(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const id = typeof input.id === 'string' ? input.id : '';
  const slash = id.indexOf('/');
  if (slash < 1 || id.length > 220 || id.includes('..')) return null;
  const host = id.slice(0, slash);
  if (host !== host.toLowerCase() || !/^[a-z0-9.-]+$/.test(host) || !/^[\w./~:@%+-]*$/.test(id.slice(slash + 1))) return null;
  if (!BROWSERS.has(input.browser)) return null;
  if (typeof input.at !== 'number' || !(input.at > 0) || now - input.at > TTL || input.at > now + 60000) return null;
  const t = input.top;
  if (!t || typeof t !== 'object') return null;
  const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!num(t.w, 1, 8000) || !num(t.h, 1, 8000) || !num(t.bps, 0, 1e9) || !num(t.fps, 0, 240)) return null;
  if (typeof t.tag !== 'string' || t.tag.length < 2 || t.tag.length > 12) return null;
  if (typeof t.codec !== 'string' || t.codec.length > 40) return null;
  if (typeof t.hdr !== 'boolean' || typeof t.includesSound !== 'boolean') return null;
  if (input.timing !== 'even' && input.timing !== 'uneven' && input.timing !== 'unknown') return null;
  if (typeof input.altered !== 'boolean' || typeof input.screenHdr !== 'boolean') return null;
  let page = '';
  if (input.page) {
    if (typeof input.page !== 'string' || input.page.length > 300 || !/^https?:\/\/[^\s?#]+$/.test(input.page)) return null;
    page = input.page;
  }
  if (/[.]m3u8|[.]mpd|[.]m4s|cookie|authorization/i.test(id + ' ' + page + ' ' + t.codec + ' ' + t.tag)) return null;
  return {
    v: 1, id, page, browser: input.browser, at: input.at, screenHdr: input.screenHdr,
    top: { w: t.w, h: t.h, tag: t.tag, codec: t.codec, bps: t.bps, includesSound: t.includesSound, hdr: t.hdr, fps: t.fps },
    timing: input.timing, altered: input.altered,
  };
}

function load(now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw) ? raw.map((c) => sanitize(c, now)).filter(Boolean).slice(-MAX_CARDS) : [];
  } catch (e) { return []; }
}

function save(cards) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cards.slice(-MAX_CARDS)));
  fs.renameSync(tmp, file);
}

function putCard(input, now = Date.now()) {
  const card = sanitize(input, now);
  if (!card) return { status: 400, body: { ok: false } };
  const rest = load(now).filter((c) => !(c.id === card.id && c.browser === card.browser));
  rest.push(card);
  save(rest);
  return { status: 200, body: { ok: true } };
}

function getCards(id, now = Date.now()) {
  if (typeof id !== 'string' || id.length > 220) return { status: 200, body: { cards: [] } };
  return { status: 200, body: { cards: load(now).filter((c) => c.id === id) } };
}

function sample(over = {}) {
  return {
    v: 1, id: 'hulu.com/watch/0c32cedb-9657-48e2-9111-3ffda10df276', page: 'https://www.hulu.com/watch/0c32cedb-9657-48e2-9111-3ffda10df276',
    browser: 'chrome', at: Date.now(), screenHdr: false,
    top: { w: 1280, h: 720, tag: '720p', codec: 'H.264', bps: 6400000, includesSound: false, hdr: false, fps: 24 },
    timing: 'uneven', altered: true, manifest: 'https://example.com/master.m3u8', ...over,
  };
}

function check() {
  const now = Date.now();
  const kept = sanitize(sample(), now);
  assert.equal(kept.browser, 'chrome');
  assert.equal('manifest' in kept, false);
  assert.equal(sanitize(sample({ page: 'https://www.hulu.com/playlist.m3u8' }), now), null);
  assert.equal(sanitize(sample({ id: 'hulu.com/watch/file.mpd' }), now), null);
  assert.equal(sanitize(sample({ at: now - TTL - 1000 }), now), null);
  assert.equal(sanitize(sample({ browser: 'curl' }), now), null);
  assert.equal(sanitize(sample({ top: { ...sample().top, bps: 1e12 } }), now), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqhud-cards-'));
  file = path.join(dir, 'cards.json');
  assert.equal(putCard(sample(), now).status, 200);
  assert.equal(putCard(sample({ browser: 'safari', top: { ...sample().top, bps: 2500000, includesSound: true } }), now).status, 200);
  assert.equal(putCard({ ...sample(), url: 'https://cdn.example/seg.m4s' }, now).status, 200);
  const mine = getCards(sample().id, now).body.cards;
  assert.equal(mine.length, 2);
  assert.equal(JSON.stringify(mine).includes('m3u8'), false);
  assert.equal(JSON.stringify(mine).includes('m4s'), false);
  assert.equal(getCards('other.example/watch/1', now).body.cards.length, 0);
  assert.equal(putCard(sample({ at: now - TTL - 5000 }), now).status, 400);

  // Verify /display/* security gate
  const tok = 'a'.repeat(64);
  assert.equal(authorizeDisplayRequest({ method: 'POST', headers: { host: 'evil.com:9791', 'content-type': 'application/json', 'x-sqhud-token': tok } }, tok).ok, false);
  assert.equal(authorizeDisplayRequest({ method: 'OPTIONS', headers: { host: '127.0.0.1:9791', origin: 'https://evil.com' } }, tok).ok, false);
  assert.equal(authorizeDisplayRequest({ method: 'POST', headers: { host: '127.0.0.1:9791', origin: 'https://evil.com', 'content-type': 'application/json', 'x-sqhud-token': tok } }, tok).ok, false);
  assert.equal(authorizeDisplayRequest({ method: 'POST', headers: { host: '127.0.0.1:9791', origin: 'chrome-extension://abc', 'content-type': 'application/json', 'x-sqhud-token': 'wrong' } }, tok).ok, false);
  assert.equal(authorizeDisplayRequest({ method: 'POST', headers: { host: '127.0.0.1:9791', origin: 'chrome-extension://abc', 'content-type': 'application/json', 'x-sqhud-token': tok } }, tok).ok, true);
  assert.equal(authorizeDisplayRequest({ method: 'POST', headers: { host: '127.0.0.1:9791', origin: 'safari-web-extension://xyz', 'content-type': 'application/json', 'x-sqhud-token': tok } }, tok).ok, true);
  assert.equal(authorizeDisplayRequest({ method: 'GET', headers: { host: '127.0.0.1:9791', 'x-sqhud-token': tok } }, tok).ok, true);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('card box checks passed');
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (/^[\w.+-]+:\/\/[^\s,]+$/.test(origin) && origin.length < 200) res.setHeader('Access-Control-Allow-Origin', origin);
  else res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function send(req, res, status, body, withCors = true) {
  if (withCors) cors(req, res);
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too big'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createServer({ matcher, token, port = PORT } = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    // Authenticated display refresh-rate endpoints: NO CORS headers ever.
    if (url.pathname.startsWith('/display/')) {
      const auth = authorizeDisplayRequest(req, token, port);
      if (!auth.ok) {
        send(req, res, auth.status, { ok: false, error: auth.error }, false);
        return;
      }
      try {
        if (req.method === 'GET' && url.pathname === '/display/status') {
          const out = await matcher.status({ playerId: url.searchParams.get('playerId') || '' });
          send(req, res, 200, out, false);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/display/report') {
          let raw = null;
          try { raw = JSON.parse(await readBody(req)); } catch (e) { send(req, res, 400, { ok: false, error: 'bad json' }, false); return; }
          const report = sanitizeDisplayReport(raw);
          if (!report) { send(req, res, 400, { ok: false, error: 'invalid report' }, false); return; }
          const out = await matcher.report(report);
          send(req, res, out.ok ? 200 : 400, out, false);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/display/config') {
          let raw = null;
          try { raw = JSON.parse(await readBody(req)); } catch (e) { send(req, res, 400, { ok: false, error: 'bad json' }, false); return; }
          const out = await matcher.setConfig(raw || {});
          send(req, res, 200, out, false);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/display/restore') {
          const out = await matcher.restoreAll('Restored manually');
          send(req, res, 200, out, false);
          return;
        }
      } catch (e) {
        send(req, res, 500, { ok: false, error: 'internal error' }, false);
        return;
      }
      send(req, res, 404, { ok: false }, false);
      return;
    }

    if (req.method === 'OPTIONS') {
      cors(req, res);
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      if (req.method === 'GET' && url.pathname === '/cards') {
        const out = getCards(url.searchParams.get('id') || '');
        send(req, res, out.status, out.body);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/cards') {
        let input = null;
        try { input = JSON.parse(await readBody(req)); } catch (e) { send(req, res, 400, { ok: false }); return; }
        const out = putCard(input);
        send(req, res, out.status, out.body);
        return;
      }
    } catch (e) {
      send(req, res, 400, { ok: false });
      return;
    }
    send(req, res, 404, { ok: false });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  if (process.argv.includes('--check')) {
    check();
  } else {
    const token = ensureToken(TOKEN_FILE);
    const driver = createSwiftDriver(process.env.SQHUD_DISPLAY_BIN);
    const matcher = new RefreshMatcher({
      driver,
      configPath: CONFIG_FILE,
      log: (msg) => console.log('[refresh] ' + msg),
    });
    const server = createServer({ matcher, token, port: PORT });
    const sweepTimer = setInterval(() => { matcher.sweep().catch(() => {}); }, 1000);
    sweepTimer.unref();

    let shuttingDown = false;
    async function shutdown() {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(sweepTimer);
      try { await matcher.restoreAll('Service stopped'); } catch (e) {}
      try { driver.shutdownToasts(); } catch (e) {}
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    }
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    server.listen(PORT, '127.0.0.1', () => {
      console.log('stream-quality-hud helper on http://127.0.0.1:' + PORT + ' (cards + display refresh)');
    });
  }
}
