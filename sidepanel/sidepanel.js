const MSG = {
  OPEN_PROFILE_PHOTOS: 'OPEN_PROFILE_PHOTOS',
  PHOTOS_LOADED: 'PHOTOS_LOADED',
  LOAD_ALBUM: 'LOAD_ALBUM',
  OPEN_IN_TAB: 'OPEN_IN_TAB',
  RESOLVE_FAILED: 'RESOLVE_FAILED',
  ALBUM_FOUND: 'ALBUM_FOUND',
  RESOLVE_IN_IFRAME: 'RESOLVE_IN_IFRAME',
  PANEL_READY: 'PANEL_READY',
  GET_SESSION: 'GET_SESSION',
  SHOW_WELCOME: 'SHOW_WELCOME',
  DEBUG_INFO: 'DEBUG_INFO',
  RESET_EXTENSION: 'RESET_EXTENSION',
};

const IFRAME_TIMEOUT_MS = 8000;
const LOADING_WATCHDOG_MS = 80000;

const els = {
  displayName: document.getElementById('display-name'),
  photoCount: document.getElementById('photo-count'),
  loading: document.getElementById('loading'),
  error: document.getElementById('error'),
  welcome: document.getElementById('welcome'),
  errorMessage: document.getElementById('error-message'),
  gridView: document.getElementById('grid-view'),
  photoGrid: document.getElementById('photo-grid'),
  iframeView: document.getElementById('iframe-view'),
  fbFrame: document.getElementById('fb-frame'),
  openTabBtn: document.getElementById('open-tab-btn'),
  resetBtn: document.getElementById('reset-btn'),
  debugToggleBtn: document.getElementById('debug-toggle-btn'),
  debugStatus: document.getElementById('debug-status'),
  errorOpenTab: document.getElementById('error-open-tab'),
  retryBtn: document.getElementById('retry-btn'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img'),
  lightboxClose: document.getElementById('lightbox-close'),
  debugPanel: document.getElementById('debug-panel'),
  debugContent: document.getElementById('debug-content'),
};

const state = {
  displayName: 'Profile photos',
  profileUrl: null,
  albumUrl: null,
  iframeTimer: null,
  resolveMode: false,
  requestId: 0,
  loadingWatchdog: null,
  hasRestoredView: false,
};

let lastHandledMessageKey = '';

function shouldHandle(message) {
  if (
    message.type === MSG.RESET_EXTENSION ||
    message.type === MSG.SHOW_WELCOME ||
    message.type === MSG.OPEN_PROFILE_PHOTOS
  ) {
    return true;
  }
  if (message.requestId == null) return true;
  return message.requestId >= state.requestId;
}

function markRequest(message) {
  if (message.requestId != null) {
    state.requestId = message.requestId;
  }
}

let panelPort = null;
let panelPortConnected = false;

function connectPanelPort() {
  if (panelPortConnected && panelPort) return;

  try {
    panelPort = chrome.runtime.connect({ name: 'sidepanel' });
    panelPortConnected = true;

    panelPort.onMessage.addListener(handleMessage);
    panelPort.onDisconnect.addListener(() => {
      panelPortConnected = false;
      panelPort = null;
      lastHandledMessageKey = '';
      window.setTimeout(connectPanelPort, 300);
    });

    panelPort.postMessage({ type: MSG.PANEL_READY });
  } catch (error) {
    panelPortConnected = false;
    panelPort = null;
    window.setTimeout(connectPanelPort, 300);
  }
}

chrome.runtime.onMessage.addListener((message) => {
  handleMessage(message);
  return false;
});

function clearLoadingWatchdog() {
  if (state.loadingWatchdog) {
    window.clearTimeout(state.loadingWatchdog);
    state.loadingWatchdog = null;
  }
}

function startLoadingWatchdog() {
  clearLoadingWatchdog();
  const expectedRequestId = state.requestId;

  state.loadingWatchdog = window.setTimeout(() => {
    if (state.requestId !== expectedRequestId) return;
    if (els.loading.classList.contains('hidden')) return;

    showError(
      'Loading timed out. Click Retry or choose another profile.',
      state.profileUrl
    );
  }, LOADING_WATCHDOG_MS);
}

function resetPanelState(message, requestId) {
  clearIframeTimer();
  clearLoadingWatchdog();
  closeLightbox();

  state.resolveMode = false;
  state.profileUrl = null;
  state.albumUrl = null;
  state.displayName = 'Profile photos';
  state.hasRestoredView = false;
  if (requestId != null) {
    state.requestId = requestId;
  }

  els.photoGrid.innerHTML = '';
  els.fbFrame.src = 'about:blank';
  els.photoCount.textContent = 'Waiting for a search result';
  els.displayName.textContent = 'Facebook Search Helper';
  els.debugContent.textContent =
    'Extension reset. Click "Show photo profiles" on a search result to start again.';

  hideAllViews();
  els.welcome.classList.remove('hidden');

  if (message) {
    els.debugStatus.textContent = message;
    els.debugPanel.classList.remove('is-collapsed');
  } else {
    els.debugStatus.textContent = 'Ready';
  }
}

function hideAllViews() {
  els.loading.classList.add('hidden');
  els.error.classList.add('hidden');
  els.gridView.classList.add('hidden');
  els.iframeView.classList.add('hidden');
  els.welcome.classList.add('hidden');
}

function renderDebug(debug) {
  if (!debug) return;

  const lines = [];
  if (debug.profileUrl) lines.push(`profileUrl: ${debug.profileUrl}`);
  if (debug.profilePath) lines.push(`profilePath: ${debug.profilePath}`);
  if (debug.albumsPageUrl) lines.push(`albumsPageUrl: ${debug.albumsPageUrl}`);
  if (debug.chosenAlbumUrl) lines.push(`chosenAlbumUrl: ${debug.chosenAlbumUrl}`);
  if (debug.fetchMs != null) lines.push(`fetchMs: ${debug.fetchMs}`);
  if (debug.pagination) {
    lines.push(
      `pagination: embedded=${debug.pagination.embeddedPhotoCount ?? '?'}, hasNextPage=${debug.pagination.hasNextPage}, cursor=${debug.pagination.endCursor ? 'yes' : 'no'}, pagesFetched=${debug.pagination.pagesFetched ?? 0}${debug.pagination.docId ? `, docId=${debug.pagination.docId}` : ''}`
    );
  }

  if (debug.candidates?.length) {
    lines.push('', 'candidates:');
    for (const candidate of debug.candidates) {
      lines.push(`- ${candidate.albumUrl}`);
      lines.push(`  ${candidate.reason}`);
    }
  }

  if (debug.steps?.length) {
    lines.push('', 'steps:');
    for (const step of debug.steps) {
      lines.push(`- ${step}`);
    }
  }

  els.debugContent.textContent = lines.join('\n') || 'No debug details yet.';
  els.debugStatus.textContent = debug.chosenAlbumUrl ? 'Album resolved' : 'Resolving…';
  els.debugPanel.classList.remove('is-collapsed');
}

function markViewRestored() {
  state.hasRestoredView = true;
}

function isShowingResultsView() {
  return (
    !els.gridView.classList.contains('hidden') ||
    !els.iframeView.classList.contains('hidden') ||
    !els.error.classList.contains('hidden') ||
    !els.loading.classList.contains('hidden')
  );
}

function showWelcomeIfIdle() {
  if (state.hasRestoredView || isShowingResultsView()) return;
  showWelcome();
}

function showWelcome() {
  markViewRestored();
  clearIframeTimer();
  clearLoadingWatchdog();
  hideAllViews();
  els.welcome.classList.remove('hidden');
  els.displayName.textContent = 'Facebook Search Helper';
  els.photoCount.textContent = 'Waiting for a search result';
}

function showLoading() {
  markViewRestored();
  clearIframeTimer();
  state.resolveMode = false;
  els.fbFrame.src = 'about:blank';
  hideAllViews();
  els.loading.classList.remove('hidden');
  els.photoCount.textContent = '';
  els.debugStatus.textContent = 'Loading…';
  startLoadingWatchdog();
}

function showError(message, url) {
  markViewRestored();
  clearIframeTimer();
  clearLoadingWatchdog();
  state.resolveMode = false;
  hideAllViews();
  els.error.classList.remove('hidden');
  els.errorMessage.textContent = message;
  els.photoCount.textContent = '';
  if (url) state.albumUrl = url;
}

function showGrid(photos) {
  markViewRestored();
  clearIframeTimer();
  clearLoadingWatchdog();
  state.resolveMode = false;
  hideAllViews();
  els.gridView.classList.remove('hidden');
  els.photoGrid.innerHTML = '';

  els.photoCount.textContent = `${photos.length} photo${photos.length === 1 ? '' : 's'}`;

  for (const photo of photos) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'photo-grid__item';

    const img = document.createElement('img');
    img.src = photo.thumb || photo.url;
    img.alt = `${state.displayName} profile photo`;
    img.loading = 'lazy';

    button.appendChild(img);
    button.addEventListener('click', () => openLightbox(photo.url));
    els.photoGrid.appendChild(button);
  }
}

function showIframe(albumUrl, options = {}) {
  markViewRestored();
  clearIframeTimer();
  clearLoadingWatchdog();
  hideAllViews();
  els.iframeView.classList.remove('hidden');
  state.albumUrl = albumUrl;
  state.resolveMode = Boolean(options.resolveMode);
  els.fbFrame.src = albumUrl;

  const timeoutMs = state.resolveMode ? 20000 : IFRAME_TIMEOUT_MS;
  state.iframeTimer = window.setTimeout(() => {
    showError('Could not load photos in panel.', state.profileUrl || albumUrl);
  }, timeoutMs);
}

function clearIframeTimer() {
  if (state.iframeTimer) {
    window.clearTimeout(state.iframeTimer);
    state.iframeTimer = null;
  }
}

function openLightbox(url) {
  els.lightboxImg.src = url;
  els.lightbox.classList.remove('hidden');
}

function closeLightbox() {
  els.lightbox.classList.add('hidden');
  els.lightboxImg.src = '';
}

function openInTab(url) {
  const target = url || state.albumUrl || state.profileUrl;
  if (!target) return;
  chrome.tabs.create({ url: target });
}

function updateHeader(displayName) {
  state.displayName = displayName || 'Profile photos';
  els.displayName.textContent = state.displayName;
}

function appendResolverFlag(url, requestId) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('fbSearchHelperResolver', '1');
    if (requestId != null) {
      parsed.searchParams.set('fbSearchHelperRequestId', String(requestId));
    }
    return parsed.href;
  } catch {
    return url;
  }
}

function handleResolveInIframe(message) {
  const resolveUrl = message.resolveUrl || message.profileUrl;
  renderDebug(message.debug);
  showIframe(appendResolverFlag(resolveUrl, message.requestId), { resolveMode: true });
}

function handleMessage(message) {
  if (message.type !== MSG.DEBUG_INFO) {
    const dedupeKey = `${message.type}:${message.requestId ?? 'none'}`;
    if (dedupeKey === lastHandledMessageKey) return;
    lastHandledMessageKey = dedupeKey;
  }

  if (!shouldHandle(message)) return;
  markRequest(message);

  switch (message.type) {
    case MSG.OPEN_PROFILE_PHOTOS:
      updateHeader(message.displayName);
      state.profileUrl = message.profileUrl;
      state.albumUrl = null;
      renderDebug(message.debug);
      els.debugStatus.textContent = 'Loading…';
      showLoading();
      break;

    case MSG.PHOTOS_LOADED:
      updateHeader(message.displayName);
      state.profileUrl = message.profileUrl;
      state.albumUrl = message.albumUrl;
      showGrid(message.photos || []);
      renderDebug(message.debug);
      break;

    case MSG.LOAD_ALBUM:
      updateHeader(message.displayName);
      state.profileUrl = message.profileUrl;
      state.albumUrl = message.albumUrl;
      showIframe(message.albumUrl);
      renderDebug(message.debug);
      break;

    case MSG.RESOLVE_IN_IFRAME:
      updateHeader(message.displayName);
      state.profileUrl = message.profileUrl;
      renderDebug(message.debug);
      els.debugStatus.textContent = 'Resolving…';
      showLoading();
      break;

    case MSG.RESOLVE_FAILED:
      updateHeader(message.displayName);
      state.profileUrl = message.profileUrl;
      renderDebug(message.debug);
      showError(message.error || 'Could not load profile photos.', message.profileUrl);
      break;

    case MSG.OPEN_IN_TAB:
      showError(message.reason || 'Could not load photos in panel.', message.url);
      break;

    case MSG.DEBUG_INFO:
      renderDebug(message.debug);
      break;

    case MSG.SHOW_WELCOME:
      if (state.hasRestoredView || isShowingResultsView()) break;
      showWelcome();
      break;

    case MSG.RESET_EXTENSION:
      lastHandledMessageKey = '';
      resetPanelState(message.message, message.requestId);
      break;

    default:
      break;
  }
}

els.fbFrame.addEventListener('load', () => {
  if (!state.resolveMode) {
    clearIframeTimer();
  }
});

els.openTabBtn.addEventListener('click', () => {
  if (!state.albumUrl) {
    showError('Album URL not resolved yet. Check debug info at the bottom.', state.profileUrl);
    els.debugPanel.classList.remove('is-collapsed');
    return;
  }
  openInTab(state.albumUrl);
});

els.debugToggleBtn.addEventListener('click', () => {
  els.debugPanel.classList.toggle('is-collapsed');
});
els.resetBtn.addEventListener('click', () => {
  lastHandledMessageKey = '';
  resetPanelState(null, state.requestId + 1);

  const notifyReset = () => {
    if (panelPortConnected && panelPort) {
      panelPort.postMessage({ type: MSG.RESET_EXTENSION });
      return;
    }

    chrome.runtime.sendMessage({ type: MSG.RESET_EXTENSION }, (response) => {
      if (chrome.runtime.lastError) {
        console.warn('[FB Search Helper]', chrome.runtime.lastError.message);
        return;
      }

      if (response?.requestId != null) {
        state.requestId = response.requestId;
      }
    });
  };

  notifyReset();
});
els.errorOpenTab.addEventListener('click', () => openInTab(state.albumUrl || state.profileUrl));
els.retryBtn.addEventListener('click', () => {
  if (state.profileUrl) {
    showLoading();
    chrome.runtime.sendMessage({
      type: MSG.OPEN_PROFILE_PHOTOS,
      profileUrl: state.profileUrl,
      displayName: state.displayName,
    });
  }
});

els.lightboxClose.addEventListener('click', closeLightbox);
els.lightbox.addEventListener('click', (event) => {
  if (event.target === els.lightbox) closeLightbox();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeLightbox();
});

connectPanelPort();
window.setTimeout(showWelcomeIfIdle, 800);
