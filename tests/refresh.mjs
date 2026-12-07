#!/usr/bin/env node
// Deterministic unit + HTTP security tests for automatic display refresh-rate matching.
// Runs completely offline with a mocked CoreGraphics driver and clock.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  classifyFps,
  pickBestMode,
  resolveDisplay,
  RefreshMatcher,
} from '../tools/refresh-matcher.mjs';
import { createServer } from '../tools/card-box.mjs';

const BUILTIN_MODES = [
  { modeId: 77, width: 2056, height: 1329, pixelWidth: 4112, pixelHeight: 2658, refreshRate: 47.95, ioFlags: 3, usable: true },
  { modeId: 76, width: 2056, height: 1329, pixelWidth: 4112, pixelHeight: 2658, refreshRate: 48, ioFlags: 3, usable: true },
  { modeId: 75, width: 2056, height: 1329, pixelWidth: 4112, pixelHeight: 2658, refreshRate: 50, ioFlags: 3, usable: true },
  { modeId: 74, width: 2056, height: 1329, pixelWidth: 4112, pixelHeight: 2658, refreshRate: 59.94, ioFlags: 3, usable: true },
  { modeId: 73, width: 2056, height: 1329, pixelWidth: 4112, pixelHeight: 2658, refreshRate: 60, ioFlags: 3, usable: true },
  { modeId: 72, width: 2056, height: 1329, pixelWidth: 4112, pixelHeight: 2658, refreshRate: 120, ioFlags: 3, usable: true },
];

const LG_MODES = [
  { modeId: 167, width: 3840, height: 2160, pixelWidth: 3840, pixelHeight: 2160, refreshRate: 24, ioFlags: 33554435, usable: true },
  { modeId: 166, width: 3840, height: 2160, pixelWidth: 3840, pixelHeight: 2160, refreshRate: 25, ioFlags: 33554435, usable: true },
  { modeId: 165, width: 3840, height: 2160, pixelWidth: 3840, pixelHeight: 2160, refreshRate: 30, ioFlags: 33554435, usable: true },
  { modeId: 164, width: 3840, height: 2160, pixelWidth: 3840, pixelHeight: 2160, refreshRate: 50, ioFlags: 33554435, usable: true },
  { modeId: 163, width: 3840, height: 2160, pixelWidth: 3840, pixelHeight: 2160, refreshRate: 60, ioFlags: 33554435, usable: true },
];

function makeDisplay(kind, modeId, edr = 1.2) {
  if (kind === 'builtin') {
    const current = BUILTIN_MODES.find((m) => m.modeId === modeId) || BUILTIN_MODES[5];
    return {
      id: 1, name: 'Built-in Retina Display', builtin: true, main: true,
      bounds: { x: 0, y: 0, w: 2056, h: 1329 },
      edr, maxPotentialEdr: 16, maxFps: Math.round(current.refreshRate),
      current, modes: BUILTIN_MODES,
    };
  }
  const current = LG_MODES.find((m) => m.modeId === modeId) || LG_MODES[3];
  return {
    id: 2, name: 'LG TV SSCR2', builtin: false, main: false,
    bounds: { x: 299, y: -2160, w: 3840, h: 2160 },
    edr, maxPotentialEdr: 13.87, maxFps: Math.round(current.refreshRate),
    current, modes: LG_MODES,
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('PASS ' + name);
}

await test('classifyFps handles film, PAL, TV, HFR and rejects VFR', () => {
  assert.equal(classifyFps(23.976, true).fractional, true);
  assert.equal(classifyFps(23.976, true).family, 24);
  assert.equal(classifyFps(24.0, true).fractional, false);
  assert.equal(classifyFps(23.976, false).fractional, null);
  assert.equal(classifyFps(25.0, false).family, 25);
  assert.equal(classifyFps(29.97, true).fractional, true);
  assert.equal(classifyFps(50.0, false).family, 50);
  assert.equal(classifyFps(59.94, true).family, 60);
  assert.equal(classifyFps(15.0, true), null);
  assert.equal(classifyFps(36.0, true), null);
  assert.equal(classifyFps(72.0, true), null);
});

await test('pickBestMode LG TV: exact multiples, highest multiple, and keep even fixed rates', () => {
  // LG at 50 Hz playing 23.976 -> 24 Hz
  let d = pickBestMode(makeDisplay('lg', 164), classifyFps(23.976, true));
  assert.equal(d.action, 'switch');
  assert.equal(d.targetMode.refreshRate, 24);

  // LG at 60 Hz playing 24 -> 24 Hz
  d = pickBestMode(makeDisplay('lg', 163), classifyFps(24, false));
  assert.equal(d.action, 'switch');
  assert.equal(d.targetMode.refreshRate, 24);

  // LG at 60 Hz playing 25 -> 50 Hz (2x, NOT 25 Hz)
  d = pickBestMode(makeDisplay('lg', 163), classifyFps(25, false));
  assert.equal(d.action, 'switch');
  assert.equal(d.targetMode.refreshRate, 50);

  // LG at 50 Hz playing 25 -> KEEP 50 Hz
  d = pickBestMode(makeDisplay('lg', 164), classifyFps(25, false));
  assert.equal(d.action, 'keep');

  // LG at 50 Hz playing 30 -> 60 Hz (2x, NOT 30 Hz)
  d = pickBestMode(makeDisplay('lg', 164), classifyFps(30, false));
  assert.equal(d.action, 'switch');
  assert.equal(d.targetMode.refreshRate, 60);

  // LG already at 30 Hz playing 30 -> KEEP 30 Hz (no pointless switch)
  d = pickBestMode(makeDisplay('lg', 165), classifyFps(30, false));
  assert.equal(d.action, 'keep');

  // LG at 60 Hz playing 30 or 60 -> KEEP 60 Hz
  assert.equal(pickBestMode(makeDisplay('lg', 163), classifyFps(29.97, true)).action, 'keep');
  assert.equal(pickBestMode(makeDisplay('lg', 163), classifyFps(60, true)).action, 'keep');
});

await test('pickBestMode Built-in ProMotion: keep 120 Hz default, switch 25/50 -> 50 Hz, optional strict fractional', () => {
  // Default: keep ProMotion for 23.976, 24, 29.97, 30, 59.94, 60
  for (const fps of [23.976, 24, 29.97, 30, 59.94, 60]) {
    const r = pickBestMode(makeDisplay('builtin', 72), classifyFps(fps, true));
    assert.equal(r.action, 'keep', 'expected keep for ' + fps);
  }
  // 25 and 50 fps -> switch to 50 Hz
  for (const fps of [25, 50]) {
    const r = pickBestMode(makeDisplay('builtin', 72), classifyFps(fps, true));
    assert.equal(r.action, 'switch');
    assert.equal(r.targetMode.refreshRate, 50);
  }
  // Optional strictFractionalProMotion switches exact 23.976 -> 47.95 and 29.97 -> 59.94
  const rFrac24 = pickBestMode(makeDisplay('builtin', 72), classifyFps(23.976, true), { strictFractionalProMotion: true });
  assert.equal(rFrac24.action, 'switch');
  assert.equal(rFrac24.targetMode.refreshRate, 47.95);
  const rFrac30 = pickBestMode(makeDisplay('builtin', 72), classifyFps(29.97, true), { strictFractionalProMotion: true });
  assert.equal(rFrac30.action, 'switch');
  assert.equal(rFrac30.targetMode.refreshRate, 59.94);
  // Ambiguous (exactMeta=false) keeps ProMotion even under strictFractionalProMotion
  assert.equal(pickBestMode(makeDisplay('builtin', 72), classifyFps(23.976, false), { strictFractionalProMotion: true }).action, 'keep');
  // Returning from temporary 50 Hz (ProMotion baseline) to 23.976 fps -> back to 120 Hz ProMotion
  const rBack = pickBestMode(makeDisplay('builtin', 75), classifyFps(23.976, true), { proMotionBaseline: true });
  assert.equal(rBack.action, 'switch');
  assert.equal(rBack.targetMode.refreshRate, 120);
});

await test('resolveDisplay maps overlap, unique size fallback, CGWindow fallback, and rejects ambiguity', () => {
  const inspectData = {
    displays: [makeDisplay('builtin', 72), makeDisplay('lg', 164)],
    windows: [{ owner: 'Safari', x: 350, y: -2100, w: 1800, h: 1000, zIndex: 0 }],
  };
  // Overlap hit on LG TV
  const dLg = resolveDisplay({
    browser: 'chrome',
    window: { screenX: 400, screenY: -2000, outerWidth: 1600, outerHeight: 900, screenWidth: 3840, screenHeight: 2160 },
  }, inspectData);
  assert.equal(dLg.id, 2);

  // Overlap hit on Built-in
  const dMac = resolveDisplay({
    browser: 'chrome',
    window: { screenX: 20, screenY: 40, outerWidth: 1200, outerHeight: 800, screenWidth: 2056, screenHeight: 1329 },
  }, inspectData);
  assert.equal(dMac.id, 1);

  // Clamped coordinates (0,0) with unique screen resolution -> resolves LG TV
  const dSize = resolveDisplay({
    browser: 'safari',
    window: { screenX: 0, screenY: 0, outerWidth: 1200, outerHeight: 800, screenWidth: 3840, screenHeight: 2160 },
  }, inspectData);
  assert.equal(dSize.id, 2);

  // Missing JS window coords -> CGWindowList fallback resolves Safari on LG TV
  const dWin = resolveDisplay({ browser: 'safari', window: null }, inspectData);
  assert.equal(dWin.id, 2);

  // Ambiguous identical displays with no coords -> returns null
  const dupA = { ...makeDisplay('lg', 163), id: 10, bounds: { x: 0, y: 0, w: 3840, h: 2160 } };
  const dupB = { ...makeDisplay('lg', 163), id: 11, bounds: { x: 3840, y: 0, w: 3840, h: 2160 } };
  assert.equal(resolveDisplay({ browser: 'chrome', window: { screenWidth: 3840, screenHeight: 2160 } }, { displays: [dupA, dupB], windows: [] }), null);
});

await test('RefreshMatcher lifecycle: debounce, switch, notify delay, binge grace, pause grace, heartbeat TTL, manual override', async () => {
  let clock = 100_000;
  let lgMode = 164; // starts at 50 Hz (Andy's measured mode)
  let lgEdr = 1.2;
  let builtinMode = 72;
  const switches = [];
  const toasts = [];

  const driver = {
    inspect: async () => ({
      ok: true,
      displays: [makeDisplay('builtin', builtinMode), makeDisplay('lg', lgMode, lgEdr)],
      windows: [],
    }),
    setMode: async (displayId, modeId) => {
      const before = displayId === 2 ? makeDisplay('lg', lgMode, lgEdr) : makeDisplay('builtin', builtinMode);
      const edrBefore = before.edr;
      if (displayId === 2) lgMode = modeId;
      else builtinMode = modeId;
      const after = displayId === 2 ? makeDisplay('lg', lgMode, lgEdr) : makeDisplay('builtin', builtinMode);
      switches.push({ displayId, from: before.current.refreshRate, to: after.current.refreshRate, at: clock });
      return {
        ok: true, changed: before.current.modeId !== after.current.modeId, verified: true,
        displayId, displayName: after.name, builtin: after.builtin,
        edrBefore, edrAfter: after.edr, before: before.current, after: after.current,
      };
    },
    notify: (n) => toasts.push({ ...n, at: clock }),
    shutdownToasts: () => {},
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqhud-rf-'));
  const matcher = new RefreshMatcher({
    driver,
    configPath: path.join(tmpDir, 'cfg.json'),
    now: () => clock,
  });

  const lgReport = (over = {}) => ({
    playerId: 'player-1', browser: 'safari', state: 'playing', fps: 23.976, exactMeta: true,
    fullscreen: true, muted: false, interacted: true, area: 3840 * 2160,
    window: { screenX: 299, screenY: -2160, outerWidth: 3840, outerHeight: 2160, screenWidth: 3840, screenHeight: 2160 },
    ...over,
  });

  // t=0: starts playing -> waiting for 3s stability confirm
  let r = await matcher.report(lgReport());
  assert.equal(r.action, 'waiting');
  assert.equal(switches.length, 0);

  // t=2.5s: still confirming
  clock += 2500;
  r = await matcher.report(lgReport());
  assert.equal(r.action, 'waiting');
  assert.equal(switches.length, 0);

  // t=3.2s: confirmed -> switches 50 Hz -> 24 Hz, notifies with 2.2s HDMI delay
  clock += 700;
  r = await matcher.report(lgReport());
  assert.equal(r.action, 'switched');
  assert.equal(lgMode, 167);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].displayId, 2);
  assert.equal(toasts[0].delay, 2.2);
  assert.match(toasts[0].title, /LG TV · 24 Hz/);
  assert.match(toasts[0].subtitle, /23\.976 fps.*Safari.*was 50 Hz/);

  // Pause for 30s (longer than 15s heartbeat TTL, shorter than 45s pause grace) -> MUST hold 24 Hz!
  clock += 1000;
  await matcher.report(lgReport({ state: 'paused' }));
  clock += 30_000;
  await matcher.sweep();
  assert.equal(lgMode, 167, 'must hold 24 Hz during 45s pause grace even past 15s heartbeat TTL');

  // Resume playback -> still 24 Hz, zero extra switch!
  clock += 1000;
  r = await matcher.report(lgReport({ state: 'playing' }));
  assert.equal(lgMode, 167);
  assert.equal(switches.length, 1);

  // End episode 1, wait 4s (<8s end grace), start episode 2 -> zero HDMI flap!
  clock += 2000;
  await matcher.report(lgReport({ state: 'ended' }));
  clock += 4000;
  await matcher.sweep();
  assert.equal(lgMode, 167, 'must hold during 8s episode binge grace');
  await matcher.report(lgReport({ playerId: 'player-2', state: 'playing' }));
  clock += 3500;
  await matcher.report(lgReport({ playerId: 'player-2', state: 'playing' }));
  assert.equal(lgMode, 167);
  assert.equal(switches.length, 1);

  // Tab crashes (no ended event): expires after 15s heartbeat TTL + 8s end grace -> restores original 50 Hz!
  clock += 16_000;
  await matcher.sweep();
  assert.equal(lgMode, 167, 'waiting for 8s end grace after heartbeat expiry');
  clock += 8500;
  await matcher.sweep();
  assert.equal(lgMode, 164, 'restored original 50 Hz mode');
  assert.equal(toasts.length, 2);
  assert.match(toasts[1].title, /50 Hz restored/);

  // Manual override protection: switch to 24 Hz, user manually picks 60 Hz in System Settings -> restore skips!
  clock += 10_000;
  await matcher.report(lgReport({ playerId: 'player-3', state: 'playing' }));
  clock += 3500;
  await matcher.report(lgReport({ playerId: 'player-3', state: 'playing' }));
  assert.equal(lgMode, 167);
  lgMode = 163; // user manually selects 60 Hz in macOS System Settings!
  clock += 1000;
  await matcher.report(lgReport({ playerId: 'player-3', state: 'ended' }));
  clock += 9000;
  await matcher.sweep();
  assert.equal(lgMode, 163, 'manual user System Settings change must win over restore');

  // Pause grace expiry test (45s+ paused -> restores cleanly)
  lgMode = 163; // now user baseline is 60 Hz
  clock += 10_000;
  await matcher.report(lgReport({ playerId: 'player-4', state: 'playing' }));
  clock += 3500;
  await matcher.report(lgReport({ playerId: 'player-4', state: 'playing' }));
  assert.equal(lgMode, 167);
  clock += 1000;
  await matcher.report(lgReport({ playerId: 'player-4', state: 'paused' }));
  clock += 46_000;
  await matcher.sweep();
  assert.equal(lgMode, 163, 'restores 60 Hz after 45s pause grace');

  // EDR headroom drop warning check
  lgEdr = 1.2;
  clock += 10_000;
  await matcher.report(lgReport({ playerId: 'player-5', state: 'playing' }));
  clock += 3500;
  const origSet = driver.setMode;
  driver.setMode = async (dId, mId) => {
    const out = await origSet(dId, mId);
    out.edrAfter = 1.0;
    return out;
  };
  const rEdr = await matcher.report(lgReport({ playerId: 'player-5', state: 'playing' }));
  assert.match(rEdr.edrWarning, /HDR headroom dropped/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

await test('HTTP /display/* enforces strict Host, no CORS, Origin filter, and 256-bit token', async () => {
  const token = 'f'.repeat(64);
  const matcher = new RefreshMatcher({
    driver: {
      inspect: async () => ({ ok: true, displays: [makeDisplay('builtin', 72)], windows: [] }),
      setMode: async () => ({ ok: true, changed: false, verified: true }),
      notify: () => {},
      shutdownToasts: () => {},
    },
  });

  const server = createServer({ matcher, token, port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  // Recreate with bound port so Host check matches 127.0.0.1:<port>
  await new Promise((resolve) => server.close(resolve));
  const srv2 = createServer({ matcher, token, port });
  await new Promise((resolve) => srv2.listen(port, '127.0.0.1', resolve));

  const req = (method, urlPath, headers, body = null) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      r.on('error', reject);
      if (body != null) r.write(body);
      r.end();
    });

  try {
    // DNS rebinding Host rejected
    const rHost = await req('GET', '/display/status', { host: 'attacker.test:' + port, 'x-sqhud-token': token });
    assert.equal(rHost.status, 403);
    assert.equal(rHost.headers['access-control-allow-origin'], undefined);

    // CORS preflight rejected with no ACAO
    const rOpt = await req('OPTIONS', '/display/report', { host: '127.0.0.1:' + port, origin: 'https://evil.test' });
    assert.equal(rOpt.status, 403);
    assert.equal(rOpt.headers['access-control-allow-origin'], undefined);

    // Website Origin rejected even with token
    const rWeb = await req('POST', '/display/report', {
      host: '127.0.0.1:' + port, origin: 'https://evil.test',
      'content-type': 'application/json', 'x-sqhud-token': token,
    }, '{}');
    assert.equal(rWeb.status, 403);

    // Missing/wrong token rejected
    const rTok = await req('GET', '/display/status', { host: '127.0.0.1:' + port, origin: 'chrome-extension://test' });
    assert.equal(rTok.status, 401);

    // Valid Chrome extension origin + token accepted (and NO ACAO header!)
    const rChrome = await req('GET', '/display/status', {
      host: '127.0.0.1:' + port, origin: 'chrome-extension://abcdef', 'x-sqhud-token': token,
    });
    assert.equal(rChrome.status, 200);
    assert.equal(rChrome.headers['access-control-allow-origin'], undefined);
    assert.equal(JSON.parse(rChrome.body).ok, true);

    // Valid Safari userscript extension origin + token accepted
    const rSafari = await req('POST', '/display/config', {
      host: '127.0.0.1:' + port, origin: 'safari-web-extension://1234',
      'content-type': 'application/json', 'x-sqhud-token': token,
    }, JSON.stringify({ enabled: true }));
    assert.equal(rSafari.status, 200);
  } finally {
    await new Promise((resolve) => srv2.close(resolve));
  }
});

console.log(`refresh matcher checks passed (${passed}/${passed})`);
