const TAB_LOAD_TIMEOUT_MS = 15000;
const SCRIPT_TIMEOUT_MS = 45000;
const HOOK_FILE = 'content/album-graphql-hook.js';
const INJECT_FILE = 'content/album-page-pagination.js';

const helperTabIds = new Set();

export function isHelperPaginationTab(tabId) {
  return helperTabIds.has(tabId);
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

export async function paginateAlbumPhotosInTab({
  albumUrl,
  initialPhotos = [],
  initialCursor = null,
  maxPhotos = 40,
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

  try {
    debug?.steps?.push('tab pagination: opening hidden album tab');
    onProgress?.(debug);

    const tab = await chrome.tabs.create({ url: albumUrl, active: false });
    tabId = tab.id;
    helperTabIds.add(tabId);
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
        args: [{ albumUrl, initialPhotos, initialCursor, maxPhotos, prefetchedHtml, docCandidates }],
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
      return result;
    }

    debug?.steps?.push('tab pagination returned no additional photos');
    onProgress?.(debug);
    return result || null;
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    debug?.steps?.push(`tab pagination failed: ${error.message}`);
    onProgress?.(debug);
    return null;
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        // Tab may already be closed.
      } finally {
        helperTabIds.delete(tabId);
      }
    }
  }
}
