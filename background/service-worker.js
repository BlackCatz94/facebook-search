import { MSG } from '../lib/messaging.js';
import { isProfilePicturesAlbumHtml } from '../lib/photo-parser.js';
import {
  fetchAlbumHtml,
  getPhotosAlbumsPageUrl,
  parseAlbumPhotos,
  resolveProfilePhotosAlbumUrl,
} from '../lib/profile-resolver.js';

const DNR_RULE_ID = 1;
let panelPort = null;
let lastPanelMessage = null;
let activeRequestId = 0;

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

function sendToPanel(message) {
  lastPanelMessage = message;

  if (panelPort) {
    try {
      panelPort.postMessage(message);
      return true;
    } catch (error) {
      console.warn('[FB Search Helper] panel port post failed:', error);
      panelPort = null;
    }
  }

  chrome.runtime.sendMessage(message).catch(() => {});
  return false;
}

function isActiveRequest(requestId) {
  return requestId === activeRequestId;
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
  sendToPanel({
    type: MSG.DEBUG_INFO,
    debug,
    requestId,
  });
}

async function loadPhotosPrimary(albumUrl, displayName, profileUrl, requestId, debug) {
  try {
    const html = await fetchAlbumHtml(albumUrl, profileUrl);
    if (!isActiveRequest(requestId)) return 'stale';

    if (!isProfilePicturesAlbumHtml(html)) {
      debug?.steps?.push('grid load rejected: album HTML is not profile pictures');
      sendDebugToPanel(debug, requestId);
      return false;
    }

    const photos = parseAlbumPhotos(html);
    debug?.steps?.push(`grid parsed ${photos.length} photo(s) from ${albumUrl}`);
    sendDebugToPanel(debug, requestId);

    if (photos.length > 0) {
      sendToPanel({
        type: MSG.PHOTOS_LOADED,
        photos,
        displayName,
        albumUrl,
        profileUrl,
        requestId,
        debug,
      });
      return true;
    }
  } catch (error) {
    debug?.steps?.push(`grid load error: ${error.message}`);
    sendDebugToPanel(debug, requestId);
    console.warn('[FB Search Helper] Primary grid parse failed:', error);
  }

  return false;
}

async function resolveTabId(sender, existingSession) {
  if (sender.tab?.id) return sender.tab.id;
  if (existingSession?.tabId) return existingSession.tabId;

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.id && isPeopleSearchUrl(activeTab.url)) {
    return activeTab.id;
  }

  const searchTabs = await chrome.tabs.query({ url: '*://*.facebook.com/search/people*' });
  return searchTabs[0]?.id;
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
  const existingSession = await getSession();
  const tabId = await resolveTabId(sender, existingSession);

  if (!profileUrl) return;

  if (!tabId) {
    sendToPanel({
      type: MSG.RESOLVE_FAILED,
      error:
        'Could not find the Facebook search tab. Open a people search page and try again.',
      profileUrl,
      displayName: displayName || existingSession?.displayName || 'Profile',
      requestId,
    });
    return;
  }

  const session = {
    profileUrl,
    displayName: displayName || 'Profile',
    tabId,
    albumUrl: null,
    requestId,
    status: 'loading',
  };

  await storeSession(session);

  sendToPanel({
    type: MSG.OPEN_PROFILE_PHOTOS,
    displayName: session.displayName,
    profileUrl,
    requestId,
    status: 'loading',
    debug: { profileUrl, steps: ['clicked Show photo profiles'] },
  });

  try {
    const resolved = await resolveProfilePhotosAlbumUrl(profileUrl);
    if (!isActiveRequest(requestId)) return;

    sendDebugToPanel(resolved.debug, requestId);

    session.profileUrl = resolved.profileUrl;
    session.debug = resolved.debug;

    if (resolved.needsIframeResolve || !resolved.albumUrl) {
      sendToPanel({
        type: MSG.RESOLVE_IN_IFRAME,
        profileUrl: resolved.profileUrl,
        resolveUrl: getPhotosAlbumsPageUrl(resolved.profileUrl),
        displayName: session.displayName,
        requestId,
        debug: resolved.debug,
      });
      await storeSession({ ...session, status: 'resolving' });
      return;
    }

    session.albumUrl = resolved.albumUrl;
    await storeSession({ ...session, status: 'loading_photos' });

    const gridResult = await loadPhotosPrimary(
      resolved.albumUrl,
      session.displayName,
      resolved.profileUrl,
      requestId,
      resolved.debug
    );

    if (!isActiveRequest(requestId)) return;

    if (gridResult === true) {
      return;
    }

    sendToPanel({
      type: MSG.LOAD_ALBUM,
      albumUrl: resolved.albumUrl,
      displayName: session.displayName,
      profileUrl: resolved.profileUrl,
      mode: 'iframe',
      requestId,
      debug: resolved.debug,
    });
  } catch (error) {
    if (!isActiveRequest(requestId)) return;

    console.error('[FB Search Helper] Failed to resolve profile photos:', error);
    sendToPanel({
      type: MSG.RESOLVE_FAILED,
      error: error.message || 'Could not load profile photos',
      profileUrl,
      displayName: session.displayName,
      requestId,
      debug: session.debug,
    });
  }
}

async function handleResolveFailed(message) {
  const session = await getSession();
  const requestId = message.requestId ?? session?.requestId ?? activeRequestId;

  if (!isActiveRequest(requestId)) return;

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
    session?.debug
  );

  if (!isActiveRequest(requestId)) return;

  if (gridResult === true) {
    return;
  }

  sendToPanel({
    type: MSG.LOAD_ALBUM,
    albumUrl,
    displayName,
    profileUrl,
    mode: 'iframe',
    requestId,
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

      if (
        lastPanelMessage &&
        lastPanelMessage.requestId === session?.requestId
      ) {
        port.postMessage(lastPanelMessage);
        return;
      }

      if (session?.status === 'resolving') {
        port.postMessage({
          type: MSG.RESOLVE_IN_IFRAME,
          profileUrl: session.profileUrl,
          displayName: session.displayName,
          requestId: session.requestId,
        });
        return;
      }

      if (session?.status === 'loading' || session?.status === 'loading_photos') {
        port.postMessage({
          type: MSG.OPEN_PROFILE_PHOTOS,
          displayName: session.displayName,
          profileUrl: session.profileUrl,
          requestId: session.requestId,
          status: 'loading',
        });
        return;
      }

      port.postMessage({ type: MSG.SHOW_WELCOME, requestId: activeRequestId });
    }

    if (message.type === MSG.GET_SESSION) {
      const session = await getSession();
      port.postMessage({ type: MSG.GET_SESSION, session });
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === MSG.OPEN_PROFILE_PHOTOS) {
    const tabId = sender.tab?.id;
    if (tabId) {
      openSidePanelImmediately(tabId);
    }

    handleOpenProfilePhotos(message, sender);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MSG.ALBUM_FOUND) {
    handleAlbumFound(message);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MSG.RESOLVE_FAILED) {
    handleResolveFailed(message);
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
