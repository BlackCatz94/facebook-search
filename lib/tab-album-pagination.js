import { MAX_PAGES, MAX_PROFILE_PHOTOS } from './pagination-limits.js';

const TAB_LOAD_TIMEOUT_MS = 15000;
const SCRIPT_TIMEOUT_MS = 45000;
const HOOK_FILE = 'content/album-graphql-hook.js';
const INJECT_FILE = 'content/album-page-pagination.js';

const helperTabIds = new Set();
let warmPaginationTabId = null;
let paginationChain = Promise.resolve();

function runExclusivePagination(task) {
  const run = paginationChain.then(task, task);
  paginationChain = run.catch(() => {});
  return run;
}

export function isHelperPaginationTab(tabId) {
  return helperTabIds.has(tabId);
}

export async function closeWarmPaginationTab() {
  if (warmPaginationTabId == null) return;
  const tabId = warmPaginationTabId;
  warmPaginationTabId = null;
  helperTabIds.delete(tabId);
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // Tab may already be closed.
  }
}

function withTimeout(promise, timeoutMs, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }),
  ]);
}

function waitForTabComplete(tabId, timeoutMs = TAB_LOAD_TIMEOUT_MS, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const timeoutId = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`Album tab load timeout after ${timeoutMs}ms`));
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

async function acquirePaginationTab(albumUrl) {
  if (warmPaginationTabId != null) {
    try {
      await chrome.tabs.update(warmPaginationTabId, { url: albumUrl, active: false });
      helperTabIds.add(warmPaginationTabId);
      return warmPaginationTabId;
    } catch {
      warmPaginationTabId = null;
    }
  }

  const tab = await chrome.tabs.create({ url: albumUrl, active: false });
  warmPaginationTabId = tab.id;
  helperTabIds.add(tab.id);
  return tab.id;
}

async function releasePaginationTab(tabId) {
  if (tabId == null) return;
  try {
    await chrome.tabs.update(tabId, { url: 'about:blank', active: false });
  } catch {
    warmPaginationTabId = null;
    helperTabIds.delete(tabId);
  }
}

export async function paginateAlbumPhotosInTab(options) {
  return runExclusivePagination(() => paginateAlbumPhotosInTabImpl(options));
}

async function paginateAlbumPhotosInTabImpl({
  albumUrl,
  initialPhotos = [],
  initialCursor = null,
  maxPhotos = MAX_PROFILE_PHOTOS,
  maxPages = MAX_PAGES,
  prefetchedHtml = '',
  docCandidates = [],
  debug,
  signal,
  onProgress,
}) {
  if (typeof chrome === 'undefined' || !chrome.tabs?.create || !chrome.scripting?.executeScript) {
    debug?.steps?.push('tab pagination unavailable (no chrome.tabs/scripting)');
    onProgress?.(debug);
    return null;
  }

  if (signal?.aborted) return null;

  let tabId = null;
  let keepWarm = false;

  try {
    debug?.steps?.push('tab pagination: opening hidden album tab');
    onProgress?.(debug);

    tabId = await acquirePaginationTab(albumUrl);
    debug?.steps?.push(`tab pagination: opened album tab ${tabId}`);
    onProgress?.(debug);

    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        files: [HOOK_FILE],
        injectImmediately: true,
      });
      debug?.steps?.push('tab pagination: early graphql hook injected');
      onProgress?.(debug);
    } catch {
      debug?.steps?.push('tab pagination: early graphql hook skipped (tab not injectable yet)');
      onProgress?.(debug);
    }

    await waitForTabComplete(tabId, TAB_LOAD_TIMEOUT_MS, signal);
    if (signal?.aborted) return null;

    debug?.steps?.push('tab pagination: album tab loaded, injecting script');
    onProgress?.(debug);

    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: [INJECT_FILE],
    });

    const scriptResult = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: async (options) => {
          if (typeof window.__fbSearchHelperPaginateAlbum !== 'function') {
            return {
              photos: options.initialPhotos,
              pagination: { pagesFetched: 0 },
              steps: ['inject missing'],
            };
          }
          return window.__fbSearchHelperPaginateAlbum(options);
        },
        args: [
          {
            albumUrl,
            initialPhotos,
            initialCursor,
            maxPhotos,
            maxPages,
            prefetchedHtml,
            docCandidates,
          },
        ],
      }),
      SCRIPT_TIMEOUT_MS,
      'Page pagination script'
    );

    const [{ result }] = scriptResult;

    if (result?.steps?.length) {
      for (const step of result.steps) {
        debug?.steps?.push(step);
      }
      onProgress?.(debug);
    }

    if (result?.photos?.length > initialPhotos.length) {
      debug?.steps?.push(
        `tab pagination success: ${result.photos.length} photo(s), source=${result.pagination?.source || 'unknown'}`
      );
      onProgress?.(debug);
      keepWarm = true;
      return result;
    }

    debug?.steps?.push('tab pagination returned no additional photos');
    onProgress?.(debug);
    keepWarm = true;
    return result || null;
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    debug?.steps?.push(`tab pagination failed: ${error.message}`);
    onProgress?.(debug);
    return null;
  } finally {
    if (tabId != null) {
      if (keepWarm) {
        await releasePaginationTab(tabId);
      } else {
        try {
          await chrome.tabs.remove(tabId);
        } catch {
          // Tab may already be closed.
        }
        if (warmPaginationTabId === tabId) {
          warmPaginationTabId = null;
        }
        helperTabIds.delete(tabId);
      }
    }
  }
}
