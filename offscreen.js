'use strict';

/*
 * The audio engine lives in a hidden offscreen document. It keeps playing
 * when the side panel is closed and exposes a tiny message API to the
 * service worker.
 */

const audio = new Audio();
audio.preload = 'metadata';
audio.volume = 0.8;

const state = {
  queue: [],
  index: -1,
  track: null,
  isPlaying: false,
  isLoading: false,
  currentTime: 0,
  duration: 0,
  buffered: 0,
  volume: 0.8,
  error: null
};

let wantPlay = false;
let fallbackUsed = false;
let pendingSeek = null;
let lastVolume = 0.8;
let lastProgressBroadcast = 0;
let resolveReady;
const ready = new Promise((resolve) => {
  resolveReady = resolve;
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isPromodjUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'promodj.com' || url.hostname.endsWith('.promodj.com'))
    );
  } catch {
    return false;
  }
}

function normalizeTrack(track) {
  const title = String(track.title || track.name || 'Без названия').trim();
  const durationSeconds = Number(track.durationSeconds) || 0;

  return {
    id: String(track.id || ''),
    title,
    artist: String(track.artist || 'PromoDJ').trim(),
    name: String(track.name || title).trim(),
    styles: String(track.styles || '').trim(),
    bitrate: String(track.bitrate || '').trim(),
    bpm: String(track.bpm || '').trim(),
    durationLabel: String(track.durationLabel || '').trim(),
    durationSeconds,
    href: isPromodjUrl(track.href) ? track.href : '',
    streamUrl: isPromodjUrl(track.streamUrl) ? track.streamUrl : '',
    fallbackUrl: isPromodjUrl(track.fallbackUrl) ? track.fallbackUrl : '',
    downloadUrl: isPromodjUrl(track.downloadUrl) ? track.downloadUrl : '',
    page: Number(track.page) || 1
  };
}

function primaryUrl(track) {
  if (track && isPromodjUrl(track.streamUrl)) return track.streamUrl;
  if (track && isPromodjUrl(track.fallbackUrl)) return track.fallbackUrl;
  return '';
}

function fallbackUrl(track) {
  if (!track) return '';
  return isPromodjUrl(track.fallbackUrl) ? track.fallbackUrl : '';
}

function currentDuration() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  if (state.track && state.track.durationSeconds > 0) return state.track.durationSeconds;
  return state.duration || 0;
}

function bufferedRatio() {
  const duration = currentDuration();
  if (!duration || !audio.buffered || !audio.buffered.length) return 0;
  try {
    return clamp(audio.buffered.end(audio.buffered.length - 1) / duration, 0, 1);
  } catch {
    return 0;
  }
}

function syncFromAudio() {
  state.currentTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  state.duration = currentDuration();
  state.buffered = bufferedRatio();
}

function publicState(includeQueue = false) {
  const result = {
    queueLength: state.queue.length,
    index: state.index,
    track: state.track,
    isPlaying: state.isPlaying,
    isLoading: state.isLoading,
    currentTime: state.currentTime,
    duration: currentDuration(),
    buffered: state.buffered,
    volume: state.volume,
    error: state.error,
    engineReady: true
  };
  if (includeQueue) result.queue = state.queue;
  return result;
}

function broadcast(includeQueue = false) {
  chrome.runtime
    .sendMessage({
      target: 'background',
      type: 'player:state',
      state: publicState(includeQueue),
      withQueue: includeQueue
    })
    .catch(() => {
      /* The service worker is probably restarting; the next event retries. */
    });
}

function broadcastProgress(force = false) {
  const now = Date.now();
  if (!force && now - lastProgressBroadcast < 250) return;
  lastProgressBroadcast = now;
  syncFromAudio();
  broadcast(false);
}

function applyVolume(value, notify = true) {
  const volume = clamp(Number(value) || 0, 0, 1);
  state.volume = volume;
  audio.volume = volume;
  if (volume > 0) lastVolume = volume;
  if (notify) broadcast(false);
}

function applyPendingSeek() {
  if (pendingSeek === null) return;
  const target = clamp(pendingSeek, 0, currentDuration() || pendingSeek);
  pendingSeek = null;
  try {
    audio.currentTime = target;
  } catch {
    /* Metadata may still be missing; the next loadedmetadata retries. */
  }
}

/* ------------------------------------------------------------------ */
/* Media session                                                       */
/* ------------------------------------------------------------------ */

function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;

  try {
    navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
  } catch {
    /* Not critical. */
  }

  if (!state.track) return;

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: state.track.name || state.track.title,
      artist: state.track.artist || 'PromoDJ',
      album: 'PromoDJ Mixes'
    });
  } catch {
    /* MediaMetadata may be unavailable in the offscreen context. */
  }

  const duration = currentDuration();
  if (duration > 0 && Number.isFinite(state.currentTime)) {
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: 1,
        position: clamp(state.currentTime, 0, duration)
      });
    } catch {
      /* Not critical. */
    }
  }
}

function seekTo(seconds) {
  const duration = currentDuration();
  const target = clamp(Number(seconds) || 0, 0, duration || Number(seconds) || 0);

  state.currentTime = target;

  if (audio.readyState === 0 || !Number.isFinite(audio.duration)) {
    pendingSeek = target;
  } else {
    try {
      audio.currentTime = target;
      pendingSeek = null;
    } catch {
      pendingSeek = target;
    }
  }

  broadcast(false);
  updateMediaSession();
  return { ok: true };
}

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;

  const handlers = {
    play: () => handleCommand('play'),
    pause: () => handleCommand('pause'),
    stop: () => handleCommand('stop'),
    previoustrack: () => handleCommand('prev'),
    nexttrack: () => handleCommand('next'),
    seekbackward: (details) => seekTo(state.currentTime - (details.seekOffset || 10)),
    seekforward: (details) => seekTo(state.currentTime + (details.seekOffset || 10)),
    seekto: (details) => {
      if (details.fastSeek && typeof audio.fastSeek === 'function') {
        audio.fastSeek(details.seekTime);
        state.currentTime = details.seekTime;
        broadcast(false);
      } else {
        seekTo(details.seekTime);
      }
    }
  };

  Object.entries(handlers).forEach(([action, handler]) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      /* Some browsers do not support every action. */
    }
  });
}

/* ------------------------------------------------------------------ */
/* Playback                                                            */
/* ------------------------------------------------------------------ */

async function startPlayback() {
  if (!state.track) return { ok: false, error: 'Трек не выбран.' };
  if (!audio.src) {
    loadTrack(state.index, true);
    return { ok: true };
  }

  wantPlay = true;
  state.error = null;

  try {
    await audio.play();
    return { ok: true };
  } catch (error) {
    const name = error && error.name;

    if (name === 'AbortError') {
      /* Rejected because the source changed again. The new load handles it. */
      return { ok: false, error: null };
    }

    if (name === 'NotAllowedError') {
      wantPlay = false;
      state.isPlaying = false;
      state.isLoading = false;
      state.error = 'Браузер заблокировал автозапуск. Нажмите Play ещё раз.';
      broadcast(false);
      return { ok: false, error: state.error };
    }

    const fallback = fallbackUrl(state.track);
    if (!fallbackUsed && fallback && fallback !== audio.src) {
      fallbackUsed = true;
      const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      audio.src = fallback;
      audio.load();
      pendingSeek = resumeAt > 0 ? resumeAt : null;
      return startPlayback();
    }

    wantPlay = false;
    state.isPlaying = false;
    state.isLoading = false;
    state.error = 'Не удалось воспроизвести этот микс.';
    broadcast(false);
    return { ok: false, error: state.error };
  }
}

function pausePlayback() {
  wantPlay = false;
  state.isPlaying = false;
  audio.pause();
  broadcast(false);
  updateMediaSession();
  return { ok: true };
}

function stopPlayback() {
  wantPlay = false;
  state.isPlaying = false;
  state.isLoading = false;
  audio.pause();
  try {
    audio.currentTime = 0;
  } catch {
    /* Ignore. */
  }
  state.currentTime = 0;
  state.buffered = 0;
  broadcast(false);
  updateMediaSession();
  return { ok: true };
}

function loadTrack(index, autoplay) {
  if (!state.queue.length) return { ok: false, error: 'Очередь пуста.' };

  const normalizedIndex = clamp(Number(index) || 0, 0, state.queue.length - 1);
  const track = state.queue[normalizedIndex];
  const url = primaryUrl(track);

  state.index = normalizedIndex;
  state.track = track;
  state.currentTime = 0;
  state.buffered = 0;
  state.duration = track.durationSeconds || 0;
  state.error = null;
  state.isPlaying = false;
  state.isLoading = Boolean(url);
  wantPlay = Boolean(autoplay);
  fallbackUsed = false;
  pendingSeek = null;

  if (!url) {
    state.isLoading = false;
    state.isPlaying = false;
    state.error = 'У этого микса нет доступной аудиоссылки.';
    broadcast(true);
    return { ok: false, error: state.error };
  }

  audio.pause();
  audio.src = url;
  audio.volume = state.volume;
  audio.load();

  // The background service worker persists this state; offscreen documents
  // only have access to chrome.runtime, not chrome.storage.
  broadcast(true);
  updateMediaSession();

  if (autoplay) startPlayback();

  return { ok: true };
}

function handleCommand(command, payload = {}) {
  switch (command) {
    case 'playQueue': {
      const incoming = Array.isArray(payload.tracks) ? payload.tracks : [];
      if (!incoming.length) return { ok: false, error: 'Нет треков для воспроизведения.' };

      state.queue = incoming.map(normalizeTrack);
      const index = clamp(Number(payload.index) || 0, 0, state.queue.length - 1);
      return loadTrack(index, true);
    }

    case 'play': {
      if (!state.track) return { ok: false, error: 'Трек не выбран.' };
      return startPlayback();
    }

    case 'pause':
      return pausePlayback();

    case 'toggle': {
      if (!state.track) return { ok: false, error: 'Трек не выбран.' };
      if (audio.paused) {
        if (audio.ended || (currentDuration() > 0 && state.currentTime >= currentDuration() - 0.2)) {
          seekTo(0);
        }
        return startPlayback();
      }
      return pausePlayback();
    }

    case 'stop':
      return stopPlayback();

    case 'next': {
      if (!state.queue.length) return { ok: false, error: 'Очередь пуста.' };
      const nextIndex = (state.index + 1) % state.queue.length;
      return loadTrack(nextIndex, true);
    }

    case 'prev': {
      if (!state.queue.length) return { ok: false, error: 'Очередь пуста.' };
      if (state.currentTime > 4) return seekTo(0);
      const prevIndex = (state.index - 1 + state.queue.length) % state.queue.length;
      return loadTrack(prevIndex, true);
    }

    case 'seek':
      return seekTo(payload.time);

    case 'volume':
      applyVolume(payload.volume);
      return { ok: true };

    case 'mute': {
      if (state.volume > 0) {
        lastVolume = state.volume;
        applyVolume(0);
      } else {
        applyVolume(lastVolume || 0.8);
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Неизвестная команда.' };
  }
}

/* ------------------------------------------------------------------ */
/* Audio events                                                        */
/* ------------------------------------------------------------------ */

audio.addEventListener('loadstart', () => {
  state.isLoading = true;
  broadcast(false);
});

audio.addEventListener('loadedmetadata', () => {
  syncFromAudio();
  state.isLoading = false;
  applyPendingSeek();
  broadcast(false);
  updateMediaSession();
});

audio.addEventListener('durationchange', () => {
  syncFromAudio();
  broadcast(false);
});

audio.addEventListener('play', () => {
  state.isPlaying = true;
  state.error = null;
  broadcast(false);
  updateMediaSession();
});

audio.addEventListener('playing', () => {
  state.isPlaying = true;
  state.isLoading = false;
  wantPlay = true;
  broadcast(false);
  updateMediaSession();
});

audio.addEventListener('pause', () => {
  state.isPlaying = false;
  broadcast(false);
  updateMediaSession();
});

audio.addEventListener('waiting', () => {
  state.isLoading = true;
  broadcast(false);
});

audio.addEventListener('canplay', () => {
  state.isLoading = false;
  broadcast(false);
});

audio.addEventListener('timeupdate', () => {
  broadcastProgress(false);
  updateMediaSession();
});

audio.addEventListener('progress', () => {
  broadcastProgress(false);
});

audio.addEventListener('ended', () => {
  syncFromAudio();

  if (state.index + 1 < state.queue.length) {
    loadTrack(state.index + 1, true);
    return;
  }

  wantPlay = false;
  state.isPlaying = false;
  state.isLoading = false;
  state.currentTime = currentDuration();
  broadcast(false);
  updateMediaSession();
});

audio.addEventListener('error', () => {
  const fallback = fallbackUrl(state.track);

  if (!fallbackUsed && fallback && fallback !== audio.src) {
    fallbackUsed = true;
    const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const shouldResume = wantPlay;
    audio.src = fallback;
    audio.load();
    pendingSeek = resumeAt > 0 ? resumeAt : null;
    if (shouldResume) startPlayback();
    return;
  }

  wantPlay = false;
  state.isPlaying = false;
  state.isLoading = false;
  state.error = 'Не удалось загрузить аудио. Попробуйте другой микс.';
  broadcast(false);
  updateMediaSession();
});

/* ------------------------------------------------------------------ */
/* Initialization                                                      */
/* ------------------------------------------------------------------ */

async function init() {
  try {
    // Offscreen documents cannot use chrome.storage, so the service worker
    // supplies the saved session and volume.
    const response = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'player:getSession'
    });

    const savedVolume =
      response && typeof response.volume === 'number'
        ? response.volume
        : response && response.session && typeof response.session.volume === 'number'
          ? response.session.volume
          : 0.8;

    applyVolume(savedVolume, false);
    if (savedVolume > 0) lastVolume = savedVolume;

    const session = response && response.session;
    if (session && Array.isArray(session.queue) && session.queue.length) {
      state.queue = session.queue.map(normalizeTrack);
      const savedIndex = clamp(Number(session.index) || 0, 0, state.queue.length - 1);
      loadTrack(savedIndex, false);
    }
  } catch (error) {
    console.warn('PromoDJ Player: could not restore the last session', error);
  } finally {
    resolveReady();
    broadcast(true);
  }
}

setupMediaSession();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'engine') return false;

  if (message.type === 'audio:getState') {
    ready.then(() => {
      syncFromAudio();
      sendResponse(publicState(true));
    });
    return true;
  }

  if (message.type === 'audio:command') {
    ready.then(() => {
      try {
        sendResponse(handleCommand(message.command, message.payload || {}));
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      }
    });
    return true;
  }

  return false;
});

init();
