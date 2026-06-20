import { MSG } from '../lib/messaging.js';
import { deriveProgressStage } from '../lib/progress-stages.js';
import { MAX_PROFILE_PHOTOS } from '../lib/pagination-limits.js';
import { isProfilePicturesAlbumHtml, isProfilePhotosPageUrl } from '../lib/photo-parser.js';
import {
  fetchAlbumHtml,
  normalizeProfileUrl,
  parseAlbumPhotos,
  resolveProfilePhotosAlbumUrl,
} from '../lib/profile-resolver.js';
import { closeWarmPaginationTab } from '../lib/tab-album-pagination.js';
import {
  resolveAlbumUrlInHiddenTab,
  settleTabResolveWaiter,
  isTabResolveFinished,
} from '../lib/tab-album-resolver.js';

const NO_PROFILE_PHOTOS_MESSAGE = 'No profile photos found for this account.';

const DNR_RULE_ID = 1;
const REQUEST_TIMEOUT_MS = 75000;
let panelPort = null;
let nextPanelTabId = 1;
let nextRequestId = 0;
const profileJobs = new Map();
const requestTimeouts = new Map();
let activePanelTabId = null;

const PANEL_STATE_MESSAGE_TYPES = new Set([
  MSG.TAB_OPEN,
  MSG.TAB_FOCUS,
  MSG.PHOTOS_LOADED,
  MSG.PHOTOS_PARTIAL,
  MSG.LOAD_ALBUM,
  MSG.RESOLVE_IN_IFRAME,
  MSG.RESOLVE_FAILED,
  MSG.PROGRESS_UPDATE,
  MSG.SHOW_WELCOME,
  MSG.RESET_EXTENSION,
  MSG.RESTORE_TABS,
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

function allocatePanelTabId() {
  return `tab-${nextPanelTabId++}`;
}

function allocateRequestId() {
  return ++nextRequestId;
}

function isActiveJob(panelTabId, requestId) {
  const job = profileJobs.get(panelTabId);
  return job?.requestId === requestId;
}

function isInProgressStatus(status) {
  return status === 'loading' || status === 'loading_photos' || status === 'resolving';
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
  sendToPanel({ type: MSG.SHOW_WELCOME });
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

function sendToPanel(message, { trackState = true } = {}) {
  if (trackState && PANEL_STATE_MESSAGE_TYPES.has(message.type)) {
    // tracked per-tab in session storage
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

function isFetchTimeoutError(error) {
  return error?.name === 'TimeoutError';
}

function clearRequestTimeout(requestId) {
  const timeoutId = requestTimeouts.get(requestId);
  if (timeoutId != null) {
    clearTimeout(timeoutId);
    requestTimeouts.delete(requestId);
  }
}

function createJobAbortController(panelTabId) {
  const job = profileJobs.get(panelTabId);
  if (job?.abort) {
    job.abort.abort();
  }
  const abort = new AbortController();
  if (job) {
    job.abort = abort;
  }
  return abort;
}

function abortJob(panelTabId) {
  const job = profileJobs.get(panelTabId);
  if (!job) return;
  clearRequestTimeout(job.requestId);
  job.abort?.abort();
  profileJobs.delete(panelTabId);
}

function abortAllJobs() {
  for (const panelTabId of profileJobs.keys()) {
    abortJob(panelTabId);
  }
}

function ensureJobAbort(job) {
  if (!job?.abort || job.abort.signal.aborted) {
    createJobAbortController(job.panelTabId);
  }
  return job.abort?.signal;
}

async function persistSessionFromJobs(searchTabId) {
  const session = await getSession();
  const resolvedSearchTabId = searchTabId ?? session?.searchTabId ?? null;
  const resolvedActiveTabId =
    activePanelTabId ??
    session?.activePanelTabId ??
    (profileJobs.size > 0 ? [...profileJobs.keys()][profileJobs.size - 1] : null);

  const tabById = new Map();

  for (const tab of session?.tabs ?? []) {
    tabById.set(tab.panelTabId, tab);
  }

  for (const job of profileJobs.values()) {
    tabById.set(job.panelTabId, {
      panelTabId: job.panelTabId,
      profileUrl: job.profileUrl,
      displayName: job.displayName,
      previewAvatar: job.previewAvatar || null,
      status: job.status,
      photos: job.photos || [],
      albumUrl: job.albumUrl || null,
      requestId: job.requestId,
      debug: job.debug || null,
      error: job.error || null,
      photoLimitReached: Boolean(job.photoLimitReached),
      progressStage: job.progressStage || null,
      progressDetail: job.progressDetail || null,
    });
  }

  await chrome.storage.session.set({
    fbSearchHelperSession: {
      searchTabId: resolvedSearchTabId,
      activePanelTabId: resolvedActiveTabId,
      tabs: [...tabById.values()],
    },
  });
}

async function getSession() {
  const result = await chrome.storage.session.get('fbSearchHelperSession');
  return result.fbSearchHelperSession || null;
}

function sendDebugToPanel(debug, panelTabId, requestId) {
  if (!debug) return;
  sendToPanel(
    {
      type: MSG.DEBUG_INFO,
      debug,
      panelTabId,
      requestId,
    },
    { trackState: false }
  );
}

function sendProgressUpdate(job) {
  const { stage, detail } = deriveProgressStage(job.debug);
  job.progressStage = stage;
  job.progressDetail = detail;

  sendToPanel({
    type: MSG.PROGRESS_UPDATE,
    panelTabId: job.panelTabId,
    requestId: job.requestId,
    stage,
    detail,
  });
}

function sendPartialPhotos(job, photos, { complete = false, photoLimitReached = false } = {}) {
  job.photos = photos;
  if (photoLimitReached) {
    job.photoLimitReached = true;
  }

  sendToPanel({
    type: complete ? MSG.PHOTOS_LOADED : MSG.PHOTOS_PARTIAL,
    panelTabId: job.panelTabId,
    requestId: job.requestId,
    photos,
    displayName: job.displayName,
    profileUrl: job.profileUrl,
    albumUrl: job.albumUrl,
    debug: job.debug,
    photoLimitReached: Boolean(job.photoLimitReached),
    loading: !complete,
  });
}

function logProfileLoaded(job) {
  const total = job.debug?.phases?.total ?? job.debug?.fetchMs ?? '?';
  console.log(
    `[FB Search Helper] profile loaded in ${total}ms`,
    JSON.stringify(job.debug?.phases || {})
  );
}

async function failJob(job, error, profileUrl) {
  if (!profileJobs.has(job.panelTabId)) return;
  if (!isActiveJob(job.panelTabId, job.requestId)) return;

  clearRequestTimeout(job.requestId);

  const errorMessage = error || 'Could not load profile photos';
  job.status = 'failed';
  job.error = errorMessage;

  sendToPanel({
    type: MSG.RESOLVE_FAILED,
    error: errorMessage,
    profileUrl: profileUrl || job.profileUrl,
    displayName: job.displayName,
    panelTabId: job.panelTabId,
    requestId: job.requestId,
    debug: job.debug,
  });

  await persistSessionFromJobs(job.searchTabId);
}

function scheduleRequestTimeout(job) {
  clearRequestTimeout(job.requestId);

  const timeoutId = setTimeout(() => {
    requestTimeouts.delete(job.requestId);
    if (!isActiveJob(job.panelTabId, job.requestId)) return;
    job.abort?.abort();
    failJob(job, 'Request timed out. Check your connection and try again.', job.profileUrl);
  }, REQUEST_TIMEOUT_MS);

  requestTimeouts.set(job.requestId, timeoutId);
}

async function resetExtensionState({ notifyPanel = true, panelMessage = null } = {}) {
  abortAllJobs();
  await closeWarmPaginationTab();

  for (const [, timeoutId] of requestTimeouts.entries()) {
    clearTimeout(timeoutId);
  }
  requestTimeouts.clear();

  await chrome.storage.session.remove('fbSearchHelperSession');
  activePanelTabId = null;

  if (notifyPanel) {
    sendToPanel({
      type: MSG.RESET_EXTENSION,
      message: panelMessage,
    });
  }
}

function tabRecordToJob(tabRecord, searchTabId) {
  const existing = profileJobs.get(tabRecord.panelTabId);
  return {
    panelTabId: tabRecord.panelTabId,
    requestId: tabRecord.requestId,
    profileUrl: tabRecord.profileUrl,
    displayName: tabRecord.displayName || 'Profile',
    previewAvatar: tabRecord.previewAvatar || null,
    searchTabId,
    status: tabRecord.status,
    photos: tabRecord.photos || [],
    albumUrl: tabRecord.albumUrl || null,
    debug: tabRecord.debug || null,
    error: tabRecord.error || null,
    photoLimitReached: Boolean(tabRecord.photoLimitReached),
    progressStage: tabRecord.progressStage || null,
    progressDetail: tabRecord.progressDetail || null,
    abort: existing?.abort && !existing.abort.signal.aborted ? existing.abort : null,
  };
}

function upsertJobFromTabRecord(tabRecord, searchTabId) {
  const job = tabRecordToJob(tabRecord, searchTabId);
  profileJobs.set(tabRecord.panelTabId, job);
  return job;
}

function restartStaleProfileJob(job) {
  if (!job || isLiveJob(job)) return;
  ensureJobAbort(job);
  scheduleRequestTimeout(job);
  runProfileJob(job).catch((error) => {
    console.error('[FB Search Helper] restartStaleProfileJob failed:', error);
  });
}

function resumeStaleInProgressJobs(session) {
  if (!session?.tabs?.length) return;

  for (const tab of session.tabs) {
    if (!isInProgressStatus(tab.status)) continue;
    const job = profileJobs.get(tab.panelTabId);
    if (!job || isLiveJob(job)) continue;
    restartStaleProfileJob(job);
  }
}

function jobToTabRecord(job) {
  return {
    panelTabId: job.panelTabId,
    requestId: job.requestId,
    profileUrl: job.profileUrl,
    displayName: job.displayName,
    previewAvatar: job.previewAvatar,
    status: job.status,
    photos: job.photos || [],
    albumUrl: job.albumUrl,
    debug: job.debug,
    error: job.error,
    photoLimitReached: job.photoLimitReached,
    progressStage: job.progressStage,
    progressDetail: job.progressDetail,
  };
}

function findExistingTab(session, profileUrl) {
  const normalized = normalizeProfileUrl(profileUrl);

  for (const job of profileJobs.values()) {
    if (normalizeProfileUrl(job.profileUrl) === normalized) {
      return jobToTabRecord(job);
    }
  }

  if (!session?.tabs?.length) return null;
  return session.tabs.find((tab) => normalizeProfileUrl(tab.profileUrl) === normalized) || null;
}

function isLiveJob(job) {
  return Boolean(job?.abort && !job.abort.signal.aborted);
}

function restoreJobsFromSession(session) {
  if (!session?.tabs?.length) return;

  if (session.activePanelTabId) {
    activePanelTabId = session.activePanelTabId;
  }

  for (const tab of session.tabs) {
    const live = profileJobs.get(tab.panelTabId);
    if (isLiveJob(live)) {
      continue;
    }

    profileJobs.set(tab.panelTabId, {
      panelTabId: tab.panelTabId,
      requestId: tab.requestId,
      profileUrl: tab.profileUrl,
      displayName: tab.displayName,
      previewAvatar: tab.previewAvatar,
      searchTabId: session.searchTabId,
      status: tab.status,
      photos: tab.photos || [],
      albumUrl: tab.albumUrl,
      debug: tab.debug,
      error: tab.error,
      photoLimitReached: tab.photoLimitReached,
      progressStage: tab.progressStage,
      progressDetail: tab.progressDetail,
      abort: null,
    });

    const idNum = Number.parseInt(String(tab.panelTabId).replace('tab-', ''), 10);
    if (!Number.isNaN(idNum) && idNum >= nextPanelTabId) {
      nextPanelTabId = idNum + 1;
    }
    if (tab.requestId >= nextRequestId) {
      nextRequestId = tab.requestId;
    }
  }
}

function buildRestoreMessages(session) {
  if (!session?.tabs?.length) return null;

  return {
    type: MSG.RESTORE_TABS,
    activePanelTabId: session.activePanelTabId,
    tabs: session.tabs.map((tab) => ({
      panelTabId: tab.panelTabId,
      profileUrl: tab.profileUrl,
      displayName: tab.displayName,
      previewAvatar: tab.previewAvatar,
      status: tab.status,
      photos: tab.photos || [],
      albumUrl: tab.albumUrl,
      requestId: tab.requestId,
      debug: tab.debug,
      error: tab.error,
      photoLimitReached: tab.photoLimitReached,
      progressStage: tab.progressStage,
      progressDetail: tab.progressDetail,
    })),
  };
}

async function loadPhotosPrimary(job, albumUrl, preloaded = {}) {
  const loadStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const signal = ensureJobAbort(job);

  try {
    let html = preloaded.html || null;
    let photos = preloaded.photos || job.photos || null;

    if (!html) {
      html = await fetchAlbumHtml(albumUrl, job.profileUrl, { signal });
    }
    if (!isActiveJob(job.panelTabId, job.requestId)) return 'stale';

    if (
      !isProfilePicturesAlbumHtml(html) &&
      !isProfilePhotosPageUrl(albumUrl) &&
      !(photos?.length > 0)
    ) {
      job.debug?.steps?.push('grid load rejected: album HTML is not profile pictures');
      sendDebugToPanel(job.debug, job.panelTabId, job.requestId);
      return false;
    }

    if (!photos) {
      photos = parseAlbumPhotos(html);
    }

    const elapsed = Math.round(
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - loadStartedAt
    );
    if (job.debug?.phases) {
      job.debug.phases.gridParse = (job.debug.phases.gridParse || 0) + elapsed;
      job.debug.phases.total = Object.values(job.debug.phases).reduce((a, b) => a + b, 0);
    }
    job.debug?.steps?.push(
      `grid parsed ${photos.length} photo(s) from ${albumUrl}${preloaded.html ? ' (cached html)' : ''} (${elapsed}ms)`
    );
    sendDebugToPanel(job.debug, job.panelTabId, job.requestId);
    sendProgressUpdate(job);

    if (photos.length > 0) {
      clearRequestTimeout(job.requestId);
      job.status = 'complete';
      job.albumUrl = albumUrl;
      sendPartialPhotos(job, photos, {
        complete: true,
        photoLimitReached: Boolean(job.photoLimitReached || job.debug?.photoLimitReached),
      });
      logProfileLoaded(job);
      await persistSessionFromJobs(job.searchTabId);
      return true;
    }
  } catch (error) {
    if (!isActiveJob(job.panelTabId, job.requestId)) return 'stale';
    if (error?.name === 'AbortError') return 'stale';
    if (isFetchTimeoutError(error)) return 'timeout';
    job.debug?.steps?.push(`grid load error: ${error.message}`);
    sendDebugToPanel(job.debug, job.panelTabId, job.requestId);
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
      // Fall through.
    }
  }

  if (existingSession?.searchTabId) {
    try {
      const tab = await chrome.tabs.get(existingSession.searchTabId);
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

function buildResolverOptions(job) {
  const signal = ensureJobAbort(job);

  return {
    signal,
    onProgress: (progressDebug) => {
      job.debug = progressDebug;
      sendDebugToPanel(progressDebug, job.panelTabId, job.requestId);
      sendProgressUpdate(job);
      persistSessionFromJobs(job.searchTabId).catch(() => {});
    },
    onPartialPhotos: (photos) => {
      if (!photos?.length) return;
      job.status = 'loading_photos';
      sendPartialPhotos(job, photos, { complete: false });
    },
    onPage: ({ photos }) => {
      if (!photos?.length) return;
      job.status = 'loading_photos';
      sendPartialPhotos(job, photos, {
        complete: false,
        photoLimitReached: photos.length >= MAX_PROFILE_PHOTOS,
      });
    },
  };
}

async function runProfileJob(job) {
  ensureJobAbort(job);
  scheduleRequestTimeout(job);

  try {
    const resolved = await resolveProfilePhotosAlbumUrl(job.profileUrl, buildResolverOptions(job));
    if (!isActiveJob(job.panelTabId, job.requestId)) return;

    sendDebugToPanel(resolved.debug, job.panelTabId, job.requestId);

    job.profileUrl = resolved.profileUrl;
    job.debug = resolved.debug;

    if (resolved.preloadedPhotos?.length) {
      job.albumUrl = resolved.albumUrl;
      sendPartialPhotos(job, resolved.preloadedPhotos, {
        complete: false,
        photoLimitReached: resolved.preloadedPhotos.length >= MAX_PROFILE_PHOTOS,
      });
    }

    let preloaded = {};
    if (resolved.needsIframeResolve || !resolved.albumUrl) {
      job.status = 'resolving';
      await persistSessionFromJobs(job.searchTabId);

      const tabResolved = await resolveAlbumUrlInHiddenTab({
        profileUrl: resolved.profileUrl,
        requestId: job.requestId,
        signal: ensureJobAbort(job),
        debug: resolved.debug,
        onProgress: (progressDebug) => {
          job.debug = progressDebug;
          sendDebugToPanel(progressDebug, job.panelTabId, job.requestId);
          sendProgressUpdate(job);
          persistSessionFromJobs(job.searchTabId).catch(() => {});
        },
      });
      if (!isActiveJob(job.panelTabId, job.requestId)) return;

      if (!tabResolved.albumUrl) {
        await failJob(job, NO_PROFILE_PHOTOS_MESSAGE, resolved.profileUrl);
        return;
      }

      resolved.albumUrl = tabResolved.albumUrl;
      job.albumUrl = tabResolved.albumUrl;
      job.debug = resolved.debug;
      job.status = 'loading_photos';
    } else {
      job.albumUrl = resolved.albumUrl;
      preloaded = {
        html: resolved.albumHtml,
        photos: resolved.preloadedPhotos || job.photos,
      };
      job.status = 'loading_photos';
    }

    await persistSessionFromJobs(job.searchTabId);

    const gridResult = await loadPhotosPrimary(job, resolved.albumUrl, preloaded);
    if (!isActiveJob(job.panelTabId, job.requestId) || gridResult === 'stale') return;

    if (gridResult === 'timeout') {
      await failJob(
        job,
        'Loading timed out. Check your connection and try again.',
        resolved.profileUrl
      );
      return;
    }

    if (gridResult === true) {
      return;
    }

    clearRequestTimeout(job.requestId);
    job.status = 'iframe';
    sendToPanel({
      type: MSG.LOAD_ALBUM,
      albumUrl: resolved.albumUrl,
      displayName: job.displayName,
      profileUrl: resolved.profileUrl,
      mode: 'iframe',
      panelTabId: job.panelTabId,
      requestId: job.requestId,
      debug: resolved.debug,
    });
    await persistSessionFromJobs(job.searchTabId);
  } catch (error) {
    if (!isActiveJob(job.panelTabId, job.requestId)) return;
    if (error?.name === 'AbortError') return;

    console.error('[FB Search Helper] Failed to resolve profile photos:', error);
    await failJob(job, error.message || 'Could not load profile photos', job.profileUrl);
  }
}

async function resumeProfileJob(tabRecord, searchTabId, previewAvatar) {
  const requestId = allocateRequestId();
  const job = tabRecordToJob(
    {
      ...tabRecord,
      requestId,
      previewAvatar: previewAvatar || tabRecord.previewAvatar || null,
      status: tabRecord.status === 'resolving' ? 'resolving' : 'loading_photos',
      debug: tabRecord.debug || {
        profileUrl: tabRecord.profileUrl,
        steps: ['resuming profile load after service worker restart'],
      },
    },
    searchTabId
  );

  profileJobs.set(job.panelTabId, job);
  createJobAbortController(job.panelTabId);

  await enableSidePanelForTab(searchTabId);

  sendToPanel({
    type: MSG.TAB_OPEN,
    panelTabId: job.panelTabId,
    requestId: job.requestId,
    profileUrl: job.profileUrl,
    displayName: job.displayName,
    previewAvatar: job.previewAvatar,
    status: 'loading',
    debug: job.debug,
  });

  if (job.photos.length > 0) {
    sendPartialPhotos(job, job.photos, { complete: false });
  }

  sendToPanel({
    type: MSG.TAB_FOCUS,
    panelTabId: job.panelTabId,
    requestId: job.requestId,
  });

  sendProgressUpdate(job);
  await persistSessionFromJobs(searchTabId);

  runProfileJob(job).catch((error) => {
    console.error('[FB Search Helper] resumeProfileJob failed:', error);
  });

  return { panelTabId: job.panelTabId, requestId: job.requestId };
}

async function handleOpenProfilePhotos(message, sender) {
  const { profileUrl, displayName, previewAvatar } = message;
  if (!profileUrl) return;

  const normalizedUrl = normalizeProfileUrl(profileUrl);
  const existingSession = await getSession();
  const searchTabId = await resolveTabId(sender, existingSession);

  if (!searchTabId) {
    const panelTabId = allocatePanelTabId();
    const requestId = allocateRequestId();
    sendToPanel({
      type: MSG.TAB_OPEN,
      panelTabId,
      requestId,
      profileUrl: normalizedUrl,
      displayName: displayName || 'Profile',
      previewAvatar: previewAvatar || null,
      status: 'failed',
    });
    sendToPanel({
      type: MSG.RESOLVE_FAILED,
      panelTabId,
      requestId,
      profileUrl: normalizedUrl,
      displayName: displayName || 'Profile',
      error: 'Could not find the Facebook search tab. Open a people search page and try again.',
    });
    return { panelTabId, requestId };
  }

  const existingTab = findExistingTab(existingSession, normalizedUrl);
  if (existingTab?.status === 'complete') {
    sendToPanel({
      type: MSG.TAB_OPEN,
      panelTabId: existingTab.panelTabId,
      requestId: existingTab.requestId,
      profileUrl: existingTab.profileUrl,
      displayName: existingTab.displayName,
      previewAvatar: existingTab.previewAvatar,
      status: 'complete',
      debug: existingTab.debug,
    });
    if (existingTab.photos?.length) {
      sendToPanel({
        type: MSG.PHOTOS_LOADED,
        panelTabId: existingTab.panelTabId,
        requestId: existingTab.requestId,
        photos: existingTab.photos,
        displayName: existingTab.displayName,
        profileUrl: existingTab.profileUrl,
        albumUrl: existingTab.albumUrl,
        debug: existingTab.debug,
        photoLimitReached: existingTab.photoLimitReached,
      });
    }
    sendToPanel({
      type: MSG.TAB_FOCUS,
      panelTabId: existingTab.panelTabId,
      requestId: existingTab.requestId,
    });
    activePanelTabId = existingTab.panelTabId;
    upsertJobFromTabRecord(existingTab, searchTabId);
    await persistSessionFromJobs(searchTabId);
    return { panelTabId: existingTab.panelTabId, requestId: existingTab.requestId };
  }

  if (existingTab && isInProgressStatus(existingTab.status)) {
    const liveJob = profileJobs.get(existingTab.panelTabId);
    if (isLiveJob(liveJob)) {
      sendToPanel({
        type: MSG.TAB_FOCUS,
        panelTabId: existingTab.panelTabId,
        requestId: existingTab.requestId,
      });
      return { panelTabId: existingTab.panelTabId, requestId: existingTab.requestId };
    }

    activePanelTabId = existingTab.panelTabId;
    return resumeProfileJob(existingTab, searchTabId, previewAvatar);
  }

  const panelTabId = allocatePanelTabId();
  const requestId = allocateRequestId();

  const job = {
    panelTabId,
    requestId,
    profileUrl: normalizedUrl,
    displayName: displayName || 'Profile',
    previewAvatar: previewAvatar || null,
    searchTabId,
    status: 'loading',
    photos: [],
    albumUrl: null,
    debug: { profileUrl: normalizedUrl, steps: ['clicked Show photo profiles'] },
    error: null,
    photoLimitReached: false,
    abort: null,
  };

  profileJobs.set(panelTabId, job);
  createJobAbortController(panelTabId);
  activePanelTabId = panelTabId;

  await enableSidePanelForTab(searchTabId);

  sendToPanel({
    type: MSG.TAB_OPEN,
    panelTabId,
    requestId,
    profileUrl: normalizedUrl,
    displayName: job.displayName,
    previewAvatar: job.previewAvatar,
    status: 'loading',
    debug: job.debug,
  });

  sendProgressUpdate(job);
  await persistSessionFromJobs(searchTabId);

  runProfileJob(job).catch((error) => {
    console.error('[FB Search Helper] runProfileJob failed:', error);
  });

  return { panelTabId, requestId };
}

async function handleTabClose(panelTabId) {
  abortJob(panelTabId);

  const session = await getSession();
  if (!session?.tabs) return;

  session.tabs = session.tabs.filter((tab) => tab.panelTabId !== panelTabId);
  if (session.activePanelTabId === panelTabId) {
    activePanelTabId = session.tabs[session.tabs.length - 1]?.panelTabId || null;
    session.activePanelTabId = activePanelTabId;
  }

  if (session.tabs.length === 0) {
    await chrome.storage.session.remove('fbSearchHelperSession');
  } else {
    await chrome.storage.session.set({ fbSearchHelperSession: session });
  }
}

async function handleTabActivate(panelTabId) {
  activePanelTabId = panelTabId;

  const session = await getSession();
  if (!session) {
    await persistSessionFromJobs(null);
    return;
  }

  session.activePanelTabId = panelTabId;
  await chrome.storage.session.set({ fbSearchHelperSession: session });
}

async function handleResolveFailed(message) {
  if (settleTabResolveWaiter(message.requestId, { albumUrl: null })) {
    return;
  }

  if (isTabResolveFinished(message.requestId)) {
    return;
  }

  const job = [...profileJobs.values()].find((entry) => entry.requestId === message.requestId);
  if (!job || !isActiveJob(job.panelTabId, job.requestId)) return;

  clearRequestTimeout(job.requestId);

  job.status = 'failed';
  job.error = message.error || 'Could not load profile photos';

  sendToPanel({
    type: MSG.RESOLVE_FAILED,
    error: job.error,
    profileUrl: message.profileUrl || job.profileUrl,
    displayName: message.displayName || job.displayName,
    panelTabId: job.panelTabId,
    requestId: job.requestId,
    debug: job.debug,
  });

  await persistSessionFromJobs(job.searchTabId);
}

async function handleAlbumFound(message) {
  if (settleTabResolveWaiter(message.requestId, { albumUrl: message.albumUrl })) {
    return;
  }

  if (isTabResolveFinished(message.requestId)) {
    return;
  }

  const job = [...profileJobs.values()].find((entry) => entry.requestId === message.requestId);
  if (!job || !isActiveJob(job.panelTabId, job.requestId)) return;

  const albumUrl = message.albumUrl;
  if (!albumUrl) return;

  job.albumUrl = albumUrl;
  job.profileUrl = message.profileUrl || job.profileUrl;
  job.displayName = message.displayName || job.displayName;
  job.status = 'loading_photos';

  await persistSessionFromJobs(job.searchTabId);

  const gridResult = await loadPhotosPrimary(job, albumUrl);
  if (!isActiveJob(job.panelTabId, job.requestId) || gridResult === 'stale') return;

  if (gridResult === 'timeout') {
    await failJob(
      job,
      'Loading timed out. Check your connection and try again.',
      job.profileUrl
    );
    return;
  }

  if (gridResult === true) {
    return;
  }

  clearRequestTimeout(job.requestId);
  job.status = 'iframe';
  sendToPanel({
    type: MSG.LOAD_ALBUM,
    albumUrl,
    displayName: job.displayName,
    profileUrl: job.profileUrl,
    mode: 'iframe',
    panelTabId: job.panelTabId,
    requestId: job.requestId,
  });
  await persistSessionFromJobs(job.searchTabId);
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
      restoreJobsFromSession(session);
      const restoreMessage = buildRestoreMessages(session);

      if (restoreMessage) {
        port.postMessage(restoreMessage);
        resumeStaleInProgressJobs(session);
        return;
      }

      port.postMessage({ type: MSG.SHOW_WELCOME });
    }

    if (message.type === MSG.GET_SESSION) {
      const session = await getSession();
      port.postMessage({ type: MSG.GET_SESSION, session });
    }

    if (message.type === MSG.TAB_CLOSE) {
      await handleTabClose(message.panelTabId);
    }

    if (message.type === MSG.TAB_ACTIVATE) {
      await handleTabActivate(message.panelTabId);
    }

    if (message.type === MSG.RESET_EXTENSION) {
      await resetExtensionState({ notifyPanel: false });
      port.postMessage({ type: MSG.RESET_EXTENSION });
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === MSG.OPEN_PROFILE_PHOTOS) {
    const tabId = sender.tab?.id;
    if (tabId) {
      openSidePanelImmediately(tabId);
    }

    handleOpenProfilePhotos(message, sender)
      .then((result) => {
        sendResponse({ ok: true, ...result });
      })
      .catch((error) => {
        console.error('[FB Search Helper] handleOpenProfilePhotos failed:', error);
        sendResponse({ ok: false, error: error.message });
      });
    return true;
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
      .then(() => {
        sendToPanel({ type: MSG.RESET_EXTENSION });
        sendResponse({ ok: true });
      })
      .catch((error) => {
        console.error('[FB Search Helper] resetExtensionState failed:', error);
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  return false;
});
