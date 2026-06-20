import { MSG } from '../lib/messaging.js';
import {
  AUTHOR_GITHUB_HANDLE,
  AUTHOR_GITHUB_URL,
  REPO_URL,
} from '../lib/repo-links.js';

const IFRAME_TIMEOUT_MS = 8000;
const LOADING_WATCHDOG_MS = 80000;

const els = {
  displayName: document.getElementById('display-name'),
  photoCount: document.getElementById('photo-count'),
  headerAvatar: document.getElementById('header-avatar'),
  welcome: document.getElementById('welcome'),
  tabBar: document.getElementById('tab-bar'),
  tabPanes: document.getElementById('tab-panes'),
  openTabBtn: document.getElementById('open-tab-btn'),
  resetBtn: document.getElementById('reset-btn'),
  debugToggleBtn: document.getElementById('debug-toggle-btn'),
  debugStatus: document.getElementById('debug-status'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img'),
  lightboxClose: document.getElementById('lightbox-close'),
  debugPanel: document.getElementById('debug-panel'),
  debugPanelToggle: document.getElementById('debug-panel-toggle'),
  debugContent: document.getElementById('debug-content'),
  repoLink: document.getElementById('repo-link'),
  authorLink: document.getElementById('author-link'),
  footerRepoLink: document.getElementById('footer-repo-link'),
  footerAuthorLink: document.getElementById('footer-author-link'),
};

const state = {
  tabs: new Map(),
  activePanelTabId: null,
  hasRestoredView: false,
};

let panelPort = null;
let panelPortConnected = false;

function truncateLabel(name) {
  const text = (name || 'Profile').trim();
  return text.length > 14 ? `${text.slice(0, 12)}…` : text;
}

function getActiveTab() {
  if (!state.activePanelTabId) return null;
  return state.tabs.get(state.activePanelTabId) || null;
}

function wireGithubLinks() {
  const links = [
    [els.repoLink, REPO_URL],
    [els.authorLink, AUTHOR_GITHUB_URL],
    [els.footerRepoLink, REPO_URL],
    [els.footerAuthorLink, AUTHOR_GITHUB_URL],
  ];
  for (const [el, url] of links) {
    if (!el) continue;
    el.href = url;
  }
  if (els.authorLink) els.authorLink.textContent = `@${AUTHOR_GITHUB_HANDLE}`;
  if (els.footerAuthorLink) els.footerAuthorLink.textContent = `@${AUTHOR_GITHUB_HANDLE}`;
}

function connectPanelPort() {
  if (panelPortConnected && panelPort) return;

  try {
    panelPort = chrome.runtime.connect({ name: 'sidepanel' });
    panelPortConnected = true;

    panelPort.onMessage.addListener(handleMessage);
    panelPort.onDisconnect.addListener(() => {
      panelPortConnected = false;
      panelPort = null;
      window.setTimeout(connectPanelPort, 300);
    });

    panelPort.postMessage({ type: MSG.PANEL_READY });
  } catch {
    panelPortConnected = false;
    panelPort = null;
    window.setTimeout(connectPanelPort, 300);
  }
}

chrome.runtime.onMessage.addListener((message) => {
  handleMessage(message);
  return false;
});

function createTabPane(panelTabId) {
  const pane = document.createElement('div');
  pane.className = 'tab-pane';
  pane.dataset.panelTabId = panelTabId;

  pane.innerHTML = `
    <div class="load-progress hidden"><div class="load-progress__bar"></div></div>
    <div class="state state--loading">
      <div class="spinner"></div>
      <p class="tab-pane__status">Loading profile photos…</p>
      <p class="tab-pane__progress"></p>
    </div>
    <div class="state state--error hidden">
      <p class="error-message">Could not load photos in panel.</p>
      <button type="button" class="btn btn--primary error-open-tab">Open in new tab</button>
      <button type="button" class="btn btn--secondary retry-btn">Retry</button>
    </div>
    <div class="grid-view hidden">
      <p class="photo-limit-badge hidden"></p>
      <div class="photo-grid"></div>
    </div>
    <div class="iframe-view hidden">
      <iframe title="Facebook profile photos" allow="fullscreen" referrerpolicy="no-referrer-when-downgrade"></iframe>
    </div>
  `;

  const retryBtn = pane.querySelector('.retry-btn');
  retryBtn.addEventListener('click', () => {
    const tab = state.tabs.get(panelTabId);
    if (!tab?.profileUrl) return;
    chrome.runtime.sendMessage({
      type: MSG.OPEN_PROFILE_PHOTOS,
      profileUrl: tab.profileUrl,
      displayName: tab.displayName,
      previewAvatar: tab.previewAvatar,
    });
  });

  const errorOpenTab = pane.querySelector('.error-open-tab');
  errorOpenTab.addEventListener('click', () => {
    const tab = state.tabs.get(panelTabId);
    openInTab(tab?.albumUrl || tab?.profileUrl);
  });

  const iframe = pane.querySelector('iframe');
  iframe.addEventListener('load', () => {
    const tab = state.tabs.get(panelTabId);
    if (tab?.iframeTimer && !tab.resolveMode) {
      window.clearTimeout(tab.iframeTimer);
      tab.iframeTimer = null;
    }
  });

  els.tabPanes.appendChild(pane);
  return pane;
}

function createTabBarItem(panelTabId, displayName, previewAvatar) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tab-bar__tab';
  button.dataset.panelTabId = panelTabId;

  const avatar = document.createElement('img');
  avatar.className = 'tab-bar__avatar';
  avatar.src = previewAvatar || '../icons/icon48.png';
  avatar.alt = '';

  const label = document.createElement('span');
  label.className = 'tab-bar__label';
  label.textContent = truncateLabel(displayName);

  const status = document.createElement('span');
  status.className = 'tab-bar__status tab-bar__status--loading';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'tab-bar__close';
  closeBtn.setAttribute('aria-label', 'Close tab');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    closeTab(panelTabId);
  });

  button.appendChild(avatar);
  button.appendChild(label);
  button.appendChild(status);
  button.appendChild(closeBtn);

  button.addEventListener('click', () => {
    activateTab(panelTabId, { notifyServiceWorker: true });
  });

  els.tabBar.appendChild(button);
  return button;
}

function ensureTabRecord(panelTabId, data = {}) {
  if (!state.tabs.has(panelTabId)) {
    const pane = createTabPane(panelTabId);
    const barItem = createTabBarItem(panelTabId, data.displayName, data.previewAvatar);
    state.tabs.set(panelTabId, {
      panelTabId,
      displayName: data.displayName || 'Profile',
      profileUrl: data.profileUrl || null,
      previewAvatar: data.previewAvatar || null,
      albumUrl: data.albumUrl || null,
      requestId: data.requestId ?? null,
      status: data.status || 'loading',
      photos: data.photos || [],
      debug: data.debug || null,
      error: data.error || null,
      photoLimitReached: Boolean(data.photoLimitReached),
      progressStage: data.progressStage || 'Loading profile photos…',
      progressDetail: data.progressDetail || '',
      loading: data.status !== 'complete' && data.status !== 'failed' && data.status !== 'iframe',
      pane,
      barItem,
      iframeTimer: null,
      loadingWatchdog: null,
      resolveMode: false,
      seenPhotoUrls: new Set(),
    });
  }

  return state.tabs.get(panelTabId);
}

function updateTabBarStatus(tab) {
  const statusEl = tab.barItem.querySelector('.tab-bar__status');
  statusEl.className = 'tab-bar__status';
  if (tab.status === 'failed') {
    statusEl.classList.add('tab-bar__status--error');
  } else if (tab.status === 'complete' || tab.status === 'iframe') {
    statusEl.classList.add('tab-bar__status--ready');
  } else {
    statusEl.classList.add('tab-bar__status--loading');
  }
}

function showWelcome() {
  els.welcome.classList.remove('hidden');
  els.tabBar.classList.add('hidden');
  els.tabPanes.classList.add('hidden');
  els.displayName.textContent = 'Facebook Search Helper';
  els.photoCount.textContent = 'Waiting for a search result';
  els.headerAvatar.src = '../icons/icon48.png';
}

function hideWelcome() {
  els.welcome.classList.add('hidden');
  els.tabBar.classList.remove('hidden');
  els.tabPanes.classList.remove('hidden');
}

function activateTab(panelTabId, { notifyServiceWorker = false } = {}) {
  if (!state.tabs.has(panelTabId)) return;

  state.activePanelTabId = panelTabId;
  state.hasRestoredView = true;

  for (const [id, tab] of state.tabs.entries()) {
    tab.pane.classList.toggle('is-active', id === panelTabId);
    tab.barItem.classList.toggle('is-active', id === panelTabId);
  }

  hideWelcome();
  syncHeaderFromTab(state.tabs.get(panelTabId));

  if (notifyServiceWorker && panelPortConnected && panelPort) {
    panelPort.postMessage({ type: MSG.TAB_ACTIVATE, panelTabId });
  }
}

function syncHeaderFromTab(tab) {
  if (!tab) return;
  els.displayName.textContent = tab.displayName;
  els.headerAvatar.src = tab.previewAvatar || '../icons/icon48.png';

  if (tab.status === 'complete') {
    const suffix = tab.photoLimitReached ? ' (limit reached)' : '';
    els.photoCount.textContent = `${tab.photos.length} photo${tab.photos.length === 1 ? '' : 's'}${suffix}`;
  } else if (tab.loading && tab.photos.length > 0) {
    els.photoCount.textContent = `${tab.photos.length} photo${tab.photos.length === 1 ? '' : 's'} (loading…)`;
  } else if (tab.status === 'failed') {
    els.photoCount.textContent = '';
  } else {
    els.photoCount.textContent = tab.progressStage || 'Loading…';
  }
}

function clearLoadingWatchdog(tab) {
  if (tab.loadingWatchdog) {
    window.clearTimeout(tab.loadingWatchdog);
    tab.loadingWatchdog = null;
  }
}

function startLoadingWatchdog(tab) {
  clearLoadingWatchdog(tab);
  const expectedRequestId = tab.requestId;

  tab.loadingWatchdog = window.setTimeout(() => {
    if (tab.requestId !== expectedRequestId) return;
    if (tab.status === 'complete' || tab.status === 'failed') return;
    showTabError(tab, 'Loading timed out. Click Retry or choose another profile.');
  }, LOADING_WATCHDOG_MS);
}

function setPaneView(tab, viewName) {
  const loading = tab.pane.querySelector('.state--loading');
  const error = tab.pane.querySelector('.state--error');
  const grid = tab.pane.querySelector('.grid-view');
  const iframe = tab.pane.querySelector('.iframe-view');
  const progress = tab.pane.querySelector('.load-progress');

  loading.classList.toggle('hidden', viewName !== 'loading');
  error.classList.toggle('hidden', viewName !== 'error');
  grid.classList.toggle('hidden', viewName !== 'grid');
  iframe.classList.toggle('hidden', viewName !== 'iframe');
  progress.classList.toggle('hidden', viewName !== 'grid' || !tab.loading);
}

function updateTabProgress(tab, stage, detail) {
  tab.progressStage = stage;
  tab.progressDetail = detail || '';

  const statusEl = tab.pane.querySelector('.tab-pane__status');
  const progressEl = tab.pane.querySelector('.tab-pane__progress');
  if (statusEl) statusEl.textContent = stage;
  if (progressEl) progressEl.textContent = detail || '';

  if (state.activePanelTabId === tab.panelTabId) {
    syncHeaderFromTab(tab);
  }
}

function showTabLoading(tab, stage, detail) {
  tab.status = 'loading';
  tab.loading = true;
  if (stage) tab.progressStage = stage;
  if (detail) tab.progressDetail = detail;

  setPaneView(tab, 'loading');
  const statusEl = tab.pane.querySelector('.tab-pane__status');
  const progressEl = tab.pane.querySelector('.tab-pane__progress');
  statusEl.textContent = tab.progressStage || 'Loading profile photos…';
  progressEl.textContent = tab.progressDetail || '';

  updateTabBarStatus(tab);
  if (state.activePanelTabId === tab.panelTabId) syncHeaderFromTab(tab);
  startLoadingWatchdog(tab);
}

function showTabError(tab, message) {
  clearLoadingWatchdog(tab);
  tab.status = 'failed';
  tab.loading = false;
  tab.error = message;

  setPaneView(tab, 'error');
  tab.pane.querySelector('.error-message').textContent = message;

  updateTabBarStatus(tab);
  if (state.activePanelTabId === tab.panelTabId) syncHeaderFromTab(tab);
}

function appendPhotosToGrid(tab, photos, { replace = false } = {}) {
  const grid = tab.pane.querySelector('.photo-grid');
  if (replace) {
    grid.innerHTML = '';
    tab.seenPhotoUrls.clear();
  }

  for (const photo of photos) {
    const key = photo.url || photo.thumb;
    if (!key || tab.seenPhotoUrls.has(key)) continue;
    tab.seenPhotoUrls.add(key);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'photo-grid__item';

    const img = document.createElement('img');
    img.src = photo.thumb || photo.url;
    img.alt = `${tab.displayName} profile photo`;
    img.loading = 'lazy';

    button.appendChild(img);
    button.addEventListener('click', () => openLightbox(photo.url));
    grid.appendChild(button);
  }

  tab.photos = replace ? [...photos] : mergePhotosByUrl(tab.photos, photos);
}

function mergePhotosByUrl(existing, incoming) {
  const map = new Map();
  for (const photo of existing) {
    const key = photo.url || photo.thumb;
    if (key) map.set(key, photo);
  }
  for (const photo of incoming) {
    const key = photo.url || photo.thumb;
    if (key) map.set(key, photo);
  }
  return Array.from(map.values());
}

function showTabGrid(tab, { loading = false } = {}) {
  clearLoadingWatchdog(tab);
  setPaneView(tab, 'grid');

  const limitBadge = tab.pane.querySelector('.photo-limit-badge');
  if (tab.photoLimitReached) {
    limitBadge.textContent = `${tab.photos.length}+ photos (limit reached)`;
    limitBadge.classList.remove('hidden');
  } else {
    limitBadge.classList.add('hidden');
  }

  tab.loading = loading;
  if (!loading && tab.status !== 'iframe') {
    tab.status = 'complete';
  }

  updateTabBarStatus(tab);
  if (state.activePanelTabId === tab.panelTabId) syncHeaderFromTab(tab);
}

function showTabIframe(tab, albumUrl, options = {}) {
  clearLoadingWatchdog(tab);
  tab.status = 'iframe';
  tab.loading = false;
  tab.albumUrl = albumUrl;
  tab.resolveMode = Boolean(options.resolveMode);

  setPaneView(tab, 'iframe');
  const iframe = tab.pane.querySelector('iframe');
  iframe.src = albumUrl;

  const timeoutMs = tab.resolveMode ? 20000 : IFRAME_TIMEOUT_MS;
  if (tab.iframeTimer) window.clearTimeout(tab.iframeTimer);
  tab.iframeTimer = window.setTimeout(() => {
    showTabError(tab, 'Could not load photos in panel.');
  }, timeoutMs);

  updateTabBarStatus(tab);
  if (state.activePanelTabId === tab.panelTabId) syncHeaderFromTab(tab);
}

function openTab(message) {
  const tab = ensureTabRecord(message.panelTabId, message);
  tab.displayName = message.displayName || tab.displayName;
  tab.profileUrl = message.profileUrl || tab.profileUrl;
  tab.previewAvatar = message.previewAvatar || tab.previewAvatar;
  tab.requestId = message.requestId ?? tab.requestId;
  tab.debug = message.debug || tab.debug;

  if (message.previewAvatar) {
    tab.barItem.querySelector('.tab-bar__avatar').src = message.previewAvatar;
  }
  tab.barItem.querySelector('.tab-bar__label').textContent = truncateLabel(tab.displayName);

  hideWelcome();
  activateTab(message.panelTabId);

  if (message.status === 'complete') {
    renderDebug(tab.debug);
    return;
  }

  showTabLoading(tab, 'Starting…', '');
  renderDebug(tab.debug);
}

function handlePhotosPartial(message) {
  const tab = ensureTabRecord(message.panelTabId, message);
  tab.requestId = message.requestId ?? tab.requestId;
  tab.displayName = message.displayName || tab.displayName;
  tab.profileUrl = message.profileUrl || tab.profileUrl;
  tab.albumUrl = message.albumUrl || tab.albumUrl;
  tab.debug = message.debug || tab.debug;
  tab.photoLimitReached = Boolean(message.photoLimitReached || tab.photoLimitReached);
  tab.loading = message.loading !== false;

  appendPhotosToGrid(tab, message.photos || [], { replace: false });
  showTabGrid(tab, { loading: tab.loading });
  renderDebug(tab.debug);
}

function handlePhotosLoaded(message) {
  const tab = ensureTabRecord(message.panelTabId, message);
  tab.requestId = message.requestId ?? tab.requestId;
  tab.displayName = message.displayName || tab.displayName;
  tab.profileUrl = message.profileUrl || tab.profileUrl;
  tab.albumUrl = message.albumUrl || tab.albumUrl;
  tab.debug = message.debug || tab.debug;
  tab.photoLimitReached = Boolean(message.photoLimitReached || tab.photoLimitReached);
  tab.loading = false;
  tab.status = 'complete';

  appendPhotosToGrid(tab, message.photos || [], { replace: true });
  showTabGrid(tab, { loading: false });
  renderDebug(tab.debug);
}

function closeTab(panelTabId) {
  const tab = state.tabs.get(panelTabId);
  if (!tab) return;

  clearLoadingWatchdog(tab);
  if (tab.iframeTimer) window.clearTimeout(tab.iframeTimer);

  tab.pane.remove();
  tab.barItem.remove();
  state.tabs.delete(panelTabId);

  if (panelPortConnected && panelPort) {
    panelPort.postMessage({ type: MSG.TAB_CLOSE, panelTabId });
  }

  if (state.activePanelTabId === panelTabId) {
    const remaining = [...state.tabs.keys()];
    if (remaining.length > 0) {
      activateTab(remaining[remaining.length - 1]);
    } else {
      state.activePanelTabId = null;
      showWelcome();
    }
  }
}

function resetAllTabs(message) {
  for (const panelTabId of [...state.tabs.keys()]) {
    const tab = state.tabs.get(panelTabId);
    clearLoadingWatchdog(tab);
    if (tab?.iframeTimer) window.clearTimeout(tab.iframeTimer);
  }

  state.tabs.clear();
  state.activePanelTabId = null;
  state.hasRestoredView = false;
  els.tabPanes.innerHTML = '';
  els.tabBar.innerHTML = '';
  closeLightbox();

  els.debugContent.textContent =
    message ||
    'Extension reset. Click "Show photo profiles" on a search result to start again.';
  els.debugStatus.textContent = message ? 'Reset' : 'Ready';

  showWelcome();
}

function restoreTabs(message) {
  resetAllTabs(null);
  state.hasRestoredView = true;

  for (const tabData of message.tabs || []) {
    const tab = ensureTabRecord(tabData.panelTabId, tabData);
    Object.assign(tab, {
      displayName: tabData.displayName,
      profileUrl: tabData.profileUrl,
      previewAvatar: tabData.previewAvatar,
      albumUrl: tabData.albumUrl,
      requestId: tabData.requestId,
      status: tabData.status,
      photos: tabData.photos || [],
      debug: tabData.debug,
      error: tabData.error,
      photoLimitReached: Boolean(tabData.photoLimitReached),
      progressStage: tabData.progressStage,
      progressDetail: tabData.progressDetail,
      loading: isInProgressStatus(tabData.status),
    });

    tab.barItem.querySelector('.tab-bar__label').textContent = truncateLabel(tab.displayName);
    if (tab.previewAvatar) {
      tab.barItem.querySelector('.tab-bar__avatar').src = tab.previewAvatar;
    }

    if (tabData.status === 'complete') {
      appendPhotosToGrid(tab, tabData.photos || [], { replace: true });
      showTabGrid(tab, { loading: false });
    } else if (tabData.status === 'failed') {
      showTabError(tab, tabData.error || 'Could not load profile photos.');
    } else if (tabData.status === 'iframe' && tabData.albumUrl) {
      showTabIframe(tab, tabData.albumUrl);
    } else if (tabData.photos?.length) {
      appendPhotosToGrid(tab, tabData.photos, { replace: true });
      showTabGrid(tab, { loading: isInProgressStatus(tabData.status) });
    } else {
      showTabLoading(tab, tabData.progressStage, tabData.progressDetail);
    }
  }

  hideWelcome();
  if (message.activePanelTabId && state.tabs.has(message.activePanelTabId)) {
    activateTab(message.activePanelTabId);
  } else if (message.tabs?.length) {
    activateTab(message.tabs[message.tabs.length - 1].panelTabId);
  }

  const active = getActiveTab();
  if (active?.debug) renderDebug(active.debug);
}

function isInProgressStatus(status) {
  return status === 'loading' || status === 'loading_photos' || status === 'resolving';
}

function renderDebug(debug) {
  if (!debug) return;

  const lines = [];
  if (debug.profileUrl) lines.push(`profileUrl: ${debug.profileUrl}`);
  if (debug.profilePath) lines.push(`profilePath: ${debug.profilePath}`);
  if (debug.albumsPageUrl) lines.push(`albumsPageUrl: ${debug.albumsPageUrl}`);
  if (debug.chosenAlbumUrl) lines.push(`chosenAlbumUrl: ${debug.chosenAlbumUrl}`);
  if (debug.fetchMs != null) lines.push(`fetchMs: ${debug.fetchMs}`);
  if (debug.phases) {
    lines.push('', 'phases:');
    for (const [key, value] of Object.entries(debug.phases)) {
      lines.push(`  ${key}: ${value}ms`);
    }
  }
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
}

function isDebugPanelCollapsed() {
  return els.debugPanel.classList.contains('is-collapsed');
}

function setDebugPanelCollapsed(collapsed) {
  els.debugPanel.classList.toggle('is-collapsed', collapsed);
  els.debugPanelToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
}

function toggleDebugPanel() {
  setDebugPanelCollapsed(!isDebugPanelCollapsed());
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
  if (!url) return;
  chrome.tabs.create({ url });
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

function handleMessage(message) {
  switch (message.type) {
    case MSG.TAB_OPEN:
      openTab(message);
      break;

    case MSG.TAB_FOCUS:
      if (state.tabs.has(message.panelTabId)) {
        activateTab(message.panelTabId);
      }
      break;

    case MSG.PROGRESS_UPDATE: {
      const tab = state.tabs.get(message.panelTabId);
      if (!tab) break;
      if (tab.photos.length > 0 && tab.status !== 'failed') {
        updateTabProgress(tab, message.stage, message.detail);
      } else if (tab.status !== 'complete' && tab.status !== 'failed') {
        showTabLoading(tab, message.stage, message.detail);
      } else {
        updateTabProgress(tab, message.stage, message.detail);
      }
      break;
    }

    case MSG.PHOTOS_PARTIAL:
      handlePhotosPartial(message);
      break;

    case MSG.PHOTOS_LOADED:
      handlePhotosLoaded(message);
      break;

    case MSG.LOAD_ALBUM: {
      const tab = ensureTabRecord(message.panelTabId, message);
      tab.displayName = message.displayName || tab.displayName;
      tab.profileUrl = message.profileUrl || tab.profileUrl;
      tab.albumUrl = message.albumUrl;
      tab.debug = message.debug || tab.debug;
      activateTab(message.panelTabId);
      showTabIframe(tab, message.albumUrl);
      renderDebug(tab.debug);
      break;
    }

    case MSG.RESOLVE_IN_IFRAME: {
      const tab = ensureTabRecord(message.panelTabId, message);
      const resolveUrl = message.resolveUrl || message.profileUrl;
      tab.debug = message.debug || tab.debug;
      activateTab(message.panelTabId);
      showTabIframe(tab, appendResolverFlag(resolveUrl, message.requestId), { resolveMode: true });
      renderDebug(tab.debug);
      break;
    }

    case MSG.RESOLVE_FAILED: {
      const tab = ensureTabRecord(message.panelTabId, message);
      tab.displayName = message.displayName || tab.displayName;
      tab.profileUrl = message.profileUrl || tab.profileUrl;
      tab.debug = message.debug || tab.debug;
      activateTab(message.panelTabId);
      showTabError(tab, message.error || 'Could not load profile photos.');
      renderDebug(tab.debug);
      break;
    }

    case MSG.DEBUG_INFO: {
      const tab = message.panelTabId ? state.tabs.get(message.panelTabId) : getActiveTab();
      if (tab) tab.debug = message.debug;
      if (!message.panelTabId || state.activePanelTabId === message.panelTabId) {
        renderDebug(message.debug);
      }
      break;
    }

    case MSG.RESTORE_TABS:
      restoreTabs(message);
      break;

    case MSG.SHOW_WELCOME:
      if (!state.hasRestoredView && state.tabs.size === 0) {
        showWelcome();
      }
      break;

    case MSG.RESET_EXTENSION:
      resetAllTabs(message.message);
      break;

    default:
      break;
  }
}

els.openTabBtn.addEventListener('click', () => {
  const tab = getActiveTab();
  if (!tab?.albumUrl) {
    if (tab?.profileUrl) {
      openInTab(tab.profileUrl);
    }
    return;
  }
  openInTab(tab.albumUrl);
});

els.debugToggleBtn.addEventListener('click', toggleDebugPanel);
els.debugPanelToggle.addEventListener('click', toggleDebugPanel);

els.resetBtn.addEventListener('click', () => {
  resetAllTabs(null);

  const notifyReset = () => {
    if (panelPortConnected && panelPort) {
      panelPort.postMessage({ type: MSG.RESET_EXTENSION });
      return;
    }
    chrome.runtime.sendMessage({ type: MSG.RESET_EXTENSION });
  };

  notifyReset();
});

els.lightboxClose.addEventListener('click', closeLightbox);
els.lightbox.addEventListener('click', (event) => {
  if (event.target === els.lightbox) closeLightbox();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeLightbox();
});

connectPanelPort();
wireGithubLinks();
window.setTimeout(() => {
  if (!state.hasRestoredView && state.tabs.size === 0) {
    showWelcome();
  }
}, 800);
