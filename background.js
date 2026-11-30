'use strict';

const ENGINE_PATH = 'offscreen.html';
const SESSION_KEY = 'promodj.session';
const VOLUME_KEY = 'promodj.volume';

let creatingEngine = null;
let lastBadgeSignature = '';
let lastSavedVolume = null;

/* ------------------------------------------------------------------ */
/* Side panel                                                          */
/* ------------------------------------------------------------------ */

async function enablePanelOnActionClick() {
  if (!chrome.sidePanel || !chrome.sidePanel.setPanelBehavior) return;
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (error) {
    console.warn('PromoDJ Player: could not configure the side panel', error);
  }
}

enablePanelOnActionClick();

chrome.runtime.onInstalled.addListener(() => {
  enablePanelOnActionClick();
  chrome.action.setTitle({ title: 'PromoDJ Player' }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  enablePanelOnActionClick();
  chrome.action.setBadgeText({ text: '' }).catch(() => {});
});

chrome.action.onClicked.addListener(async (tab) => {
  if (chrome.sidePanel && chrome.sidePanel.open && tab && tab.windowId !== undefined) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      return;
    } catch {
      /* The panel behavior may have already opened it. */
      return;
    }
  }

  // Only reachable in browsers without the Side Panel API.
  try {
    const existing = await chrome.windows.getAll({ populate: true, windowTypes: ['popup'] });
    const playerWindow = existing.find((win) =>
      (win.tabs || []).some((item) => item.url && item.url.startsWith(chrome.runtime.getURL('sidepanel.html')))
    );
    if (playerWindow) {
      await chrome.windows.update(playerWindow.id, { focused: true });
      return;
    }
    await chrome.windows.create({
      url: 'sidepanel.html',
      type: 'popup',
      width: 420,
      height: 740
    });
  } catch (error) {
    console.warn('PromoDJ Player: could not open the player window', error);
  }
});

/* ------------------------------------------------------------------ */
/* Hidden audio engine (offscreen document)                            */
/* ------------------------------------------------------------------ */

async function hasEngine() {
  if (!chrome.offscreen || !chrome.offscreen.hasDocument) return false;
  try {
    return await chrome.offscreen.hasDocument();
  } catch {
    return false;
  }
}

async function ensureEngine() {
  if (!chrome.offscreen) {
    throw new Error('Этот браузер не поддерживает фоновое воспроизведение расширения.');
  }
  if (await hasEngine()) return;

  if (!creatingEngine) {
    creatingEngine = chrome.offscreen
      .createDocument({
        url: ENGINE_PATH,
        reasons: ['AUDIO_PLAYBACK'],
        justification: 'Фоновое воспроизведение миксов PromoDJ без отдельной вкладки.'
      })
      .finally(() => {
        creatingEngine = null;
      });
  }

  await creatingEngine;
}

async function sendToEngine(message) {
  await ensureEngine();

  let response;
  try {
    response = await chrome.runtime.sendMessage({ target: 'engine', ...message });
  } catch (error) {
    throw new Error(error && error.message ? error.message : 'Аудиодвижок недоступен.');
  }

  if (response === undefined) {
    throw new Error('Аудиодвижок не ответил. Попробуйте ещё раз.');
  }
  return response;
}

/* ------------------------------------------------------------------ */
/* State badge                                                         */
/* ------------------------------------------------------------------ */

function updateBadge(state) {
  if (!state) return;

  const track = state.track;
  const playing = Boolean(state.isPlaying);
  const signature = [track && track.id, playing, state.isLoading, state.error || ''].join('|');
  if (signature === lastBadgeSignature) return;
  lastBadgeSignature = signature;

  const title = track
    ? `${playing ? '▶' : '❚❚'} ${track.artist ? `${track.artist} — ` : ''}${track.name || track.title}`
    : 'PromoDJ Player';

  chrome.action.setTitle({ title }).catch(() => {});
  chrome.action.setBadgeText({ text: track ? (playing ? '▶' : 'II') : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: playing ? '#c6190e' : '#7c8799' }).catch(() => {});
  if (chrome.action.setBadgeTextColor) {
    chrome.action.setBadgeTextColor({ color: '#ffffff' }).catch(() => {});
  }
}

async function broadcastToPanel(state, withQueue) {
  try {
    await chrome.runtime.sendMessage({
      target: 'panel',
      type: 'player:state',
      state,
      withQueue: Boolean(withQueue)
    });
  } catch {
    /* The side panel is closed. That is fine: audio keeps playing. */
  }
}

function persistPlayerState(state, withQueue) {
  if (!state) return;

  if (withQueue && Array.isArray(state.queue) && state.queue.length) {
    chrome.storage.local
      .set({
        [SESSION_KEY]: {
          queue: state.queue,
          index: state.index,
          volume: state.volume,
          savedAt: Date.now()
        }
      })
      .catch((error) => {
        console.warn('PromoDJ Player: could not save the queue', error);
      });
  }

  if (typeof state.volume === 'number' && state.volume !== lastSavedVolume) {
    lastSavedVolume = state.volume;
    chrome.storage.local.set({ [VOLUME_KEY]: state.volume }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Downloads                                                           */
/* ------------------------------------------------------------------ */

function sanitizeDownloadName(name) {
  let base = String(name || 'promodj-mix.mp3')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();

  if (!/\.mp3$/i.test(base)) base += '.mp3';
  if (base.length > 150) base = `${base.slice(0, 146).trim()}.mp3`;
  return base || 'promodj-mix.mp3';
}

async function startTrackDownload(rawUrl, rawName) {
  if (!chrome.downloads || !chrome.downloads.download) {
    throw new Error('Скачивание не поддерживается этим браузером.');
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Некорректная ссылка на скачивание.');
  }

  if (
    url.protocol !== 'https:' ||
    (url.hostname !== 'promodj.com' && !url.hostname.endsWith('.promodj.com'))
  ) {
    throw new Error('Ссылка на скачивание отклонена.');
  }

  const filename = sanitizeDownloadName(rawName);
  const downloadId = await chrome.downloads.download({
    url: url.href,
    filename,
    saveAs: false,
    conflictAction: 'uniquify'
  });

  return { ok: true, id: downloadId, filename };
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

async function readSavedState() {
  try {
    const data = await chrome.storage.local.get([SESSION_KEY, VOLUME_KEY]);
    const session = data[SESSION_KEY];
    const queue = Array.isArray(session && session.queue) ? session.queue : [];
    const index = queue.length
      ? Math.min(Math.max(0, Number(session.index) || 0), queue.length - 1)
      : -1;
    const track = index >= 0 ? queue[index] : null;
    return {
      queue,
      queueLength: queue.length,
      index,
      track,
      isPlaying: false,
      isLoading: false,
      currentTime: 0,
      duration: track && track.durationSeconds ? track.durationSeconds : 0,
      buffered: 0,
      volume: typeof data[VOLUME_KEY] === 'number' ? data[VOLUME_KEY] : 0.8,
      error: null,
      engineReady: false
    };
  } catch {
    return {
      queue: [],
      queueLength: 0,
      index: -1,
      track: null,
      isPlaying: false,
      isLoading: false,
      currentTime: 0,
      duration: 0,
      buffered: 0,
      volume: 0.8,
      error: null,
      engineReady: false
    };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'background') return false;

  if (message.type === 'player:state') {
    updateBadge(message.state);
    persistPlayerState(message.state, message.withQueue);
    broadcastToPanel(message.state, message.withQueue);
    return false;
  }

  if (message.type === 'player:getSession') {
    (async () => {
      try {
        const data = await chrome.storage.local.get([SESSION_KEY, VOLUME_KEY]);
        sendResponse({
          session: data[SESSION_KEY] || null,
          volume: typeof data[VOLUME_KEY] === 'number' ? data[VOLUME_KEY] : 0.8
        });
      } catch {
        sendResponse({ session: null, volume: 0.8 });
      }
    })();
    return true;
  }

  if (message.type === 'player:getState') {
    (async () => {
      try {
        const state = await sendToEngine({ type: 'audio:getState' });
        updateBadge(state);
        sendResponse({ ok: true, state });
      } catch (error) {
        const state = await readSavedState();
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error),
          state
        });
      }
    })();
    return true;
  }

  if (message.type === 'player:command') {
    (async () => {
      try {
        const result = await sendToEngine({
          type: 'audio:command',
          command: message.command,
          payload: message.payload || {}
        });
        sendResponse(result);
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      }
    })();
    return true;
  }

  if (message.type === 'player:openPage') {
    (async () => {
      try {
        if (!chrome.tabs || !chrome.tabs.create) {
          throw new Error('Браузер не позволяет открыть вкладку из расширения.');
        }
        const page = Math.min(9999, Math.max(1, Math.floor(Number(message.page) || 1)));
        await chrome.tabs.create({
          url: `https://promodj.com/mixes?page=${page}`,
          active: true
        });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      }
    })();
    return true;
  }

  if (message.type === 'player:download') {
    (async () => {
      try {
        const result = await startTrackDownload(message.url, message.filename);
        sendResponse(result);
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      }
    })();
    return true;
  }

  return false;
});
