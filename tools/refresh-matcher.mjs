// Automatic macOS display refresh-rate matcher for Stream Quality HUD.
// Pure state machine with injectable driver/clock so unit tests run deterministically
// without touching live displays.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  CONFIRM_MS: 3000,
  HEARTBEAT_TTL_MS: 15000,
  PAUSE_GRACE_MS: 45000,
  END_GRACE_MS: 8000,
  SWITCH_COOLDOWN_MS: 4000,
  EXTERNAL_NOTIFY_DELAY_SEC: 2.2,
  BUILTIN_NOTIFY_DELAY_SEC: 0.15,
  NOTIFY_DURATION_SEC: 4.2,
};

const STANDARD_FAMILIES = [
  { family: 24, exact: 24, frac: 24000 / 1001, split: 23.988, kind: 'film' },
  { family: 25, exact: 25, frac: null, split: null, kind: 'PAL video' },
  { family: 30, exact: 30, frac: 30000 / 1001, split: 29.985, kind: 'video' },
  { family: 48, exact: 48, frac: 48000 / 1001, split: 47.976, kind: 'HFR film' },
  { family: 50, exact: 50, frac: null, split: null, kind: 'PAL HFR' },
  { family: 60, exact: 60, frac: 60000 / 1001, split: 59.97, kind: 'HFR video' },
];

const BROWSER_OWNERS = {
  chrome: ['Google Chrome', 'Google Chrome Canary', 'Chromium', 'Brave Browser', 'Arc'],
  safari: ['Safari', 'Safari Technology Preview'],
  orion: ['Orion'],
  edge: ['Microsoft Edge'],
  firefox: ['Firefox'],
};

const BROWSER_LABELS = {
  chrome: 'Chrome',
  safari: 'Safari',
  orion: 'Orion',
  edge: 'Edge',
  firefox: 'Firefox',
};

export function formatHz(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return '';
  if (Math.abs(hz - Math.round(hz)) < 0.015) return String(Math.round(hz));
  return hz.toFixed(2).replace(/0$/, '');
}

export function formatFps(fps) {
  if (!Number.isFinite(fps) || fps <= 0) return '';
  if (Math.abs(fps - 24000 / 1001) < 0.005) return '23.976';
  if (Math.abs(fps - 30000 / 1001) < 0.005) return '29.97';
  if (Math.abs(fps - 60000 / 1001) < 0.01) return '59.94';
  if (Math.abs(fps - Math.round(fps)) < 0.015) return String(Math.round(fps));
  return (Math.round(fps * 100) / 100).toString();
}

export function shortDisplayName(name, builtin) {
  if (builtin) return 'MacBook Display';
  const s = String(name || 'Display').trim();
  if (/^LG TV\b/i.test(s)) return 'LG TV';
  return s.length > 22 ? s.slice(0, 22).trim() : s;
}

// Classify a detected video frame rate into a standard cinema/TV cadence family.
// Returns null for unknown/VFR rates so we never switch on ambiguous input.
export function classifyFps(fps, exactMeta = false) {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 20 || fps > 125) return null;
  let best = null;
  let bestErr = Infinity;
  for (const f of STANDARD_FAMILIES) {
    const errExact = Math.abs(fps - f.exact) / f.exact;
    const errFrac = f.frac ? Math.abs(fps - f.frac) / f.frac : Infinity;
    const err = Math.min(errExact, errFrac);
    if (err < bestErr) {
      bestErr = err;
      best = f;
    }
  }
  // ±1.5% separates 24 vs 25 (4.17% apart) cleanly while tolerating slight rVFC clock noise.
  if (!best || bestErr > 0.015) return null;

  let fractional = null;
  let nominal = best.exact;
  if (best.frac && exactMeta) {
    fractional = fps < best.split;
    nominal = fractional ? best.frac : best.exact;
  } else if (!best.frac) {
    fractional = false;
    nominal = best.exact;
  } else {
    // Without high-confidence fractional metadata, keep exact family nominal (24/30/60)
    // and mark fractional unknown so we don't guess 47.95 vs 48 on ProMotion.
    fractional = null;
    nominal = best.exact;
  }

  return {
    family: best.family,
    nominal,
    fractional,
    kind: best.kind,
    label: formatFps(exactMeta ? nominal : best.exact) + ' fps',
  };
}

// Check how evenly a display refresh rate plays a video FPS.
// Returns { even, exact, multiple, relErr } or null if not an integer multiple.
export function cadenceFit(modeHz, targetFps) {
  if (!(modeHz > 0) || !(targetFps > 0)) return null;
  const k = modeHz / targetFps;
  if (k < 0.995) return null;
  const mult = Math.round(k);
  if (mult < 1) return null;
  const effectiveFps = modeHz / mult;
  const relErr = Math.abs(effectiveFps - targetFps) / targetFps;
  if (relErr > 0.0022) return null; // >0.22% is not even cadence (23.976 on 24 is 0.10%)
  return {
    even: true,
    exact: relErr < 0.0005, // <0.05% (true fractional match or true integer match)
    multiple: mult,
    relErr,
  };
}

// Pick the optimal display mode for a classified video cadence on a given display.
// Returns { action: 'keep' | 'switch', targetMode, reason }
export function pickBestMode(display, cls, opts = {}) {
  const cur = display && display.current;
  const modes = Array.isArray(display && display.modes) ? display.modes : [];
  if (!cur || !cls || !modes.length) {
    return { action: 'keep', targetMode: cur || null, reason: 'no display modes available' };
  }

  const isProMotion = Boolean(display.builtin && (cur.refreshRate >= 119.5 || opts.proMotionBaseline));
  const strictProMotion = Boolean(opts.strictFractionalProMotion);

  // Rule 1: On Apple Silicon Built-in ProMotion (120 Hz), keep ProMotion by default for
  // 24/30/48/60 families (ProMotion handles adaptive cadence; 120 divides 24, 30, 60 evenly).
  // Exception: 25/50 fps cannot divide 120 or ProMotion's 240 Hz clock -> switch to 50 Hz.
  // Optional strictFractionalProMotion switches confirmed 23.976 -> 47.95 and 29.97/59.94 -> 59.94.
  if (isProMotion) {
    if (cls.family === 25 || cls.family === 50) {
      const m50 = modes.find((m) => Math.abs(m.refreshRate - 50) < 0.12);
      if (m50 && m50.modeId !== cur.modeId) {
        return { action: 'switch', targetMode: m50, reason: '50 Hz matches ' + cls.family + ' fps (ProMotion 120 Hz is uneven)' };
      }
      return { action: 'keep', targetMode: cur, reason: m50 ? 'already at 50 Hz' : 'no 50 Hz mode available' };
    }
    if (strictProMotion && cls.fractional === true) {
      const want = cls.family === 24 ? 47.95 : (cls.family === 30 || cls.family === 60) ? 59.94 : 0;
      if (want) {
        const mFrac = modes.find((m) => Math.abs(m.refreshRate - want) < 0.12);
        if (mFrac && mFrac.modeId !== cur.modeId) {
          return { action: 'switch', targetMode: mFrac, reason: formatHz(mFrac.refreshRate) + ' Hz exact fractional match' };
        }
        if (mFrac) return { action: 'keep', targetMode: cur, reason: 'already at ' + formatHz(mFrac.refreshRate) + ' Hz' };
      }
    }
    if (cur.refreshRate < 119.5) {
      const m120 = modes.find((m) => m.refreshRate >= 119.5);
      if (m120) {
        return { action: 'switch', targetMode: m120, reason: 'ProMotion 120 Hz for ' + cls.label };
      }
    }
    return { action: 'keep', targetMode: cur, reason: 'ProMotion 120 Hz kept for ' + cls.label };
  }

  // Rule 2: Fixed-rate display (e.g. LG TV SSCR2 at 4K 24/25/30/50/60 Hz, or Built-in in fixed mode).
  // Evaluate all modes that give even cadence.
  const targetFps = cls.nominal;
  const fits = [];
  for (const m of modes) {
    const f = cadenceFit(m.refreshRate, targetFps);
    if (f) fits.push({ mode: m, fit: f });
  }
  if (!fits.length) {
    return { action: 'keep', targetMode: cur, reason: 'no even-cadence mode for ' + cls.label };
  }

  // Prefer exact fractional match when source is confirmed fractional and a fractional mode exists;
  // otherwise prefer highest even-cadence multiple (e.g. 50 Hz over 25 Hz, 60 Hz over 30 Hz).
  const hasExact = cls.fractional !== null && fits.some((x) => x.fit.exact);
  const pool = hasExact ? fits.filter((x) => x.fit.exact) : fits;

  // If current mode is ALREADY an even cadence fit (and isn't beaten by an exact fractional mode),
  // keep it — avoids pointless switching (e.g., 30 Hz -> 60 Hz for 30 fps adds no cadence benefit).
  const curFit = cadenceFit(cur.refreshRate, targetFps);
  if (curFit && (!hasExact || curFit.exact)) {
    return {
      action: 'keep',
      targetMode: cur,
      reason: 'already even cadence (' + formatHz(cur.refreshRate) + ' Hz, ' + curFit.multiple + '×)',
    };
  }

  // Otherwise pick the highest refresh rate in the winning accuracy pool.
  pool.sort((a, b) => b.mode.refreshRate - a.mode.refreshRate);
  const best = pool[0];
  if (best.mode.modeId === cur.modeId) {
    return { action: 'keep', targetMode: cur, reason: 'already at optimal mode' };
  }
  const multNote = best.fit.multiple > 1 ? ' (' + best.fit.multiple + '×)' : '';
  return {
    action: 'switch',
    targetMode: best.mode,
    reason: formatHz(best.mode.refreshRate) + ' Hz' + multNote + ' for ' + cls.label,
  };
}

function overlapArea(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

// Resolve which macOS CGDirectDisplayID hosts the reporting browser window.
// Uses greatest logical window overlap first, then unique screen-size match, then CGWindowList.
// Returns null if mapping is ambiguous (never switches the wrong display).
export function resolveDisplay(report, inspectData) {
  const displays = (inspectData && inspectData.displays) || [];
  if (!displays.length) return null;
  if (displays.length === 1) return displays[0];

  const win = report && report.window;
  const hasRect = win
    && Number.isFinite(win.screenX) && Number.isFinite(win.screenY)
    && Number.isFinite(win.outerWidth) && win.outerWidth > 0
    && Number.isFinite(win.outerHeight) && win.outerHeight > 0;

  if (hasRect) {
    const rect = { x: win.screenX, y: win.screenY, w: win.outerWidth, h: win.outerHeight };
    const scored = displays
      .map((d) => ({ d, area: overlapArea(rect, d.bounds) }))
      .filter((x) => x.area > 0)
      .sort((a, b) => b.area - a.area);

    if (scored.length) {
      const top = scored[0];
      const tied = scored.length > 1 && scored[1].area >= top.area * 0.9;
      if (!tied) {
        // Cross-check reported screen.width/height when present to catch browser coordinate clamping.
        const sw = win.screenWidth, sh = win.screenHeight;
        const sizeOk = !(sw > 0 && sh > 0)
          || (Math.abs(top.d.bounds.w - sw) <= 4 && Math.abs(top.d.bounds.h - sh) <= 4);
        if (sizeOk) return top.d;
      }
    }
  }

  // Fallback 1: Unique logical screen size match (e.g. 3840x2160 vs 2056x1329).
  if (win && Number.isFinite(win.screenWidth) && Number.isFinite(win.screenHeight) && win.screenWidth > 0 && win.screenHeight > 0) {
    const matches = displays.filter(
      (d) => Math.abs(d.bounds.w - win.screenWidth) <= 4 && Math.abs(d.bounds.h - win.screenHeight) <= 4
    );
    if (matches.length === 1) return matches[0];
  }

  // Fallback 2: macOS CGWindowList visible windows for this browser.
  const owners = BROWSER_OWNERS[report && report.browser] || [];
  const cgWins = ((inspectData && inspectData.windows) || []).filter((w) => owners.includes(w.owner));
  if (cgWins.length) {
    const byDisplay = new Map();
    for (const w of cgWins) {
      let bestD = null, bestA = 0;
      for (const d of displays) {
        const a = overlapArea(w, d.bounds);
        if (a > bestA) { bestA = a; bestD = d; }
      }
      if (bestD) {
        const prev = byDisplay.get(bestD.id);
        if (!prev || w.zIndex < prev.zIndex) byDisplay.set(bestD.id, { d: bestD, zIndex: w.zIndex, w });
      }
    }
    if (byDisplay.size === 1) return [...byDisplay.values()][0].d;
    // If browser reported fullscreen, prefer a window that fills its display.
    if (report && report.fullscreen) {
      const full = [...byDisplay.values()].filter(
        ({ d, w }) => w.w >= d.bounds.w * 0.95 && w.h >= d.bounds.h * 0.9
      );
      if (full.length === 1) return full[0].d;
    }
  }

  return null;
}

function candidatePriority(c) {
  return (c.fullscreen ? 1e9 : 0) + (c.interacted ? 1e7 : 0) + (!c.muted ? 1e6 : 0) + Math.min(c.area || 0, 9e5);
}

// Create the default macOS Swift CLI driver.
export function createSwiftDriver(binaryPath) {
  const bin = binaryPath || path.join(os.homedir(), 'Library', 'Caches', 'stream-quality-hud', 'display-refresh');
  const activeToasts = new Map(); // displayId -> ChildProcess

  function runJson(args, timeout = 5000) {
    return new Promise((resolve, reject) => {
      execFile(bin, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout.trim());
            resolve(parsed);
            return;
          } catch (e) {}
        }
        reject(err || new Error(stderr || 'display-refresh failed'));
      });
    });
  }

  return {
    binaryPath: bin,
    inspect: () => runJson(['inspect'], 4000),
    setMode: (displayId, modeId) => runJson(['set', '--display', String(displayId), '--mode', String(modeId)], 8000),
    notify: ({ displayId, title, subtitle, accent = 'match', delay = 0, duration = DEFAULTS.NOTIFY_DURATION_SEC }) => {
      try {
        const prev = activeToasts.get(displayId);
        if (prev && !prev.killed) {
          try { prev.kill('SIGTERM'); } catch (e) {}
        }
        const child = spawn(bin, [
          'notify',
          '--display', String(displayId),
          '--title', title,
          '--subtitle', subtitle,
          '--accent', accent,
          '--delay', String(delay),
          '--duration', String(duration),
        ], { stdio: 'ignore', detached: false });
        activeToasts.set(displayId, child);
        child.once('exit', () => {
          if (activeToasts.get(displayId) === child) activeToasts.delete(displayId);
        });
      } catch (e) {}
    },
    shutdownToasts: () => {
      for (const child of activeToasts.values()) {
        try { child.kill('SIGTERM'); } catch (e) {}
      }
      activeToasts.clear();
    },
  };
}

export class RefreshMatcher {
  constructor({ driver, configPath, now = () => Date.now(), timings = {}, log = () => {} } = {}) {
    this.driver = driver;
    this.configPath = configPath || null;
    this.now = now;
    this.t = { ...DEFAULTS, ...timings };
    this.log = log;
    this.config = this._loadConfig();
    this.displays = new Map(); // displayId -> per-display state
    this.playerDisplay = new Map(); // playerId -> displayId
    this.lastInspect = null;
    this.lastInspectAt = 0;
    this.busy = Promise.resolve();
  }

  _loadConfig() {
    const base = { enabled: true, strictFractionalProMotion: false, externalNotifyDelaySec: this.t.EXTERNAL_NOTIFY_DELAY_SEC };
    if (!this.configPath) return base;
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
        strictFractionalProMotion: typeof raw.strictFractionalProMotion === 'boolean' ? raw.strictFractionalProMotion : base.strictFractionalProMotion,
        externalNotifyDelaySec: Number.isFinite(raw.externalNotifyDelaySec) && raw.externalNotifyDelaySec >= 0 && raw.externalNotifyDelaySec <= 6 ? raw.externalNotifyDelaySec : base.externalNotifyDelaySec,
      };
    } catch (e) {
      return base;
    }
  }

  _saveConfig() {
    if (!this.configPath) return;
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      const tmp = this.configPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2));
      fs.renameSync(tmp, this.configPath);
    } catch (e) {}
  }

  _stateFor(displayId, displayInfo) {
    let s = this.displays.get(displayId);
    if (!s) {
      s = {
        displayId,
        displayName: displayInfo ? displayInfo.name : 'Display ' + displayId,
        builtin: displayInfo ? Boolean(displayInfo.builtin) : false,
        originalMode: null, // captured before daemon's first switch
        lastApplied: null, // mode daemon switched to
        lastSwitchAt: 0,
        ownerId: null,
        candidates: new Map(),
        lastEvent: null,
        edrWarning: '',
      };
      this.displays.set(displayId, s);
    } else if (displayInfo) {
      s.displayName = displayInfo.name;
      s.builtin = Boolean(displayInfo.builtin);
    }
    return s;
  }

  async _inspect(force = false) {
    const ts = this.now();
    if (!force && this.lastInspect && ts - this.lastInspectAt < 1500) return this.lastInspect;
    const data = await this.driver.inspect();
    if (data && data.ok) {
      this.lastInspect = data;
      this.lastInspectAt = this.now();
      return data;
    }
    return null;
  }

  _enqueue(fn) {
    const next = this.busy.then(fn, fn);
    this.busy = next.catch(() => {});
    return next;
  }

  report(input) {
    return this._enqueue(() => this._handleReport(input));
  }

  sweep() {
    return this._enqueue(() => this._handleSweep());
  }

  setConfig(patch) {
    return this._enqueue(() => this._handleSetConfig(patch));
  }

  restoreAll(reason = 'Restored manually') {
    return this._enqueue(() => this._handleRestoreAll(reason));
  }

  status(query = {}) {
    return this._enqueue(() => this._handleStatus(query));
  }

  async _handleSetConfig(patch) {
    if (patch && typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    if (patch && typeof patch.strictFractionalProMotion === 'boolean') this.config.strictFractionalProMotion = patch.strictFractionalProMotion;
    if (patch && Number.isFinite(patch.externalNotifyDelaySec) && patch.externalNotifyDelaySec >= 0 && patch.externalNotifyDelaySec <= 6) {
      this.config.externalNotifyDelaySec = patch.externalNotifyDelaySec;
    }
    this._saveConfig();
    if (!this.config.enabled) {
      await this._handleRestoreAll('Auto refresh paused');
    }
    return { ok: true, config: { ...this.config } };
  }

  async _handleRestoreAll(reason) {
    const inspect = await this._inspect(true);
    const restored = [];
    for (const st of this.displays.values()) {
      const r = await this._restoreDisplay(st, inspect, reason);
      if (r && r.changed) restored.push(r);
    }
    return { ok: true, restored, config: { ...this.config } };
  }

  async _handleStatus(query) {
    const inspect = await this._inspect(false).catch(() => null);
    let matchedDisplay = null;
    if (query && query.playerId && this.playerDisplay.has(query.playerId)) {
      const id = this.playerDisplay.get(query.playerId);
      matchedDisplay = inspect && inspect.displays ? inspect.displays.find((d) => d.id === id) : null;
    } else if (query && query.window && inspect) {
      matchedDisplay = resolveDisplay(query, inspect);
    }
    const items = [];
    for (const d of (inspect && inspect.displays) || []) {
      const st = this.displays.get(d.id);
      items.push({
        id: d.id,
        name: d.name,
        shortName: shortDisplayName(d.name, d.builtin),
        builtin: d.builtin,
        currentHz: d.current.refreshRate,
        edr: d.edr,
        managed: Boolean(st && st.lastApplied),
        originalHz: st && st.originalMode ? st.originalMode.refreshRate : null,
        appliedHz: st && st.lastApplied ? st.lastApplied.refreshRate : null,
        matchedFps: st && st.lastApplied ? st.lastApplied.fpsLabel : null,
        lastEvent: st ? st.lastEvent : null,
        edrWarning: st ? st.edrWarning : '',
      });
    }
    return {
      ok: true,
      config: { ...this.config },
      display: matchedDisplay ? items.find((x) => x.id === matchedDisplay.id) || null : null,
      displays: items,
    };
  }

  async _handleReport(input) {
    const ts = this.now();
    if (!input || typeof input !== 'object') return { ok: false, error: 'invalid payload' };
    const playerId = typeof input.playerId === 'string' && input.playerId.length >= 4 && input.playerId.length <= 80 ? input.playerId : '';
    const state = input.state;
    if (!playerId || !['playing', 'paused', 'ended'].includes(state)) {
      return { ok: false, error: 'invalid playerId or state' };
    }
    const browser = typeof input.browser === 'string' ? input.browser : 'unknown';
    const inspect = await this._inspect(false);
    if (!inspect) return { ok: false, error: 'display inspection failed' };

    let display = resolveDisplay(input, inspect);
    const prevDisplayId = this.playerDisplay.get(playerId);

    // If ended/paused couldn't resolve window (e.g., pagehide), fall back to previous display for this player.
    if (!display && prevDisplayId != null) {
      display = inspect.displays.find((d) => d.id === prevDisplayId) || null;
    }
    if (!display) {
      return { ok: true, action: 'skip', reason: 'display ambiguous or unknown', config: { ...this.config } };
    }

    // If this player moved from another display (e.g. dragged browser window from MacBook to LG TV),
    // clean it out of the old display so the old display can restore.
    if (prevDisplayId != null && prevDisplayId !== display.id) {
      const oldSt = this.displays.get(prevDisplayId);
      if (oldSt) {
        oldSt.candidates.delete(playerId);
        if (oldSt.ownerId === playerId) {
          oldSt.ownerId = null;
          oldSt.endedAt = ts;
        }
      }
    }
    this.playerDisplay.set(playerId, display.id);

    const st = this._stateFor(display.id, display);
    const prevCand = st.candidates.get(playerId);
    const fps = typeof input.fps === 'number' && Number.isFinite(input.fps) ? input.fps : 0;
    const exactMeta = Boolean(input.exactMeta);
    const cls = fps > 0 ? classifyFps(fps, exactMeta) : null;

    if (state === 'ended') {
      st.candidates.delete(playerId);
      this.playerDisplay.delete(playerId);
      if (st.ownerId === playerId) {
        st.ownerId = null;
        st.endedAt = ts;
        st.pausedAt = 0;
      }
      const next = await this._evaluateDisplay(st, display, inspect, ts);
      return { ok: true, ...next, config: { ...this.config } };
    }

    const sameFamily = prevCand && prevCand.cls && cls && prevCand.cls.family === cls.family && prevCand.state === 'playing';
    const cand = {
      playerId,
      browser,
      fps,
      exactMeta,
      cls,
      state,
      fullscreen: Boolean(input.fullscreen),
      muted: Boolean(input.muted),
      interacted: Boolean(input.interacted),
      area: Number.isFinite(input.area) ? Math.max(0, input.area) : 0,
      firstStableAt: state === 'playing' && cls ? (sameFamily ? prevCand.firstStableAt : ts) : 0,
      lastHeartbeatAt: ts,
      pausedAt: state === 'paused' ? (prevCand && prevCand.state === 'paused' ? prevCand.pausedAt : ts) : 0,
    };
    st.candidates.set(playerId, cand);

    const next = await this._evaluateDisplay(st, display, inspect, ts);
    return { ok: true, ...next, config: { ...this.config } };
  }

  async _handleSweep() {
    if (!this.displays.size) return;
    const ts = this.now();
    let inspect = null;
    for (const st of this.displays.values()) {
      // Expire dead playing heartbeats (distinct from paused grace).
      for (const [pid, cand] of st.candidates.entries()) {
        if (cand.state === 'playing' && ts - cand.lastHeartbeatAt > this.t.HEARTBEAT_TTL_MS) {
          st.candidates.delete(pid);
          this.playerDisplay.delete(pid);
          if (st.ownerId === pid) {
            st.ownerId = null;
            st.endedAt = ts;
          }
        } else if (cand.state === 'paused' && ts - cand.pausedAt > this.t.PAUSE_GRACE_MS) {
          st.candidates.delete(pid);
          this.playerDisplay.delete(pid);
          if (st.ownerId === pid) {
            st.ownerId = null;
            st.endedAt = 0;
            st.restoreReason = 'Paused · restored previous rate';
            st.restoreNow = true;
          }
        }
      }

      const needsWork = st.restoreNow
        || (st.lastApplied && !st.ownerId && st.endedAt && ts - st.endedAt >= this.t.END_GRACE_MS)
        || (st.candidates.size > 0);
      if (!needsWork) continue;

      if (!inspect) inspect = await this._inspect(true);
      if (!inspect) return;
      const display = inspect.displays.find((d) => d.id === st.displayId);
      if (!display) {
        // Display was unplugged: drop stale state.
        st.originalMode = null;
        st.lastApplied = null;
        st.ownerId = null;
        st.candidates.clear();
        continue;
      }
      await this._evaluateDisplay(st, display, inspect, ts);
    }
  }

  _pickOwner(st, ts) {
    const playing = [];
    const paused = [];
    for (const c of st.candidates.values()) {
      if (c.state === 'playing' && c.cls) playing.push(c);
      else if (c.state === 'paused') paused.push(c);
    }

    const current = st.ownerId ? st.candidates.get(st.ownerId) : null;
    if (playing.length) {
      playing.sort((a, b) => candidatePriority(b) - candidatePriority(a));
      const top = playing[0];
      if (!current || current.state !== 'playing') {
        st.ownerId = top.playerId;
        st.endedAt = 0;
        st.restoreNow = false;
        return top;
      }
      if (top.playerId === current.playerId) return current;
      // Stickiness: only switch owner if challenger is fullscreen (and current isn't)
      // or challenger has >2x priority and has already been stable for CONFIRM_MS.
      const challengerStable = top.firstStableAt > 0 && ts - top.firstStableAt >= this.t.CONFIRM_MS;
      if ((top.fullscreen && !current.fullscreen) || (challengerStable && candidatePriority(top) > candidatePriority(current) * 2)) {
        st.ownerId = top.playerId;
        return top;
      }
      return current;
    }

    // Nobody is actively playing; if current owner is paused within PAUSE_GRACE_MS, keep holding lease.
    if (current && current.state === 'paused') return current;
    if (paused.length) {
      paused.sort((a, b) => candidatePriority(b) - candidatePriority(a));
      st.ownerId = paused[0].playerId;
      return paused[0];
    }

    if (st.ownerId) {
      st.ownerId = null;
      if (!st.endedAt) st.endedAt = ts;
    }
    return null;
  }

  async _evaluateDisplay(st, display, inspect, ts) {
    const owner = this._pickOwner(st, ts);

    if (!this.config.enabled) {
      return { action: 'disabled', displayId: display.id, displayName: display.name, currentHz: display.current.refreshRate };
    }

    // Immediate restore triggered by pause-grace expiry.
    if (st.restoreNow && !owner) {
      st.restoreNow = false;
      const reason = st.restoreReason || 'Paused · restored previous rate';
      st.restoreReason = '';
      const r = await this._restoreDisplay(st, inspect, reason);
      return { action: r && r.changed ? 'restored' : 'idle', displayId: display.id, displayName: display.name, currentHz: r && r.after ? r.after.refreshRate : display.current.refreshRate };
    }

    // No active or paused player: check if end-grace has elapsed to restore original mode.
    if (!owner) {
      if (st.lastApplied && st.endedAt && ts - st.endedAt >= this.t.END_GRACE_MS) {
        st.endedAt = 0;
        const r = await this._restoreDisplay(st, inspect, 'Playback ended');
        return { action: r && r.changed ? 'restored' : 'idle', displayId: display.id, displayName: display.name, currentHz: r && r.after ? r.after.refreshRate : display.current.refreshRate };
      }
      return { action: 'idle', displayId: display.id, displayName: display.name, currentHz: display.current.refreshRate };
    }

    // Paused within grace window: hold current rate without flapping.
    if (owner.state === 'paused') {
      return { action: 'hold', reason: 'paused grace', displayId: display.id, displayName: display.name, currentHz: display.current.refreshRate };
    }

    // Actively playing: wait for stability confirmation before touching display mode.
    if (!owner.cls || !owner.firstStableAt || ts - owner.firstStableAt < this.t.CONFIRM_MS) {
      return { action: 'waiting', reason: 'confirming frame rate', displayId: display.id, displayName: display.name, currentHz: display.current.refreshRate };
    }

    // Re-inspect fresh before choosing/switching so sleep/wake/manual System Settings changes are respected.
    const fresh = await this._inspect(true);
    const liveDisplay = (fresh && fresh.displays && fresh.displays.find((d) => d.id === display.id)) || display;

    // Detect if user manually changed mode since our last switch -> respect manual change!
    if (st.lastApplied && liveDisplay.current.modeId !== st.lastApplied.modeId) {
      this.log('manual mode override detected on ' + liveDisplay.name + '; preserving user choice');
      st.originalMode = null;
      st.lastApplied = null;
    }

    const decision = pickBestMode(liveDisplay, owner.cls, {
      strictFractionalProMotion: this.config.strictFractionalProMotion,
      proMotionBaseline: Boolean(liveDisplay.builtin && st.originalMode && st.originalMode.refreshRate >= 119.5),
    });

    if (decision.action !== 'switch' || !decision.targetMode) {
      st.lastEvent = {
        kind: 'keep',
        at: ts,
        hz: liveDisplay.current.refreshRate,
        fpsLabel: owner.cls.label,
        reason: decision.reason,
        browser: owner.browser,
      };
      return {
        action: 'keep',
        reason: decision.reason,
        displayId: liveDisplay.id,
        displayName: liveDisplay.name,
        currentHz: liveDisplay.current.refreshRate,
      };
    }

    if (ts - st.lastSwitchAt < this.t.SWITCH_COOLDOWN_MS) {
      return { action: 'cooldown', displayId: liveDisplay.id, displayName: liveDisplay.name, currentHz: liveDisplay.current.refreshRate };
    }

    // Capture the original mode BEFORE our first switch on this display.
    const capturedOriginal = st.originalMode || {
      modeId: liveDisplay.current.modeId,
      refreshRate: liveDisplay.current.refreshRate,
      width: liveDisplay.current.width,
      height: liveDisplay.current.height,
      edr: liveDisplay.edr,
    };

    const res = await this.driver.setMode(liveDisplay.id, decision.targetMode.modeId);
    this.lastInspectAt = 0; // force fresh inspect next time
    if (!res || !res.ok) {
      this.log('display switch failed on ' + liveDisplay.name + ': ' + (res && res.error));
      return { action: 'error', error: (res && res.error) || 'switch failed', displayId: liveDisplay.id };
    }

    st.lastSwitchAt = this.now();
    if (res.changed) {
      st.originalMode = capturedOriginal;
      const newHz = res.after ? res.after.refreshRate : decision.targetMode.refreshRate;
      const oldHz = res.before ? res.before.refreshRate : liveDisplay.current.refreshRate;
      st.lastApplied = {
        modeId: res.after ? res.after.modeId : decision.targetMode.modeId,
        refreshRate: newHz,
        fpsLabel: owner.cls.label,
        browser: owner.browser,
        at: st.lastSwitchAt,
        edrBefore: res.edrBefore,
        edrAfter: res.edrAfter,
      };
      st.edrWarning = (res.edrBefore > 1.05 && res.edrAfter <= 1.01)
        ? 'HDR headroom dropped after refresh switch (' + res.edrBefore.toFixed(1) + ' -> ' + res.edrAfter.toFixed(1) + ')'
        : '';
      st.lastEvent = {
        kind: 'switch',
        at: st.lastSwitchAt,
        fromHz: oldHz,
        toHz: newHz,
        fpsLabel: owner.cls.label,
        reason: decision.reason,
        browser: owner.browser,
      };

      const browserName = BROWSER_LABELS[owner.browser] || owner.browser;
      const title = shortDisplayName(liveDisplay.name, liveDisplay.builtin) + ' · ' + formatHz(newHz) + ' Hz';
      const subtitle = 'Matched ' + owner.cls.label + ' ' + owner.cls.kind + ' · ' + browserName + ' (was ' + formatHz(oldHz) + ' Hz)';
      const delay = liveDisplay.builtin ? this.t.BUILTIN_NOTIFY_DELAY_SEC : this.config.externalNotifyDelaySec;
      this.driver.notify({
        displayId: liveDisplay.id,
        title,
        subtitle,
        accent: st.edrWarning ? 'note' : 'match',
        delay,
        duration: this.t.NOTIFY_DURATION_SEC,
      });

      return {
        action: 'switched',
        displayId: liveDisplay.id,
        displayName: liveDisplay.name,
        fromHz: oldHz,
        toHz: newHz,
        fpsLabel: owner.cls.label,
        reason: decision.reason,
        edrWarning: st.edrWarning,
      };
    }

    return { action: 'keep', displayId: liveDisplay.id, displayName: liveDisplay.name, currentHz: liveDisplay.current.refreshRate };
  }

  async _restoreDisplay(st, inspect, reason) {
    if (!st.originalMode || !st.lastApplied) {
      st.originalMode = null;
      st.lastApplied = null;
      return { ok: true, changed: false };
    }
    const fresh = inspect || await this._inspect(true);
    const liveDisplay = fresh && fresh.displays ? fresh.displays.find((d) => d.id === st.displayId) : null;
    if (!liveDisplay) {
      st.originalMode = null;
      st.lastApplied = null;
      return { ok: true, changed: false };
    }

    // Respect manual user overrides: only restore if current mode still equals our last applied mode!
    if (liveDisplay.current.modeId !== st.lastApplied.modeId) {
      this.log('skipping restore on ' + liveDisplay.name + ': user changed mode manually');
      st.originalMode = null;
      st.lastApplied = null;
      st.lastEvent = { kind: 'manual-override', at: this.now(), hz: liveDisplay.current.refreshRate };
      return { ok: true, changed: false, manualOverride: true };
    }

    const want = st.originalMode;
    if (liveDisplay.current.modeId === want.modeId) {
      st.originalMode = null;
      st.lastApplied = null;
      return { ok: true, changed: false };
    }

    const res = await this.driver.setMode(liveDisplay.id, want.modeId);
    this.lastInspectAt = 0;
    const fromHz = liveDisplay.current.refreshRate;
    const toHz = (res && res.after) ? res.after.refreshRate : want.refreshRate;
    st.originalMode = null;
    st.lastApplied = null;
    st.lastSwitchAt = this.now();
    st.edrWarning = '';

    if (res && res.ok && res.changed) {
      st.lastEvent = { kind: 'restore', at: st.lastSwitchAt, fromHz, toHz, reason };
      const title = shortDisplayName(liveDisplay.name, liveDisplay.builtin) + ' · ' + formatHz(toHz) + ' Hz restored';
      const subtitle = reason + ' (was ' + formatHz(fromHz) + ' Hz)';
      const delay = liveDisplay.builtin ? this.t.BUILTIN_NOTIFY_DELAY_SEC : this.config.externalNotifyDelaySec;
      this.driver.notify({
        displayId: liveDisplay.id,
        title,
        subtitle,
        accent: 'restore',
        delay,
        duration: this.t.NOTIFY_DURATION_SEC,
      });
    }
    return res || { ok: false, changed: false };
  }
}
