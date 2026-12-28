const DEFAULT_PORT = 19223;
const GEMINI_APP_URL = 'https://gemini.google.com/app';
const ALARM_NAME = 'gemini-web-bridge-keepalive';

let ws = null;
let connectingPromise = null;
let connected = false;
let bridgeTabId = null;
let paused = false;
let busy = false;

async function loadState() {
  const data = await chrome.storage.local.get(['paused', 'bridgePort']);
  paused = Boolean(data.paused);
  return {
    port: Number(data.bridgePort || DEFAULT_PORT),
    paused,
  };
}

function getIslandState() {
  return {
    type: 'ISLAND_STATE',
    connected,
    paused,
    busy,
  };
}

async function broadcastIslandState() {
  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' }).catch(() => []);
  const state = getIslandState();
  for (const tab of tabs) {
    if (tab.id != null) {
      chrome.tabs.sendMessage(tab.id, state).catch(() => {});
    }
  }
}

function sendOnSocket(sock, obj) {
  if (sock && sock.readyState === WebSocket.OPEN) {
    sock.send(JSON.stringify(obj));
  }
}

function sendWs(obj) {
  sendOnSocket(ws, obj);
}

function connectHub() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(true);
  }
  if (connectingPromise) {
    return connectingPromise;
  }

  connectingPromise = (async () => {
    const { port } = await loadState();
    if (ws && ws.readyState === WebSocket.OPEN) {
      return true;
    }

    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${port}/ext`);
    } catch {
      connected = false;
      await broadcastIslandState();
      return false;
    }

    ws = sock;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };

      const timeout = setTimeout(() => finish(false), 3000);

      sock.addEventListener('open', async () => {
        clearTimeout(timeout);
        if (ws !== sock) {
          sock.close(1000);
          finish(false);
          return;
        }
        connected = true;
        sendOnSocket(sock, {
          type: 'hello',
          version: chrome.runtime.getManifest().version,
          paused,
        });
        await broadcastIslandState();
        finish(true);
      });

      sock.addEventListener('message', async (evt) => {
        if (ws !== sock) return;
        let msg;
        try {
          msg = JSON.parse(String(evt.data));
        } catch {
          return;
        }

        if (msg.type === 'ping') {
          sendOnSocket(sock, { type: 'pong', ts: Date.now() });
          return;
        }

        if (msg.type === 'request' && msg.id) {
          try {
            const result = await handleHubRequest(msg.action, msg.payload || {});
            sendOnSocket(sock, { type: 'response', id: msg.id, ok: true, result });
          } catch (err) {
            sendOnSocket(sock, {
              type: 'response',
              id: msg.id,
              ok: false,
              error: err?.message || String(err),
            });
          }
        }
      });

      sock.addEventListener('close', async () => {
        clearTimeout(timeout);
        if (ws === sock) {
          connected = false;
          busy = false;
          ws = null;
          await broadcastIslandState();
        }
        finish(false);
      });

      sock.addEventListener('error', () => {
        // close listener handles state reset
      });
    });
  })().finally(() => {
    connectingPromise = null;
  });

  return connectingPromise;
}

function waitForTabReady(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poller);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);

    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') {
        finish();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);

    const poller = setInterval(async () => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.status === 'complete') {
        const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING' }).catch(() => null);
        if (pong?.ok) finish();
      }
    }, 500);
  });
}

async function sendTabMessageWithRetry(tabId, message, retries = 10) {
  let lastErr;
  let reloaded = false;
  for (let i = 0; i < retries; i += 1) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (err) {
      lastErr = err;
      const errMsg = err?.message || String(err);
      if (!reloaded && /Receiving end does not exist/i.test(errMsg) && i >= 1) {
        reloaded = true;
        await chrome.tabs.reload(tabId).catch(() => {});
        await waitForTabReady(tabId, 20000);
        continue;
      }
      await new Promise((r) => setTimeout(r, 450));
    }
  }
  throw lastErr || new Error('Failed to communicate with Gemini Web tab content script.');
}

async function getOrCreateGeminiTab({ createIfMissing = true } = {}) {
  if (bridgeTabId != null) {
    const existing = await chrome.tabs.get(bridgeTabId).catch(() => null);
    if (existing && existing.url && existing.url.startsWith('https://gemini.google.com')) {
      return existing;
    }
    bridgeTabId = null;
  }

  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  if (tabs.length > 0) {
    const chosen = tabs.find((t) => !t.active) || tabs[0];
    bridgeTabId = chosen.id;
    return chosen;
  }

  if (!createIfMissing) return null;

  const normalWindows = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const targetWindow =
    normalWindows.find((w) => w.focused) ||
    normalWindows.find((w) => w.state !== 'minimized') ||
    normalWindows[0];

  let created = null;
  if (targetWindow?.id != null) {
    created = await chrome.tabs.create({
      windowId: targetWindow.id,
      url: GEMINI_APP_URL,
      active: false,
    });
  } else {
    const win = await chrome.windows.create({
      url: GEMINI_APP_URL,
      state: 'minimized',
    });
    created = win?.tabs?.[0] || null;
  }

  if (!created?.id) {
    throw new Error('Failed to create background Gemini Web tab.');
  }
  bridgeTabId = created.id;
  await waitForTabReady(created.id, 20000);
  return created;
}

async function handleHubRequest(action, payload) {
  await loadState();

  if (action === 'status') {
    const tab = await getOrCreateGeminiTab({ createIfMissing: false });
    if (!tab) {
      return { geminiTabOpen: false, paused };
    }
    const res = await sendTabMessageWithRetry(tab.id, {
      type: 'STATUS',
      probeDom: Boolean(payload.probeDom),
    });
    return { ...res, geminiTabOpen: true, paused };
  }

  if (action === 'ask_gemini') {
    if (paused) {
      throw new Error('Gemini Web automation is currently paused via the in-page control island.');
    }

    busy = true;
    await broadcastIslandState();
    try {
      const tab = await getOrCreateGeminiTab({ createIfMissing: true });

      if (payload.newChat) {
        await chrome.tabs.update(tab.id, { url: GEMINI_APP_URL });
        await waitForTabReady(tab.id, 20000);
        await new Promise((r) => setTimeout(r, 1200));
      }

      const jobId = `gw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const startRes = await sendTabMessageWithRetry(tab.id, {
        type: 'ASK_START',
        jobId,
        payload,
      });
      if (!startRes?.accepted) {
        throw new Error(startRes?.error || 'Gemini Web tab rejected ASK_START.');
      }

      const timeoutMs = Number(payload.timeoutMs || 180000);
      const deadline = Date.now() + timeoutMs + 20000;
      let lastDebug = null;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 700));
        const poll = await sendTabMessageWithRetry(tab.id, { type: 'ASK_POLL', jobId }, 3).catch((err) => ({
          status: 'error',
          error: err?.message || String(err),
        }));

        if (poll?.debug) lastDebug = poll.debug;
        if (poll?.status === 'done') {
          return poll.result;
        }
        if (poll?.status === 'error') {
          throw new Error(poll.error || 'Gemini Web request failed.');
        }
      }

      throw new Error(`Timed out waiting for Gemini Web response (${JSON.stringify(lastDebug || {})}).`);
    } finally {
      busy = false;
      await broadcastIslandState();
    }
  }

  throw new Error(`Unknown extension action: ${action}`);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'SW_SLEEP') {
    const ms = Math.min(Math.max(Number(msg.ms) || 100, 10), 10000);
    setTimeout(() => sendResponse({ ok: true }), ms);
    return true;
  }

  (async () => {
    if (msg.type === 'GET_ISLAND_STATE') {
      await loadState();
      if (!connected) {
        await connectHub();
      }
      sendResponse(getIslandState());
      return;
    }

    if (msg.type === 'TOGGLE_PAUSE') {
      paused = !paused;
      await chrome.storage.local.set({ paused });
      sendWs({ type: 'state_update', paused });
      await broadcastIslandState();
      sendResponse(getIslandState());
      return;
    }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectHub();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectHub();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    connectHub();
  }
});

chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
connectHub();
