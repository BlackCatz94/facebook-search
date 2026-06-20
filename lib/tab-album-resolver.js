import { getPhotosAlbumsPageUrl } from './profile-resolver.js';

const TAB_LOAD_TIMEOUT_MS = 15000;
const RESOLVE_TIMEOUT_MS = 22000;

const tabResolveWaiters = new Map();
const tabResolveFinished = new Set();
const helperResolverTabIds = new Set();

export function isHelperResolverTab(tabId) {
  return helperResolverTabIds.has(tabId);
}

export function isTabResolveFinished(requestId) {
  return tabResolveFinished.has(requestId);
}

export function beginTabResolve(requestId) {
  tabResolveFinished.delete(requestId);
  tabResolveWaiters.delete(requestId);
}

function markTabResolveFinished(requestId) {
  tabResolveFinished.add(requestId);
  tabResolveWaiters.delete(requestId);
}

export function buildResolverTabUrl(profileUrl, requestId) {
  const url = new URL(getPhotosAlbumsPageUrl(profileUrl));
  url.searchParams.set('fbSearchHelperResolver', '1');
  url.searchParams.set('fbSearchHelperRequestId', String(requestId));
  return url.href;
}

export function settleTabResolveWaiter(requestId, result) {
  const waiter = tabResolveWaiters.get(requestId);
  if (!waiter) return false;
  markTabResolveFinished(requestId);
  waiter.resolve(result);
  return true;
}

function waitForTabResolve(requestId, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      markTabResolveFinished(requestId);
      resolve({ albumUrl: null, timedOut: true });
    }, timeoutMs);

    const onAbort = () => {
      clearTimeout(timeoutId);
      markTabResolveFinished(requestId);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    tabResolveWaiters.set(requestId, {
      resolve: (result) => {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      },
    });
  });
}

function waitForTabComplete(tabId, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const timeoutId = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`Resolver tab load timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      clearTimeout(timeoutId);
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== 'complete') return;
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }

    chrome.tabs.onUpdated.addListener(listener);

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === 'complete') {
          clearTimeout(timeoutId);
          signal?.removeEventListener('abort', onAbort);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      })
      .catch((error) => {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onAbort);
        chrome.tabs.onUpdated.removeListener(listener);
        reject(error);
      });
  });
}

export async function resolveAlbumUrlInHiddenTab({
  profileUrl,
  requestId,
  signal,
  debug,
  onProgress,
}) {
  if (typeof chrome === 'undefined' || !chrome.tabs?.create) {
    debug?.steps?.push('hidden tab resolver unavailable (no chrome.tabs)');
    onProgress?.(debug);
    return { albumUrl: null };
  }

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  let tabId = null;

  try {
    beginTabResolve(requestId);
    debug?.steps?.push('trying hidden tab resolver');
    onProgress?.(debug);

    const resolveUrl = buildResolverTabUrl(profileUrl, requestId);
    const tab = await chrome.tabs.create({ url: resolveUrl, active: false });
    tabId = tab.id;
    helperResolverTabIds.add(tabId);

    await waitForTabComplete(tabId, TAB_LOAD_TIMEOUT_MS, signal);

    const result = await waitForTabResolve(requestId, RESOLVE_TIMEOUT_MS, signal);
    if (result.albumUrl) {
      debug?.steps?.push(`hidden tab resolver found album: ${result.albumUrl}`);
    } else if (result.timedOut) {
      debug?.steps?.push('hidden tab resolver timed out');
    } else {
      debug?.steps?.push('hidden tab resolver found no profile photos album');
    }
    onProgress?.(debug);

    return { albumUrl: result.albumUrl || null };
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    debug?.steps?.push(`hidden tab resolver failed: ${error.message}`);
    onProgress?.(debug);
    return { albumUrl: null };
  } finally {
    if (tabId != null) {
      helperResolverTabIds.delete(tabId);
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        // Tab may already be closed.
      }
    }
  }
}
