// Show/hide for the toolbar button and Control+Shift+H. The background keeps no catalogue of
// its own. It also relays one film card and display refresh-rate telemetry to the loopback helper
// at 127.0.0.1:9791. It does not fetch stream lists, and it has no permission for any website.
const CARD_BOX = 'http://127.0.0.1:9791';
// Per-install token injected only into the local unpacked copy (never committed to git).
const SQH_DISPLAY_TOKEN = '';

function toggleTab(tabId) {
  chrome.tabs.sendMessage(tabId, { type: 'sqhud-state' }, (res) => {
    void chrome.runtime.lastError;
    chrome.tabs.sendMessage(tabId, { type: 'sqhud-set', show: !(res && res.shown) }, () => void chrome.runtime.lastError);
  });
}

chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.id != null) toggleTab(tab.id);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'sqhud-cards-put' || msg.type === 'sqhud-cards-get') {
    const url = msg.type === 'sqhud-cards-get' ? CARD_BOX + '/cards?id=' + encodeURIComponent(String(msg.id || '')) : CARD_BOX + '/cards';
    const opts = msg.type === 'sqhud-cards-put' ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg.card || null) } : undefined;
    fetch(url, opts).then(async (res) => {
      if (msg.type === 'sqhud-cards-get') {
        let cards = [];
        try { if (res.ok) cards = (await res.json()).cards || []; } catch (e) {}
        sendResponse({ ok: res.ok, cards });
      } else sendResponse({ ok: res.ok });
    }).catch(() => sendResponse({ ok: false, cards: [] }));
    return true;
  }
  if (msg.type === 'sqhud-display-enabled') {
    sendResponse({ enabled: Boolean(SQH_DISPLAY_TOKEN) });
    return false;
  }
  if (msg.type === 'sqhud-display-call') {
    if (!SQH_DISPLAY_TOKEN) {
      sendResponse({ ok: false, unconfigured: true });
      return false;
    }
    const allowed = new Set(['/display/report', '/display/status', '/display/config', '/display/restore']);
    const rawPath = String(msg.path || '');
    const basePath = rawPath.split('?')[0];
    if (!allowed.has(basePath)) {
      sendResponse({ ok: false });
      return false;
    }
    const method = msg.method === 'GET' ? 'GET' : 'POST';
    const headers = { 'x-sqhud-token': SQH_DISPLAY_TOKEN };
    const opts = { method, headers };
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(msg.body || {});
    }
    fetch(CARD_BOX + rawPath, opts).then(async (res) => {
      let data = null;
      try { data = await res.json(); } catch (e) {}
      sendResponse({ ok: res.ok, status: res.status, data });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type !== 'sqhud-toggle-request' || !sender.tab) return false;
  toggleTab(sender.tab.id);
  sendResponse({ ok: true });
  return false;
});
