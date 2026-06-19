import { MSG } from '../lib/messaging.js';
import { isProfilePicturesAlbumHtml, isProfilePhotosPageUrl } from '../lib/photo-parser.js';
import {
  fetchAlbumHtml,
  getPhotosAlbumsPageUrl,
  parseAlbumPhotos,
  resolveProfilePhotosAlbumUrl,
} from '../lib/profile-resolver.js';
import { isHelperPaginationTab } from '../lib/tab-album-pagination.js';
import { resolveAlbumUrlInHiddenTab, settleTabResolveWaiter } from '../lib/tab-album-resolver.js';

const NO_PROFILE_PHOTOS_MESSAGE = 'No profile photos found for this account.';

const DNR_RULE_ID = 1;
const REQUEST_TIMEOUT_MS = 75000;
let panelPort = null;
let lastPanelMessage = null;
let activeRequestId = 0;
let currentRequestAbort = null;
const requestTimeouts = new Map();

const PANEL_STATE_MESSAGE_TYPES = new Set([
  MSG.OPEN_PROFILE_PHOTOS,
  MSG.PHOTOS_LOADED,
  MSG.LOAD_ALBUM,
  MSG.RESOLVE_IN_IFRAME,
  MSG.RESOLVE_FAILED,
  MSG.SHOW_WELCOME,
  MSG.RESET_EXTENSION,
]);

function isPeopleSearchUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.includes('facebook.com')) return false;
    if (parsed.pathname.startsWith('/search/people')) return true;
    if (
      parsed.pathname.startsWith('/search/results') &&
      parsed.searchParams.get('filters') === 'people'
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function enableSidePanelForTab(tabId) {
  await chrome.sidePanel.setOptions({
    tabId,
    path: 'sidepanel/sidepanel.html',
    enabled: true,
  });
}

async function openWelcomePanel(tabId) {
  await enableSidePanelForTab(tabId);
  try {
    await chrome.sidePanel.open({ tabId });
  } catch (error) {
    console.warn('[FB Search Helper] sidePanel.open failed:', error);
  }
  sendToPanel({ type: MSG.SHOW_WELCOME, requestId: activeRequestId });
}

chrome.runtime.onInstalled.addListener(async () => {
  await registerIframeRules();
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

  const tabs = await chrome.tabs.query({ url: '*://*.facebook.com/*' });
  for (const tab of tabs) {
    if (tab.id && isPeopleSearchUrl(tab.url)) {
      await enableSidePanelForTab(tab.id);
    }
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!tab.url || !isPeopleSearchUrl(tab.url)) return;
  if (changeInfo.status === 'complete' || changeInfo.url) {
    await enableSidePanelForTab(tabId);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  handleTabContextChange(tabId).catch((error) => {
    console.warn('[FB Search Helper] handleTabContextChange failed:', error);
  });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url) return;
  if (isHelperPaginationTab(tabId)) return;

  const session = await getSession();
  if (!session?.tabId || tabId !== session.tabId) return;
  if (!isInProgressSessionStatus(session.status)) return;
  if (isPeopleSearchUrl(tab.url)) return;

  await resetExtensionState({
    panelMessage:
      'Loading was cancelled because the search tab navigated away. Click Show photo profiles again.',
  });
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;

  if (isPeopleSearchUrl(tab.url)) {
    await openWelcomePanel(tab.id);
    return;
  }

  await chrome.tabs.create({ url: 'https://www.facebook.com/search/people?q=' });
});

async function registerIframeRules() {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [DNR_RULE_ID],
      addRules: [
        {
          id: DNR_RULE_ID,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            responseHeaders: [
              { header: 'x-frame-options', operation: 'remove' },
              { header: 'content-security-policy', operation: 'remove' },
              { header: 'cross-origin-opener-policy', operation: 'remove' },
              { header: 'cross-origin-embedder-policy', operation: 'remove' },
            ],
          },
          condition: {
            requestDomains: ['facebook.com', 'www.facebook.com', 'm.facebook.com'],
            resourceTypes: ['sub_frame'],
          },
        },
      ],
    });
  } catch (error) {
    console.error('[FB Search Helper] Failed to register DNR rules:', error);
  }
}

function sendToPanel(message, { trackState = true } = {}) {
  if (trackState && PANEL_STATE_MESSAGE_TYPES.has(message.type)) {
    lastPanelMessage = message;
  }

  if (panelPort) {
    try {
      panelPort.postMessage(message);
    } catch (error) {
      console.warn('[FB Search Helper] panel port post failed:', error);
      panelPort = null;
    }
  }

  chrome.runtime.sendMessage(message).catch(() => {});
}

function isActiveRequest(requestId) {
  return requestId === activeRequestId;
}

function isFetchTimeoutError(error) {
  return error?.name === 'TimeoutError';
}

function beginRequest() {
  for (const [id, timeoutId] of requestTimeouts.entries()) {
    clearTimeout(timeoutId);
    requestTimeouts.delete(id);
  }

  if (currentRequestAbort) {
    currentRequestAbort.abort();
  }

  currentRequestAbort = new AbortController();
  return currentRequestAbort.signal;
}

function clearRequestTimeout(requestId) {
  const timeoutId = requestTimeouts.get(requestId);
  if (timeoutId != null) {
    clearTimeout(timeoutId);
    requestTimeouts.delete(requestId);
  }
}

async function failRequest(requestId, session, error, profileUrl, debug) {
  if (!isActiveRequest(requestId)) return;

  clearRequestTimeout(requestId);

  const errorMessage = error || 'Could not load profile photos';
  const panelView = {
    type: MSG.RESOLVE_FAILED,
    error: errorMessage,
    profileUrl: profileUrl || session?.profileUrl,
    displayName: session?.displayName || 'Profile',
    requestId,
    debug: debug || session?.debug,
  };

  sendToPanel(panelView);

  await storeSession({
    ...session,
    status: 'failed',
    profileUrl: profileUrl || session?.profileUrl,
    requestId,
    error: errorMessage,
    debug: debug || session?.debug,
    panelView,
  });
}

function scheduleRequestTimeout(requestId, session, profileUrl) {
  clearRequestTimeout(requestId);

  const timeoutId = setTimeout(() => {
    requestTimeouts.delete(requestId);
    if (!isActiveRequest(requestId)) return;

    currentRequestAbort?.abort();
    failRequest(
      requestId,
      session,
      'Request timed out. Check your connection and try again.',
      profileUrl,
      session?.debug
    );
  }, REQUEST_TIMEOUT_MS);

  requestTimeouts.set(requestId, timeoutId);
}

async function resetExtensionState({ notifyPanel = true, panelMessage = null } = {}) {
  const requestId = ++activeRequestId;

  beginRequest();

  for (const [id, timeoutId] of requestTimeouts.entries()) {
    clearTimeout(timeoutId);
    requestTimeouts.delete(id);
  }

  await chrome.storage.session.remove('fbSearchHelperSession');
  lastPanelMessage = null;

  if (notifyPanel) {
    sendToPanel({
      type: MSG.RESET_EXTENSION,
      requestId,
      message: panelMessage,
    });
  }

  return requestId;
}

function isInProgressSessionStatus(status) {
  return status === 'loading' || status === 'loading_photos' || status === 'resolving';
}

async function handleTabContextChange(activeTabId) {
  if (isHelperPaginationTab(activeTabId)) return;

  const session = await getSession();
  if (!session?.tabId || !isInProgressSessionStatus(session.status)) return;
  if (activeTabId === session.tabId) return;

  await resetExtensionState({
    panelMessage:
      'Loading was cancelled because you switched tabs. Click Show photo profiles again.',
  });
}

async function storeSession(data) {
  await chrome.storage.session.set({ fbSearchHelperSession: data });
}

async function getSession() {
  const result = await chrome.storage.session.get('fbSearchHelperSession');
  return result.fbSearchHelperSession || null;
}

function sendDebugToPanel(debug, requestId) {
  if (!debug) return;
  sendToPanel(
    {
      type: MSG.DEBUG_INFO,
      debug,
      requestId,
    },
    { trackState: false }
  );
}

function buildPanelRestoreMessage(session) {
  if (!session?.requestId) return null;

  if (
    session.panelView?.type &&
    session.panelView.type !== MSG.RESET_EXTENSION &&
    session.panelView.type !== MSG.SHOW_WELCOME
  ) {
    return {
      ...session.panelView,
      requestId: session.requestId,
    };
  }

  if (
    lastPanelMessage &&
    lastPanelMessage.requestId === session.requestId &&
    PANEL_STATE_MESSAGE_TYPES.has(lastPanelMessage.type) &&
    lastPanelMessage.type !== MSG.RESET_EXTENSION &&
    lastPanelMessage.type !== MSG.SHOW_WELCOME
  ) {
    return lastPanelMessage;
  }

  if (session.status === 'complete' && Array.isArray(session.photos) && session.photos.length > 0) {
    return {
      type: MSG.PHOTOS_LOADED,
      photos: session.photos,
      displayName: session.displayName,
      albumUrl: session.albumUrl,
      profileUrl: session.profileUrl,
      requestId: session.requestId,
      debug: session.debug,
    };
  }

  if (session.status === 'iframe' && session.albumUrl) {
    return {
      type: MSG.LOAD_ALBUM,
      albumUrl: session.albumUrl,
      displayName: session.displayName,
      profileUrl: session.profileUrl,
      requestId: session.requestId,
      debug: session.debug,
      mode: 'iframe',
    };
  }

  if (session.status === 'failed') {
    return {
      type: MSG.RESOLVE_FAILED,
      error: session.error || 'Could not load profile photos',
      profileUrl: session.profileUrl,
      displayName: session.displayName,
      requestId: session.requestId,
      debug: session.debug,
    };
  }

  if (session.status === 'resolving') {
    return {
      type: MSG.OPEN_PROFILE_PHOTOS,
      displayName: session.displayName,
      profileUrl: session.profileUrl,
      requestId: session.requestId,
      status: 'loading',
      debug: session.debug,
    };
  }

  if (isInProgressSessionStatus(session.status)) {
    return {
      type: MSG.OPEN_PROFILE_PHOTOS,
      displayName: session.displayName,
      profileUrl: session.profileUrl,
      requestId: session.requestId,
      status: 'loading',
      debug: session.debug,
    };
  }

  return null;
}

async function loadPhotosPrimary(
  albumUrl,
  displayName,
  profileUrl,
  requestId,
  debug,
  signal,
  preloaded = {}
) {
  const loadStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();

  try {
    let html = preloaded.html || null;
    let photos = preloaded.photos || null;

    if (!html) {
      html = await fetchAlbumHtml(albumUrl, profileUrl, { signal });
    }
    if (!isActiveRequest(requestId)) return 'stale';

    if (!isProfilePicturesAlbumHtml(html) && !isProfilePhotosPageUrl(albumUrl) && !(photos?.length > 0)) {
      debug?.steps?.push('grid load rejected: album HTML is not profile pictures');
      sendDebugToPanel(debug, requestId);
      return false;
    }

    if (!photos) {
      photos = parseAlbumPhotos(html);
    }

    const elapsed = Math.round(
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - loadStartedAt
    );
    debug?.steps?.push(
      `grid parsed ${photos.length} photo(s) from ${albumUrl}${preloaded.html ? ' (cached html)' : ''} (${elapsed}ms)`
    );
    sendDebugToPanel(debug, requestId);

    if (photos.length > 0) {
      clearRequestTimeout(requestId);
      const panelView = {
        type: MSG.PHOTOS_LOADED,
        photos,
        displayName,
        albumUrl,
        profileUrl,
        requestId,
        debug,
      };
      sendToPanel(panelView);
      const existing = await getSession();
      if (!isActiveRequest(requestId)) return 'stale';
      await storeSession({
        ...existing,
        profileUrl,
        displayName,
        albumUrl,
        requestId,
        status: 'complete',
        photos,
        debug,
        panelView,
      });
      return true;
    }
  } catch (error) {
    if (!isActiveRequest(requestId)) return 'stale';
    if (error?.name === 'AbortError') return 'stale';
    if (isFetchTimeoutError(error)) return 'timeout';
    debug?.steps?.push(`grid load error: ${error.message}`);
    sendDebugToPanel(debug, requestId);
    console.warn('[FB Search Helper] Primary grid parse failed:', error);
  }

  return false;
}

async function resolveTabId(sender, existingSession) {
  if (sender.tab?.id) {
    try {
      const tab = sender.tab.url ? sender.tab : await chrome.tabs.get(sender.tab.id);
      if (isPeopleSearchUrl(tab.url)) return sender.tab.id;
    } catch {
      // Fall through to other strategies.
    }
  }

  if (existingSession?.tabId) {
    try {
      const tab = await chrome.tabs.get(existingSession.tabId);
      if (isPeopleSearchUrl(tab.url)) return tab.id;
    } catch {
      // Session tab was closed.
    }
  }

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.id && isPeopleSearchUrl(activeTab.url)) {
    return activeTab.id;
  }

  const facebookTabs = await chrome.tabs.query({ url: '*://*.facebook.com/*' });
  return facebookTabs.find((tab) => isPeopleSearchUrl(tab.url))?.id;
}

function openSidePanelImmediately(tabId) {
  enableSidePanelForTab(tabId).catch((error) => {
    console.error('[FB Search Helper] enableSidePanelForTab failed:', error);
  });

  chrome.sidePanel.open({ tabId }).catch((error) => {
    console.error('[FB Search Helper] sidePanel.open failed:', error);
  });
}

async function handleOpenProfilePhotos(message, sender) {
  const { profileUrl, displayName } = message;
  const requestId = ++activeRequestId;
  const signal = beginRequest();
  const existingSession = await getSession();
  const tabId = await resolveTabId(sender, existingSession);

  if (!profileUrl) return;

  const session = {
    profileUrl,
    displayName: displayName || 'Profile',
    tabId,
    albumUrl: null,
    requestId,
    status: 'loading',
  };

  if (!tabId) {
    await failRequest(
      requestId,
      session,
      'Could not find the Facebook search tab. Open a people search page and try again.',
      profileUrl
    );
    return;
  }

  try {
    await enableSidePanelForTab(tabId);
    await storeSession(session);

    sendToPanel({
      type: MSG.OPEN_PROFILE_PHOTOS,
      displayName: session.displayName,
      profileUrl,
      requestId,
      status: 'loading',
      debug: { profileUrl, steps: ['clicked Show photo profiles'] },
    });

    scheduleRequestTimeout(requestId, session, profileUrl);

    const resolved = await resolveProfilePhotosAlbumUrl(profileUrl, {
      signal,
      onProgress: (progressDebug) => {
        session.debug = progressDebug;
        sendDebugToPanel(progressDebug, requestId);
        storeSession({ ...session, debug: progressDebug }).catch(() => {});
      },
    });
    if (!isActiveRequest(requestId)) return;

    sendDebugToPanel(resolved.debug, requestId);

    session.profileUrl = resolved.profileUrl;
    session.debug = resolved.debug;

    let preloaded = {};
    if (resolved.needsIframeResolve || !resolved.albumUrl) {
      await storeSession({ ...session, status: 'resolving', profileUrl: resolved.profileUrl, debug: resolved.debug });

      const tabResolved = await resolveAlbumUrlInHiddenTab({
        profileUrl: resolved.profileUrl,
        requestId,
        signal,
        debug: resolved.debug,
        onProgress: (progressDebug) => {
          session.debug = progressDebug;
          sendDebugToPanel(progressDebug, requestId);
          storeSession({ ...session, debug: progressDebug, status: 'resolving' }).catch(() => {});
        },
      });
      if (!isActiveRequest(requestId)) return;

      if (!tabResolved.albumUrl) {
        await failRequest(
          requestId,
          session,
          NO_PROFILE_PHOTOS_MESSAGE,
          resolved.profileUrl,
          resolved.debug
        );
        return;
      }

      resolved.albumUrl = tabResolved.albumUrl;
      session.albumUrl = tabResolved.albumUrl;
      session.debug = resolved.debug;
      await storeSession({ ...session, status: 'loading_photos', albumUrl: tabResolved.albumUrl });
    } else {
      session.albumUrl = resolved.albumUrl;
      preloaded = {
        html: resolved.albumHtml,
        photos: resolved.preloadedPhotos,
      };
      await storeSession({ ...session, status: 'loading_photos' });
    }

    const gridResult = await loadPhotosPrimary(
      resolved.albumUrl,
      session.displayName,
      resolved.profileUrl,
      requestId,
      resolved.debug,
      signal,
      preloaded
    );

    if (!isActiveRequest(requestId) || gridResult === 'stale') return;

    if (gridResult === 'timeout') {
      await failRequest(
        requestId,
        session,
        'Loading timed out. Check your connection and try again.',
        resolved.profileUrl,
        resolved.debug
      );
      return;
    }

    if (gridResult === true) {
      return;
    }

    clearRequestTimeout(requestId);
    const panelView = {
      type: MSG.LOAD_ALBUM,
      albumUrl: resolved.albumUrl,
      displayName: session.displayName,
      profileUrl: resolved.profileUrl,
      mode: 'iframe',
      requestId,
      debug: resolved.debug,
    };
    sendToPanel(panelView);
    await storeSession({ ...session, status: 'iframe', panelView });
  } catch (error) {
    if (!isActiveRequest(requestId)) return;
    if (error?.name === 'AbortError') return;

    console.error('[FB Search Helper] Failed to resolve profile photos:', error);
    await failRequest(
      requestId,
      session,
      error.message || 'Could not load profile photos',
      profileUrl,
      session.debug
    );
  }
}

async function handleResolveFailed(message) {
  if (settleTabResolveWaiter(message.requestId, { albumUrl: null })) {
    return;
  }

  const session = await getSession();
  const requestId = message.requestId ?? session?.requestId ?? activeRequestId;

  if (!isActiveRequest(requestId)) return;

  clearRequestTimeout(requestId);

  sendToPanel({
    type: MSG.RESOLVE_FAILED,
    error: message.error || 'Could not load profile photos',
    profileUrl: message.profileUrl || session?.profileUrl,
    displayName: message.displayName || session?.displayName || 'Profile',
    requestId,
    debug: session?.debug,
  });

  await storeSession({
    ...session,
    status: 'failed',
    profileUrl: message.profileUrl || session?.profileUrl,
    requestId,
  });
}

async function handleAlbumFound(message) {
  if (settleTabResolveWaiter(message.requestId, { albumUrl: message.albumUrl })) {
    return;
  }

  const session = await getSession();
  const requestId = message.requestId ?? session?.requestId ?? activeRequestId;

  if (!isActiveRequest(requestId)) return;

  const albumUrl = message.albumUrl;
  const displayName = message.displayName || session?.displayName || 'Profile';
  const profileUrl = message.profileUrl || session?.profileUrl;

  if (!albumUrl) return;

  await storeSession({
    ...session,
    albumUrl,
    profileUrl,
    displayName,
    requestId,
    status: 'loading_photos',
  });

  const gridResult = await loadPhotosPrimary(
    albumUrl,
    displayName,
    profileUrl,
    requestId,
    session?.debug,
    currentRequestAbort?.signal
  );

  if (!isActiveRequest(requestId) || gridResult === 'stale') return;

  if (gridResult === 'timeout') {
    await failRequest(
      requestId,
      session,
      'Loading timed out. Check your connection and try again.',
      profileUrl,
      session?.debug
    );
    return;
  }

  if (gridResult === true) {
    return;
  }

  clearRequestTimeout(requestId);
  const panelView = {
    type: MSG.LOAD_ALBUM,
    albumUrl,
    displayName,
    profileUrl,
    mode: 'iframe',
    requestId,
  };
  sendToPanel(panelView);
  await storeSession({
    ...session,
    albumUrl,
    profileUrl,
    displayName,
    requestId,
    status: 'iframe',
    panelView,
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel') return;

  panelPort = port;

  port.onDisconnect.addListener(() => {
    if (panelPort === port) panelPort = null;
  });

  port.onMessage.addListener(async (message) => {
    if (message.type === MSG.PANEL_READY) {
      const session = await getSession();
      const restoreMessage = buildPanelRestoreMessage(session);

      if (restoreMessage) {
        port.postMessage(restoreMessage);
        return;
      }

      port.postMessage({ type: MSG.SHOW_WELCOME, requestId: activeRequestId });
    }

    if (message.type === MSG.GET_SESSION) {
      const session = await getSession();
      port.postMessage({ type: MSG.GET_SESSION, session });
    }

    if (message.type === MSG.RESET_EXTENSION) {
      await resetExtensionState({ notifyPanel: false });
      port.postMessage({
        type: MSG.RESET_EXTENSION,
        requestId: activeRequestId,
      });
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === MSG.OPEN_PROFILE_PHOTOS) {
    const tabId = sender.tab?.id;
    if (tabId) {
      openSidePanelImmediately(tabId);
    }

    handleOpenProfilePhotos(message, sender).catch((error) => {
      console.error('[FB Search Helper] handleOpenProfilePhotos failed:', error);
    });
    sendResponse({ ok: true, requestId: activeRequestId });
    return false;
  }

  if (message.type === MSG.ALBUM_FOUND) {
    handleAlbumFound(message).catch((error) => {
      console.error('[FB Search Helper] handleAlbumFound failed:', error);
    });
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MSG.RESOLVE_FAILED) {
    handleResolveFailed(message).catch((error) => {
      console.error('[FB Search Helper] handleResolveFailed failed:', error);
    });
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MSG.RESET_EXTENSION) {
    resetExtensionState({ notifyPanel: false })
      .then((requestId) => {
        sendToPanel({ type: MSG.RESET_EXTENSION, requestId });
        sendResponse({ ok: true, requestId });
      })
      .catch((error) => {
        console.error('[FB Search Helper] resetExtensionState failed:', error);
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  return false;
});
