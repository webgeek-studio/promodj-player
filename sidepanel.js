'use strict';

const BASE_URL = 'https://promodj.com';
const MIXES_PATH = '/mixes';
const PAGE_CACHE_TTL = 5 * 60 * 1000;
const DEFAULT_VOLUME = 0.8;
const MAX_PAGE = 9999;

const $ = (id) => document.getElementById(id);

const els = {
  playerCard: $('playerCard'),
  cover: $('cover'),
  statusDot: $('statusDot'),
  nowKicker: $('nowKicker'),
  nowTitle: $('nowTitle'),
  nowArtist: $('nowArtist'),
  nowMeta: $('nowMeta'),
  seek: $('seek'),
  seekBuffer: $('seekBuffer'),
  seekProgress: $('seekProgress'),
  seekThumb: $('seekThumb'),
  seekTooltip: $('seekTooltip'),
  timeCurrent: $('timeCurrent'),
  timeDuration: $('timeDuration'),
  prevBtn: $('prevBtn'),
  playBtn: $('playBtn'),
  nextBtn: $('nextBtn'),
  stopBtn: $('stopBtn'),
  downloadBtn: $('downloadBtn'),
  favoriteBtn: $('favoriteBtn'),
  volume: $('volume'),
  muteBtn: $('muteBtn'),
  volumeBox: document.querySelector('.volume'),
  openPageBtn: $('openPageBtn'),
  refreshBtn: $('refreshBtn'),
  mixesTab: $('mixesTab'),
  favoritesTab: $('favoritesTab'),
  favoritesCount: $('favoritesCount'),
  pageLabel: $('pageLabel'),
  countLabel: $('countLabel'),
  pager: document.querySelector('.pager'),
  loadbar: $('loadbar'),
  listWrap: $('listWrap'),
  skeleton: $('skeleton'),
  empty: $('empty'),
  emptyTitle: $('emptyTitle'),
  emptyText: $('emptyText'),
  retryBtn: $('retryBtn'),
  trackList: $('trackList'),
  trackTemplate: $('trackTemplate'),
  prevPage: $('prevPage'),
  nextPage: $('nextPage'),
  pageNumbers: $('pageNumbers'),
  pageInput: $('pageInput'),
  jumpForm: $('jumpForm'),
  toast: $('toast')
};

const defaultPlayer = () => ({
  queueLength: 0,
  index: -1,
  track: null,
  isPlaying: false,
  isLoading: false,
  currentTime: 0,
  duration: 0,
  buffered: 0,
  volume: DEFAULT_VOLUME,
  error: null,
  engineReady: false
});

const ui = {
  page: 1,
  view: 'mixes',
  mixesScrollTop: 0,
  tracks: [],
  pagination: { current: 1, pages: [], prev: null, next: null },
  player: defaultPlayer(),
  loading: false,
  initialLoading: true,
  requestId: 0,
  abortController: null,
  cache: new Map(),
  dragging: false,
  dragRatio: null,
  pendingTrackId: null,
  pendingTimer: null,
  toastTimer: null,
  volumeTimer: null,
  lastPlayerError: null,
  lastVolume: DEFAULT_VOLUME,
  lastActiveTrackId: null,
  pageError: null,
  favorites: new Map(),
  favoritesSaveTimer: null
};

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

init();

async function init() {
  bindEvents();
  bindPlayerMessages();

  try {
    const prefs = await chrome.storage.local.get([
      'lastPage',
      'promodj.volume',
      'promodj.favorites'
    ]);
    const savedPage = Number(prefs.lastPage);
    if (Number.isFinite(savedPage) && savedPage >= 1) {
      ui.page = Math.min(MAX_PAGE, Math.floor(savedPage));
    }
    if (typeof prefs['promodj.volume'] === 'number') {
      setVolumeUI(clamp(prefs['promodj.volume'], 0, 1));
    }

    const storedFavorites = Array.isArray(prefs['promodj.favorites'])
      ? prefs['promodj.favorites']
      : [];
    storedFavorites.forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const key = favoriteKey(item);
      if (key) ui.favorites.set(key, item);
    });
  } catch {
    /* Storage is optional. */
  }

  if (ui.view === 'favorites') renderTrackList();
  updateLibraryMeta();
  updateLoadingChrome();
  updateActiveRows();
  renderPlayer();
  renderPagination();

  await Promise.allSettled([loadPlayerState(), loadPage(ui.page, { initial: true })]);
}

function bindPlayerMessages() {
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.target !== 'panel' || message.type !== 'player:state') return false;
    applyPlayerState(message.state);
    return false;
  });
}

/* ------------------------------------------------------------------ */
/* Player messaging                                                    */
/* ------------------------------------------------------------------ */

async function loadPlayerState() {
  try {
    const response = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'player:getState'
    });

    if (response && response.state) {
      applyPlayerState(response.state);
    }
    if (response && response.ok === false && response.error) {
      // A saved session is still usable for display, but playback needs the
      // hidden audio document. Do not spam the user if the browser is simply
      // restoring itself.
      console.warn('PromoDJ Player:', response.error);
    }
  } catch (error) {
    console.warn('PromoDJ Player: could not read the player state', error);
  }
}

async function sendCommand(command, payload = {}) {
  try {
    const response = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'player:command',
      command,
      payload
    });

    if (response && response.ok === false && response.error) {
      showToast(response.error);
    }
    return response;
  } catch (error) {
    showToast('Не удалось связаться с плеером. Попробуйте перезагрузить расширение.');
    return { ok: false, error: String(error) };
  }
}

function applyPlayerState(incoming) {
  if (!incoming || typeof incoming !== 'object') return;

  const previous = ui.player;
  const next = { ...defaultPlayer(), ...incoming };
  ui.player = next;

  if (next.volume !== previous.volume) {
    setVolumeUI(next.volume);
  }
  if (next.volume > 0) {
    ui.lastVolume = next.volume;
  }

  if (next.error && next.error !== ui.lastPlayerError) {
    showToast(next.error);
  }
  ui.lastPlayerError = next.error || null;

  if (ui.pendingTrackId && next.track && favoriteKey(next.track) === ui.pendingTrackId && !next.isLoading) {
    clearPendingTrack();
  }

  const trackChanged = favoriteKey(previous.track) !== favoriteKey(next.track);
  renderPlayer();
  updateActiveRows();

  if (trackChanged && next.track) {
    scrollActiveIntoView();
  }
  ui.lastActiveTrackId = next.track ? favoriteKey(next.track) : null;

  document.title = next.track
    ? `${next.isPlaying ? '▶' : '❚❚'} ${next.track.name || next.track.title} — PromoDJ Player`
    : 'PromoDJ Player';
}

/* ------------------------------------------------------------------ */
/* Page loading                                                        */
/* ------------------------------------------------------------------ */

async function loadPage(page, options = {}) {
  const { initial = false, force = false } = options;
  const requestedPage = sanitizePage(page);

  if (ui.abortController) ui.abortController.abort();
  ui.abortController = null;
  const requestId = ++ui.requestId;

  if (!force) {
    const cached = ui.cache.get(requestedPage);
    if (cached && Date.now() - cached.timestamp < PAGE_CACHE_TTL) {
      applyPage(cached.data);
      setLoading(false);
      return;
    }
  }

  const controller = new AbortController();
  ui.abortController = controller;

  ui.pageError = null;
  ui.initialLoading = initial && !ui.tracks.length;
  setLoading(true);

  try {
    const html = await fetchMixesHtml(requestedPage, controller.signal);
    if (requestId !== ui.requestId) return;

    const data = parseMixesPage(html, requestedPage);

    if (!data.tracks.length && !data.page) {
      const error = new Error('Не удалось разобрать страницу PromoDJ.');
      error.code = 'PARSE';
      throw error;
    }

    ui.cache.set(data.page, { data, timestamp: Date.now() });
    applyPage(data);

    try {
      await chrome.storage.local.set({ lastPage: data.page });
    } catch {
      /* Ignore. */
    }
  } catch (error) {
    if (requestId !== ui.requestId) return;
    if (error && error.name === 'AbortError') return;

    const notFound = error && error.code === 'NOT_FOUND';

    if (initial && notFound && requestedPage !== 1) {
      showToast('Эта страница не найдена. Открываю первую.');
      setLoading(false);
      await loadPage(1, { initial: true });
      return;
    }

    if (notFound) {
      showToast('Такой страницы на PromoDJ нет. Попробуйте номер меньше.');
    } else {
      const message = humanizeLoadError(error);
      showToast(message);
      if (!ui.tracks.length) {
        ui.pageError = message;
        if (ui.view === 'mixes') {
          showEmpty('Не удалось загрузить', message, true);
        } else {
          updateLoadingChrome();
        }
      }
    }
  } finally {
    if (requestId === ui.requestId) {
      ui.initialLoading = false;
      setLoading(false);
    }
  }
}

function sanitizePage(value) {
  const page = Math.floor(Number(value));
  if (!Number.isFinite(page) || page < 1) return 1;
  return Math.min(MAX_PAGE, page);
}

async function fetchMixesHtml(page, signal) {
  // Chrome 116+ supports both AbortSignal.timeout and AbortSignal.any.
  const timeoutSignal = AbortSignal.timeout(20000);
  const combinedSignal = AbortSignal.any
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  const response = await fetch(`${BASE_URL}${MIXES_PATH}?page=${page}`, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    signal: combinedSignal,
    headers: {
      Accept: 'text/html,application/xhtml+xml'
    }
  });

  if (response.status === 404) {
    const error = new Error('Страница не найдена.');
    error.code = 'NOT_FOUND';
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`PromoDJ ответил ${response.status}.`);
    error.code = 'HTTP';
    error.status = response.status;
    throw error;
  }
  return await response.text();
}

function humanizeLoadError(error) {
  if (!error) return 'Неизвестная ошибка.';
  if (error.code === 'HTTP') {
    if (error.status === 403) return 'PromoDJ временно закрыл доступ. Попробуйте позже.';
    if (error.status === 429) return 'Слишком много запросов. Подождите немного.';
    return `PromoDJ ответил ошибкой ${error.status}. Попробуйте ещё раз.`;
  }
  if (error.name === 'TimeoutError') return 'PromoDJ не ответил вовремя. Попробуйте ещё раз.';
  if (error.name === 'AbortError') return 'Загрузка прервана.';
  if (error.code === 'PARSE') return 'Структура страницы изменилась. Не удалось найти миксы.';
  return 'Не удалось загрузить страницу. Проверьте интернет и повторите.';
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

function parseMixesPage(html, fallbackPage) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const container = doc.querySelector('.content_twice');
  const nodes = Array.from(
    (container || doc).querySelectorAll('.track2')
  );

  if (!container && !nodes.length) {
    const error = new Error('Контейнер content_twice не найден.');
    error.code = 'PARSE';
    throw error;
  }

  const tracks = nodes
    .map((node, index) => parseTrack(node, index, fallbackPage))
    .filter(Boolean);

  const pagination = parsePagination(doc, fallbackPage);

  return {
    page: pagination.current || fallbackPage,
    tracks,
    pagination
  };
}

function parseTrack(node, index, page) {
  const titleLink =
    node.querySelector('.title a[href]') ||
    node.querySelector('a.invert[href]') ||
    node.querySelector('.title a');

  const fullTitle = normalizeSpace(titleLink ? titleLink.textContent : '') || `Микс ${index + 1}`;
  const href = promodjUrl(titleLink && titleLink.getAttribute('href'));

  let id = '';
  const amba = titleLink ? titleLink.getAttribute('amba') || '' : '';
  const ambaMatch = amba.match(/file:(\d+)/i);
  if (ambaMatch) id = ambaMatch[1];

  if (!id && href) {
    const hrefMatch = href.match(/\/(\d{5,})(?:[\/?#]|$)/);
    if (hrefMatch) id = hrefMatch[1];
  }

  if (!id) {
    const playerNode = node.querySelector('.player[id^="fpp"], [id^="fpp"]');
    const playerMatch = playerNode && playerNode.id.match(/^fpp(\d+)$/);
    if (playerMatch) id = playerMatch[1];
  }

  if (!id) {
    const scripts = Array.from(node.querySelectorAll('script'))
      .map((script) => script.textContent)
      .join(' ');
    const scriptMatch = scripts.match(/CORE\.Player\([^,]+,\s*[^,]+,\s*(\d+)/);
    if (scriptMatch) id = scriptMatch[1];
  }

  const durationLabel = normalizeSpace(
    textOf(node.querySelector('.player_standard_tool__time'))
  );

  const styles = normalizeSpace(
    textOf(node.querySelector('.player_standard_tool__styles'))
  );

  const bpm = normalizeSpace(
    textOf(node.querySelector('.player_standard_tool__bpm'))
  );

  const listens = normalizeSpace(
    textOf(node.querySelector('.player_standard_tool__play'))
  );

  const sourceLink = node.querySelector(
    'a.player_standard_tool__bitrate, .player_standard_tool__bitrate a, .player_standard_tool__bitrate'
  );
  const sourceHref = promodjUrl(sourceLink && sourceLink.getAttribute('href'));
  const bitrate = normalizeSpace(textOf(sourceLink));

  const downloadLink = node.querySelector(
    'a.player_standard_tool__downloads, .player_standard_tool__downloads a, .player_standard_tool__downloads'
  );
  const downloadHref = promodjUrl(downloadLink && downloadLink.getAttribute('href'));

  const prelistenUrl = id ? `${BASE_URL}/prelisten/${id}/stream.mp3` : '';
  const streamUrl = sourceHref || downloadHref || prelistenUrl;
  const fallbackUrl = prelistenUrl && prelistenUrl !== streamUrl ? prelistenUrl : '';

  if (!id && !streamUrl) return null;

  const titleParts = splitTitle(fullTitle);
  const artist =
    titleParts.artist && titleParts.artist !== 'PromoDJ'
      ? titleParts.artist
      : usernameFromHref(href) || 'PromoDJ';

  return {
    id,
    title: fullTitle,
    artist,
    name: titleParts.name,
    styles,
    bitrate,
    bpm,
    listens,
    durationLabel,
    durationSeconds: parseDurationLabel(durationLabel),
    href,
    streamUrl,
    fallbackUrl,
    downloadUrl: downloadHref,
    page
  };
}

function parsePagination(doc, fallbackPage) {
  const nav = doc.querySelector('.Navigator') || doc.querySelector('nav');
  const currentNode = nav && nav.querySelector('.NavigatorCurrentPage');
  const current = (currentNode && Number(currentNode.getAttribute('page'))) || fallbackPage;

  const pages = new Set([current]);
  let prev = null;
  let next = null;

  if (nav) {
    nav.querySelectorAll('a[href*="page="]').forEach((link) => {
      const linkPage = pageFromHref(link.getAttribute('href'));
      if (linkPage) pages.add(linkPage);
    });

    const prevLink = nav.querySelector('#previous_page');
    const nextLink = nav.querySelector('#next_page');
    prev = pageFromHref(prevLink && prevLink.getAttribute('href'));
    next = pageFromHref(nextLink && nextLink.getAttribute('href'));
  }

  return {
    current,
    pages: Array.from(pages).sort((a, b) => a - b),
    prev,
    next
  };
}

function pageFromHref(href) {
  if (!href) return null;
  try {
    const url = new URL(href, BASE_URL + '/');
    const page = Number(url.searchParams.get('page'));
    return Number.isFinite(page) && page >= 1 ? Math.floor(page) : null;
  } catch {
    return null;
  }
}

function promodjUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value, BASE_URL + '/');
    if (url.protocol !== 'https:') return '';
    if (url.hostname !== 'promodj.com' && !url.hostname.endsWith('.promodj.com')) return '';
    return url.href;
  } catch {
    return '';
  }
}

function textOf(node) {
  return node ? node.textContent : '';
}

function normalizeSpace(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function splitTitle(fullTitle) {
  const title = normalizeSpace(fullTitle);
  const match = title.match(/^(.*?)\s+[—–-]\s+(.+)$/);
  if (match && match[1].length <= 80) {
    return {
      artist: match[1].trim(),
      name: match[2].trim()
    };
  }
  return {
    artist: 'PromoDJ',
    name: title
  };
}

function usernameFromHref(href) {
  if (!href) return '';
  try {
    const url = new URL(href);
    const parts = url.pathname.split('/').filter(Boolean);
    if (!parts.length) return '';

    const candidate = decodeURIComponent(parts[0]).trim();
    const reserved = new Set([
      'mixes',
      'tracks',
      'remixes',
      'podcasts',
      'lives',
      'promos',
      'radioshows',
      'videos',
      'music',
      'people',
      'top100',
      'forum',
      'shop'
    ]);

    if (!candidate || reserved.has(candidate.toLowerCase())) return '';
    return candidate;
  } catch {
    return '';
  }
}

function parseDurationLabel(label) {
  const parts = String(label || '')
    .trim()
    .split(':')
    .map((part) => Number(part));

  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function applyPage(data) {
  ui.page = data.page;
  ui.pagination = data.pagination;
  ui.tracks = data.tracks;
  ui.initialLoading = false;
  ui.pageError = null;

  if (ui.view === 'favorites') {
    // The mixes page may load in the background while the user is browsing
    // favorites. Do not touch the local favorites list in that case.
    updateLibraryMeta();
    updateLoadingChrome();
    renderPagination();
    renderPlayer();
    updateActiveRows();
    return;
  }

  renderTrackList();
  els.listWrap.scrollTop = 0;
  updateLibraryMeta();
  updateLoadingChrome();
  renderPagination();
  renderPlayer();
  updateActiveRows();

  requestAnimationFrame(() => {
    if (ui.player.track) scrollActiveIntoView();
  });
}

function renderTrackList() {
  els.trackList.replaceChildren();
  els.trackList.classList.toggle('is-favorites', ui.view === 'favorites');

  const tracks = viewTracks();
  if (!tracks.length) return;

  const fragment = document.createDocumentFragment();

  tracks.forEach((track, index) => {
    const row = els.trackTemplate.content.firstElementChild.cloneNode(true);
    row.dataset.id = favoriteKey(track) || `page-${ui.page}-${index}`;
    row.dataset.index = String(index);

    const button = row.querySelector('.track-btn');
    row.querySelector('.track-artist').textContent = track.artist || 'PromoDJ';
    row.querySelector('.track-title').textContent = track.name || track.title;
    row.querySelector('.track-duration').textContent =
      track.durationLabel || formatTime(track.durationSeconds);

    const meta = buildTrackMeta(track);
    const metaNode = row.querySelector('.track-meta');
    metaNode.textContent = meta;
    metaNode.hidden = !meta;

    button.title = `${track.title}${track.durationLabel ? ` · ${track.durationLabel}` : ''}`;
    button.setAttribute(
      'aria-label',
      `${track.title}${track.durationLabel ? `, ${track.durationLabel}` : ''}`
    );
    button.addEventListener('click', () => activateTrack(track));

    const removeButton = row.querySelector('.track-remove');
    removeButton.title = `Убрать из избранного: ${track.title || track.name}`;
    removeButton.setAttribute('aria-label', removeButton.title);
    removeButton.addEventListener('click', (event) => {
      event.stopPropagation();
      removeFavorite(track);
    });

    fragment.append(row);
  });

  els.trackList.append(fragment);
}

function buildTrackMeta(track) {
  const parts = [];
  if (track.styles) parts.push(track.styles);
  if (track.bitrate) parts.push(`${track.bitrate} kbps`);
  if (track.bpm) parts.push(`${track.bpm} BPM`);
  return parts.join(' · ');
}

function renderPagination() {
  const isFavorites = ui.view === 'favorites';
  els.pager.hidden = isFavorites;
  if (isFavorites) return;

  const { current, pages, prev, next } = ui.pagination;
  els.pageNumbers.replaceChildren();

  const visiblePages = pages.length ? pages : [current];

  visiblePages.forEach((page) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `page-chip${page === current ? ' is-active' : ''}`;
    button.dataset.page = String(page);
    button.textContent = String(page);
    button.title = `Страница ${page}`;
    button.disabled = ui.loading;
    els.pageNumbers.append(button);
  });

  els.prevPage.disabled = ui.loading || !prev;
  els.nextPage.disabled = ui.loading || !next;

  if (document.activeElement !== els.pageInput) {
    els.pageInput.value = String(current);
  }

  requestAnimationFrame(() => {
    const active = els.pageNumbers.querySelector('.is-active');
    if (!active) return;
    const target = active.offsetLeft - els.pageNumbers.clientWidth / 2 + active.offsetWidth / 2;
    els.pageNumbers.scrollLeft = Math.max(0, target);
  });
}

function updateLibraryMeta() {
  els.pageLabel.textContent = `стр. ${ui.page}`;

  const isFavorites = ui.view === 'favorites';
  const favorites = favoriteTracks().length;
  const count = isFavorites ? favorites : ui.tracks.length;

  els.favoritesCount.textContent = String(favorites);
  els.favoritesTab.title = `Избранное: ${favorites}`;
  els.favoritesTab.setAttribute('aria-label', `Избранное, ${favorites}`);
  els.mixesTab.classList.toggle('is-active', !isFavorites);
  els.favoritesTab.classList.toggle('is-active', isFavorites);
  els.mixesTab.setAttribute('aria-selected', String(!isFavorites));
  els.favoritesTab.setAttribute('aria-selected', String(isFavorites));

  els.countLabel.textContent = count
    ? `${count} ${plural(count, ['микс', 'микса', 'миксов'])}`
    : '';

  const openTitle = `Открыть страницу ${ui.page} на PromoDJ`;
  els.openPageBtn.title = openTitle;
  els.openPageBtn.setAttribute('aria-label', openTitle);
}

function renderPlayer() {
  const player = ui.player;
  const track = player.track;
  const duration = playerDuration();

  els.playerCard.classList.toggle('is-playing', Boolean(player.isPlaying));
  els.playerCard.classList.toggle('is-empty', !track);
  els.cover.classList.toggle('is-playing', Boolean(player.isPlaying));
  els.statusDot.classList.toggle('is-playing', Boolean(player.isPlaying));

  if (!track) {
    els.nowKicker.textContent = 'PROMODJ MIXES';
    els.nowTitle.textContent = 'Ничего не играет';
    els.nowTitle.removeAttribute('title');
    els.nowArtist.textContent = 'Выберите микс в списке';
    els.nowMeta.textContent = 'Пагинация, перемотка и фоновое воспроизведение';
    els.statusDot.title = 'Плеер неактивен';
  } else {
    els.nowKicker.textContent = player.isLoading
      ? 'ЗАГРУЗКА'
      : player.isPlaying
        ? 'СЕЙЧАС ИГРАЕТ'
        : 'НА ПАУЗЕ';

    els.nowTitle.textContent = track.name || track.title;
    els.nowTitle.title = track.title;
    els.nowArtist.textContent = track.artist || 'PromoDJ';
    els.nowMeta.textContent = buildTrackMeta(track);
    els.statusDot.title = player.isPlaying ? 'Играет' : 'Пауза';
  }

  const hasTrack = Boolean(track);
  const canDownload = Boolean(currentDownloadUrl());
  els.playBtn.disabled = !hasTrack;
  els.prevBtn.disabled = !hasTrack;
  els.nextBtn.disabled = !hasTrack;
  els.stopBtn.disabled = !hasTrack;
  els.downloadBtn.disabled = !canDownload;
  els.downloadBtn.title = canDownload
    ? 'Скачать микс'
    : hasTrack
      ? 'Скачивание недоступно'
      : 'Скачать микс';
  els.downloadBtn.setAttribute('aria-label', els.downloadBtn.title);

  const favorite = Boolean(track && ui.favorites.has(favoriteKey(track)));
  els.favoriteBtn.disabled = !hasTrack;
  els.favoriteBtn.classList.toggle('is-favorite', favorite);
  els.favoriteBtn.setAttribute('aria-pressed', String(favorite));
  const favoriteTitle = favorite
    ? 'Убрать из избранного'
    : 'Добавить в избранное';
  els.favoriteBtn.title = favoriteTitle;
  els.favoriteBtn.setAttribute('aria-label', favoriteTitle);

  els.playBtn.classList.toggle('is-playing', Boolean(player.isPlaying));
  els.playBtn.classList.toggle('is-loading', Boolean(player.isLoading));
  els.playBtn.setAttribute('aria-label', player.isPlaying ? 'Пауза' : 'Играть');
  els.playBtn.title = player.isPlaying ? 'Пауза' : 'Играть';

  if (!ui.dragging) {
    updateSeekUI(player.currentTime, duration, player.buffered);
  } else {
    els.timeDuration.textContent = formatTime(duration);
  }
}

function updateSeekUI(current, duration, buffered, ratioOverride) {
  const safeDuration = Number(duration) || 0;
  const safeCurrent = clamp(Number(current) || 0, 0, safeDuration || Number(current) || 0);
  const ratio =
    typeof ratioOverride === 'number'
      ? clamp(ratioOverride, 0, 1)
      : safeDuration > 0
        ? clamp(safeCurrent / safeDuration, 0, 1)
        : 0;
  const percent = ratio * 100;

  els.seekProgress.style.width = `${percent}%`;
  els.seekThumb.style.left = `${percent}%`;
  els.seekBuffer.style.width = `${clamp(Number(buffered) || 0, 0, 1) * 100}%`;
  els.timeCurrent.textContent = formatTime(safeCurrent);
  els.timeDuration.textContent = formatTime(safeDuration);

  els.seek.setAttribute('aria-valuemin', '0');
  els.seek.setAttribute('aria-valuemax', String(Math.round(safeDuration)));
  els.seek.setAttribute('aria-valuenow', String(Math.round(safeCurrent)));
  els.seek.setAttribute(
    'aria-valuetext',
    `${formatTime(safeCurrent)} из ${formatTime(safeDuration)}`
  );
}

function updateActiveRows() {
  const currentKey = favoriteKey(ui.player.track);
  const rows = els.trackList.querySelectorAll('.track');

  rows.forEach((row) => {
    const active = Boolean(currentKey && row.dataset.id === currentKey);
    const pending = Boolean(ui.pendingTrackId && row.dataset.id === ui.pendingTrackId);
    row.classList.toggle('is-active', active);
    row.classList.toggle('is-playing', active && ui.player.isPlaying);
    row.classList.toggle('is-pending', pending && !active);
    row.setAttribute('aria-current', active ? 'true' : 'false');
  });
}

function scrollActiveIntoView() {
  const key = favoriteKey(ui.player.track);
  if (!key) return;

  const active = els.trackList.querySelector(
    `.track[data-id="${cssEscape(key)}"]`
  );
  if (active) {
    active.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

/* ------------------------------------------------------------------ */
/* Track actions                                                       */
/* ------------------------------------------------------------------ */

function activateTrack(track) {
  const key = favoriteKey(track);
  if (!key) return;

  const current = ui.player.track;
  const sameTrack = current && favoriteKey(current) === key;

  if (sameTrack) {
    if (ui.player.isLoading && !ui.player.isPlaying) return;
    sendCommand('toggle');
    return;
  }

  const queue = viewTracks();
  const index = queue.findIndex((item) => favoriteKey(item) === key);
  if (index < 0) return;

  ui.pendingTrackId = key;
  clearTimeout(ui.pendingTimer);
  ui.pendingTimer = setTimeout(clearPendingTrack, 8000);

  // Immediate feedback while the audio document wakes up.
  ui.player = {
    ...ui.player,
    track,
    index,
    duration: track.durationSeconds || 0,
    currentTime: 0,
    buffered: 0,
    isPlaying: false,
    isLoading: true,
    error: null,
    queueLength: queue.length
  };
  renderPlayer();
  updateActiveRows();

  sendCommand('playQueue', {
    tracks: queue,
    index
  });
}

function clearPendingTrack() {
  ui.pendingTrackId = null;
  clearTimeout(ui.pendingTimer);
  updateActiveRows();
}

let downloadInProgress = false;

async function handleDownload() {
  const track = ui.player.track;
  if (!track) return;

  const downloadUrl = currentDownloadUrl();
  if (!downloadUrl) {
    showToast('Скачивание этого микса недоступно.');
    return;
  }
  if (downloadInProgress) return;

  downloadInProgress = true;
  els.downloadBtn.disabled = true;

  try {
    const response = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'player:download',
      url: downloadUrl,
      filename: `${track.title}.mp3`
    });

    if (response && response.ok) {
      showToast(`Скачивание началось: ${track.title}`);
    } else {
      showToast((response && response.error) || 'Не удалось начать скачивание.');
    }
  } catch {
    showToast('Не удалось начать скачивание.');
  } finally {
    downloadInProgress = false;
    renderPlayer();
  }
}

function favoriteKey(track) {
  if (!track) return '';
  return String(track.id || track.href || track.title || '').trim();
}

function favoriteTracks() {
  return Array.from(ui.favorites.values())
    .filter((item) => item && favoriteKey(item))
    .sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0));
}

function viewTracks() {
  return ui.view === 'favorites' ? favoriteTracks() : ui.tracks;
}

function currentTrackFull() {
  const track = ui.player.track;
  if (!track) return null;

  const pageTrack = ui.tracks.find((item) => item.id && item.id === track.id);
  return {
    ...(pageTrack || {}),
    ...track,
    downloadUrl: track.downloadUrl || (pageTrack && pageTrack.downloadUrl) || ''
  };
}

function favoriteSnapshot(track) {
  return {
    id: String(track.id || ''),
    title: String(track.title || ''),
    artist: String(track.artist || ''),
    name: String(track.name || ''),
    styles: String(track.styles || ''),
    bitrate: String(track.bitrate || ''),
    bpm: String(track.bpm || ''),
    durationLabel: String(track.durationLabel || ''),
    durationSeconds: Number(track.durationSeconds) || 0,
    href: String(track.href || ''),
    streamUrl: String(track.streamUrl || ''),
    fallbackUrl: String(track.fallbackUrl || ''),
    downloadUrl: String(track.downloadUrl || ''),
    page: Number(track.page) || ui.page,
    addedAt: Date.now()
  };
}

function persistFavorites() {
  clearTimeout(ui.favoritesSaveTimer);
  ui.favoritesSaveTimer = setTimeout(() => {
    const list = Array.from(ui.favorites.values())
      .filter((item) => item && favoriteKey(item))
      .sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0))
      .slice(0, 500);

    chrome.storage.local.set({ 'promodj.favorites': list }).catch(() => {
      showToast('Не удалось сохранить избранное.');
    });
  }, 60);
}

function handleFavorite() {
  const track = ui.player.track;
  if (!track) return;

  const key = favoriteKey(track);
  if (!key) {
    showToast('Не удалось определить микс для избранного.');
    return;
  }

  const wasFavorite = ui.favorites.has(key);

  if (wasFavorite) {
    ui.favorites.delete(key);
    showToast('Удалено из избранного.');
  } else {
    const fullTrack = currentTrackFull();
    if (!fullTrack) return;
    ui.favorites.set(key, favoriteSnapshot(fullTrack));
    showToast('Добавлено в избранное.');
  }

  renderPlayer();
  updateLibraryMeta();
  persistFavorites();

  if (ui.view === 'favorites') {
    renderTrackList();
    updateEmptyState();
    updateActiveRows();

    if (!wasFavorite) {
      requestAnimationFrame(() => scrollActiveIntoView());
    }
  }

  if (!wasFavorite) {
    els.favoriteBtn.classList.remove('is-popping');
    void els.favoriteBtn.offsetWidth;
    els.favoriteBtn.classList.add('is-popping');
    setTimeout(() => els.favoriteBtn.classList.remove('is-popping'), 320);
  }
}

/* ------------------------------------------------------------------ */
/* Progress / seek                                                     */
/* ------------------------------------------------------------------ */

function playerDuration() {
  const player = ui.player;
  if (player.duration > 0) return player.duration;
  if (player.track && player.track.durationSeconds > 0) return player.track.durationSeconds;
  return 0;
}

function currentDownloadUrl() {
  const track = ui.player.track;
  if (!track) return '';
  if (track.downloadUrl) return track.downloadUrl;

  const currentPageTrack = ui.tracks.find((item) => item.id && item.id === track.id);
  return currentPageTrack && currentPageTrack.downloadUrl
    ? currentPageTrack.downloadUrl
    : '';
}

function ratioFromPointer(event) {
  const rect = els.seek.getBoundingClientRect();
  if (!rect.width) return 0;
  return clamp((event.clientX - rect.left) / rect.width, 0, 1);
}

function handleSeekPointerDown(event) {
  const duration = playerDuration();
  if (!ui.player.track || duration <= 0) return;

  event.preventDefault();
  els.seek.focus({ preventScroll: true });
  ui.dragging = true;
  ui.dragRatio = ratioFromPointer(event);
  els.seek.classList.add('is-dragging');
  els.seek.setPointerCapture(event.pointerId);
  previewSeek(ui.dragRatio);
}

function handleSeekPointerMove(event) {
  const duration = playerDuration();
  if (!ui.player.track || duration <= 0) {
    hideSeekTooltip();
    return;
  }

  const ratio = ratioFromPointer(event);
  showSeekTooltip(ratio, event.clientX);

  if (!ui.dragging) return;
  ui.dragRatio = ratio;
  previewSeek(ratio);
}

function handleSeekPointerUp(event) {
  if (!ui.dragging) return;

  const duration = playerDuration();
  const ratio = typeof ui.dragRatio === 'number' ? ui.dragRatio : ratioFromPointer(event);

  ui.dragging = false;
  ui.dragRatio = null;
  els.seek.classList.remove('is-dragging');
  hideSeekTooltip();

  if (els.seek.hasPointerCapture(event.pointerId)) {
    els.seek.releasePointerCapture(event.pointerId);
  }

  const time = ratio * duration;
  ui.player.currentTime = time;
  updateSeekUI(time, duration, ui.player.buffered);
  sendCommand('seek', { time });
}

function previewSeek(ratio) {
  const duration = playerDuration();
  updateSeekUI(ratio * duration, duration, ui.player.buffered, ratio);
}

function showSeekTooltip(ratio, clientX) {
  const duration = playerDuration();
  if (!duration) {
    hideSeekTooltip();
    return;
  }

  const rect = els.seek.getBoundingClientRect();
  const left = clamp(clientX - rect.left, 12, rect.width - 12);
  els.seekTooltip.textContent = formatTime(ratio * duration);
  els.seekTooltip.style.left = `${left}px`;
  els.seekTooltip.hidden = false;
}

function hideSeekTooltip() {
  els.seekTooltip.hidden = true;
}

function handleSeekKeyDown(event) {
  const duration = playerDuration();
  if (!ui.player.track || duration <= 0) return;

  let next = null;
  if (event.key === 'ArrowLeft') next = ui.player.currentTime - 5;
  else if (event.key === 'ArrowRight') next = ui.player.currentTime + 5;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = duration;
  else return;

  event.preventDefault();
  next = clamp(next, 0, duration);
  ui.player.currentTime = next;
  updateSeekUI(next, duration, ui.player.buffered);
  sendCommand('seek', { time: next });
}

/* ------------------------------------------------------------------ */
/* Volume                                                              */
/* ------------------------------------------------------------------ */

function setVolumeUI(volume) {
  const safe = clamp(Number(volume) || 0, 0, 1);
  const percent = Math.round(safe * 100);
  els.volume.value = String(percent);
  els.volume.style.setProperty('--vol', `${percent}%`);
  els.volumeBox.classList.toggle('is-muted', safe === 0);
  els.muteBtn.title = safe === 0 ? 'Включить звук' : 'Выключить звук';
  els.muteBtn.setAttribute('aria-label', safe === 0 ? 'Включить звук' : 'Выключить звук');
  if (safe > 0) ui.lastVolume = safe;
}

function handleVolumeInput() {
  const volume = Number(els.volume.value) / 100;
  setVolumeUI(volume);
  ui.player.volume = volume;

  clearTimeout(ui.volumeTimer);
  ui.volumeTimer = setTimeout(() => {
    sendCommand('volume', { volume });
    chrome.storage.local.set({ 'promodj.volume': volume }).catch(() => {});
  }, 60);
}

function handleVolumeChange() {
  clearTimeout(ui.volumeTimer);
  const volume = Number(els.volume.value) / 100;
  sendCommand('volume', { volume });
  chrome.storage.local.set({ 'promodj.volume': volume }).catch(() => {});
}

function handleMute() {
  sendCommand('mute');
}

/* ------------------------------------------------------------------ */
/* Empty / loading states                                              */
/* ------------------------------------------------------------------ */

function setLoading(loading) {
  ui.loading = loading;

  els.refreshBtn.classList.toggle('is-spinning', loading);
  updateLoadingChrome();
  renderPagination();
}

function updateLoadingChrome() {
  const mixesBusy = ui.loading && ui.view === 'mixes';
  els.loadbar.hidden = !mixesBusy;
  els.listWrap.setAttribute('aria-busy', mixesBusy ? 'true' : 'false');

  const showSkeleton = mixesBusy && ui.initialLoading && !ui.tracks.length;
  els.skeleton.hidden = !showSkeleton;

  if (showSkeleton) {
    els.trackList.hidden = true;
    els.empty.hidden = true;
    return;
  }

  updateEmptyState();
}

function updateEmptyState() {
  const isFavorites = ui.view === 'favorites';
  els.empty.classList.toggle('is-favorites', isFavorites);

  if (isFavorites) {
    els.skeleton.hidden = true;
    const favorites = favoriteTracks();

    if (favorites.length) {
      els.empty.hidden = true;
      els.trackList.hidden = false;
      els.retryBtn.hidden = true;
      return;
    }

    els.trackList.hidden = true;
    els.empty.hidden = false;
    els.emptyTitle.textContent = 'В избранном пока пусто';
    els.emptyText.textContent = 'Нажмите на сердечко в плеере, чтобы сохранить микс.';
    els.retryBtn.hidden = true;
    return;
  }

  if (ui.loading && ui.initialLoading && !ui.tracks.length) {
    els.empty.hidden = true;
    return;
  }

  els.skeleton.hidden = true;

  if (ui.tracks.length) {
    els.empty.hidden = true;
    els.trackList.hidden = false;
    els.retryBtn.hidden = true;
    return;
  }

  if (ui.pageError) {
    els.trackList.hidden = true;
    els.empty.hidden = false;
    els.emptyTitle.textContent = 'Не удалось загрузить';
    els.emptyText.textContent = ui.pageError;
    els.retryBtn.hidden = false;
    return;
  }

  els.trackList.hidden = true;
  els.empty.hidden = false;
  els.emptyTitle.textContent = 'На этой странице пусто';
  els.emptyText.textContent = 'Попробуйте соседнюю страницу или обновите список.';
  els.retryBtn.hidden = false;
}

function showEmpty(title, text, retry) {
  els.skeleton.hidden = true;
  els.trackList.hidden = true;
  els.empty.hidden = false;
  els.emptyTitle.textContent = title;
  els.emptyText.textContent = text;
  els.retryBtn.hidden = !retry;
}

/* ------------------------------------------------------------------ */
/* Pagination                                                          */
/* ------------------------------------------------------------------ */

function goToPage(page) {
  const nextPage = sanitizePage(page);
  if (nextPage === ui.page && ui.tracks.length && !ui.loading) {
    refreshCurrentPage();
    return;
  }
  loadPage(nextPage, { initial: !ui.tracks.length && !ui.loading });
}

function refreshCurrentPage() {
  if (ui.loading) return;
  ui.cache.delete(ui.page);
  loadPage(ui.page, { initial: false, force: true });
}

async function openCurrentPage() {
  try {
    const response = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'player:openPage',
      page: sanitizePage(ui.page)
    });

    if (response && response.ok === false) {
      showToast(response.error || 'Не удалось открыть страницу в браузере.');
    }
  } catch {
    showToast('Не удалось открыть страницу в браузере.');
  }
}

function switchView(view) {
  if (view !== 'mixes' && view !== 'favorites') return;
  if (view === ui.view) return;

  if (ui.view === 'mixes') {
    ui.mixesScrollTop = els.listWrap.scrollTop || 0;
  }

  ui.view = view;
  renderTrackList();
  updateLibraryMeta();
  updateLoadingChrome();
  renderPagination();
  updateActiveRows();

  if (view === 'mixes') {
    els.listWrap.scrollTop = ui.mixesScrollTop || 0;
  } else {
    els.listWrap.scrollTop = 0;
    requestAnimationFrame(() => {
      if (ui.favorites.has(favoriteKey(ui.player.track))) {
        scrollActiveIntoView();
      }
    });
  }
}

function removeFavorite(track) {
  const key = favoriteKey(track);
  if (!key || !ui.favorites.has(key)) return;

  ui.favorites.delete(key);
  persistFavorites();
  showToast('Удалено из избранного.');

  renderPlayer();
  updateLibraryMeta();

  if (ui.view === 'favorites') {
    renderTrackList();
    updateEmptyState();
    updateActiveRows();
  } else {
    updateActiveRows();
  }
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function bindEvents() {
  els.playBtn.addEventListener('click', () => sendCommand('toggle'));
  els.prevBtn.addEventListener('click', () => sendCommand('prev'));
  els.nextBtn.addEventListener('click', () => sendCommand('next'));
  els.stopBtn.addEventListener('click', () => sendCommand('stop'));
  els.downloadBtn.addEventListener('click', handleDownload);
  els.favoriteBtn.addEventListener('click', handleFavorite);

  els.seek.addEventListener('pointerdown', handleSeekPointerDown);
  els.seek.addEventListener('pointermove', handleSeekPointerMove);
  els.seek.addEventListener('pointerup', handleSeekPointerUp);
  els.seek.addEventListener('pointercancel', handleSeekPointerUp);
  els.seek.addEventListener('pointerleave', () => {
    if (!ui.dragging) hideSeekTooltip();
  });
  els.seek.addEventListener('keydown', handleSeekKeyDown);

  els.volume.addEventListener('input', handleVolumeInput);
  els.volume.addEventListener('change', handleVolumeChange);
  els.muteBtn.addEventListener('click', handleMute);

  els.openPageBtn.addEventListener('click', openCurrentPage);
  els.refreshBtn.addEventListener('click', refreshCurrentPage);
  els.mixesTab.addEventListener('click', () => switchView('mixes'));
  els.favoritesTab.addEventListener('click', () => switchView('favorites'));
  els.retryBtn.addEventListener('click', () => {
    if (ui.tracks.length) refreshCurrentPage();
    else loadPage(ui.page, { initial: true, force: true });
  });

  els.prevPage.addEventListener('click', () => {
    if (ui.pagination.prev) goToPage(ui.pagination.prev);
  });
  els.nextPage.addEventListener('click', () => {
    if (ui.pagination.next) goToPage(ui.pagination.next);
  });

  els.pageNumbers.addEventListener('click', (event) => {
    const button = event.target.closest('.page-chip');
    if (!button || button.disabled) return;
    const page = Number(button.dataset.page);
    if (page) goToPage(page);
  });

  els.jumpForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = Number(els.pageInput.value);
    if (!Number.isFinite(value) || value < 1) {
      showToast('Введите номер страницы.');
      els.pageInput.focus();
      return;
    }
    goToPage(value);
    els.pageInput.blur();
  });

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    const tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    if (event.code === 'Space' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.target === document.body) {
        event.preventDefault();
        sendCommand('toggle');
      }
    }
  });
}

/* ------------------------------------------------------------------ */
/* Misc                                                                */
/* ------------------------------------------------------------------ */

function showToast(message, timeout = 4200) {
  if (!message) return;
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, timeout);
}

function formatTime(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function plural(number, forms) {
  const abs = Math.abs(number) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function cssEscape(value) {
  if (window.CSS && CSS.escape) return CSS.escape(value);
  return String(value).replace(/["\\]/g, '\\$&');
}
