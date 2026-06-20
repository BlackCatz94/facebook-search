import {
  extractAlbumPaginationHints,
  extractEmbeddedProfilePhotos,
  extractProfilePictureAlbumFromAlbumsPage,
  isProfilePhotosPageUrl,
  isProfilePicturesAlbumHtml,
  mergePhotoLists,
  parsePhotosFromHtml,
} from './photo-parser.js';
import {
  paginateAlbumPhotos,
  extractCollectionId,
  extractDocIdCandidates,
  rankDocCandidates,
} from './album-pagination.js';
import { paginateAlbumPhotosInTab } from './tab-album-pagination.js';
import { MAX_PROFILE_PHOTOS } from './pagination-limits.js';

const FETCH_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

const DEFAULT_FETCH_TIMEOUT_MS = 15000;
const VALIDATION_FETCH_TIMEOUT_MS = 10000;

export { MAX_PROFILE_PHOTOS };

export function tabGraphqlPaginationSucceeded(pagination) {
  return pagination?.source === 'page-graphql' && (pagination.pagesFetched ?? 0) > 0;
}

export function shouldTryHtmlGraphqlFallback({ photosCount, pagination, tabPagination }) {
  if (photosCount >= MAX_PROFILE_PHOTOS) return false;
  if (tabGraphqlPaginationSucceeded(tabPagination)) return false;
  if (pagination?.hasNextPage !== true) return false;
  return true;
}

export function shouldTryProfilePhotosFallback({ photosCount, pagination, tabPagination }) {
  if (photosCount >= MAX_PROFILE_PHOTOS) return false;
  if (tabGraphqlPaginationSucceeded(tabPagination)) return false;
  if (pagination?.hasNextPage === false) return false;
  return true;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function normalizeProfileUrl(rawUrl) {
  try {
    const url = new URL(rawUrl, 'https://www.facebook.com');
    url.hash = '';
    ['__cft__', '__tn__', 'fbSearchHelperResolver', 's', 'ref', 'fref'].forEach((param) => {
      url.searchParams.delete(param);
    });
    return url.href;
  } catch {
    return rawUrl;
  }
}

export function getProfilePath(profileUrl) {
  const url = new URL(normalizeProfileUrl(profileUrl));

  if (url.pathname === '/profile.php' && url.searchParams.has('id')) {
    return `/profile.php?id=${url.searchParams.get('id')}`;
  }

  const segments = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const blocked = new Set([
    'search',
    'groups',
    'pages',
    'events',
    'watch',
    'marketplace',
    'gaming',
    'photo',
    'media',
    'share',
    'hashtag',
    'people',
    'reel',
    'reels',
    'stories',
    'messages',
    'notifications',
    'friends',
    'bookmarks',
    'settings',
    'home',
    'login',
    'help',
  ]);

  if (blocked.has(segments[0])) return null;

  return `/${segments[0]}`;
}

export function getPhotosAlbumsPageUrls(profileUrl) {
  const normalized = normalizeProfileUrl(profileUrl);
  const url = new URL(normalized);
  const urls = [];

  if (url.pathname === '/profile.php' && url.searchParams.has('id')) {
    const id = url.searchParams.get('id');
    urls.push(`https://www.facebook.com/profile.php?id=${id}&sk=photos_albums`);
    urls.push(`https://www.facebook.com/profile.php?id=${id}&sk=photos`);
    return urls;
  }

  const profilePath = getProfilePath(normalized);
  if (!profilePath) return urls;

  urls.push(`https://www.facebook.com${profilePath}/photos_albums`);
  urls.push(`https://www.facebook.com${profilePath}/photos`);
  return urls;
}

export function getPhotosAlbumsPageUrl(profileUrl) {
  const urls = getPhotosAlbumsPageUrls(profileUrl);
  return urls[0] || null;
}

async function fetchHtml(url, referer, options = {}) {
  const { signal, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = options;
  throwIfAborted(signal);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new DOMException(`Fetch timeout after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);

  if (signal) {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  try {
    const response = await fetch(url, {
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        ...FETCH_HEADERS,
        ...(referer ? { Referer: referer } : {}),
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }

    return response.text();
  } finally {
    clearTimeout(timeoutId);
  }
}

function createDebugLog() {
  return {
    steps: [],
    candidates: [],
    chosenAlbumUrl: null,
    fetchMs: 0,
    phases: {
      albumsFetch: 0,
      candidateValidation: 0,
      tabPagination: 0,
      htmlGraphql: 0,
      profilePhotosFallback: 0,
      gridParse: 0,
      total: 0,
    },
  };
}

function reportProgress(debug, options) {
  options?.onProgress?.(debug);
}

function pushTimedStep(debug, message, startedAt, options, phaseKey = null) {
  const elapsed = Math.round(nowMs() - startedAt);
  debug.fetchMs = (debug.fetchMs || 0) + elapsed;
  if (phaseKey && debug.phases) {
    debug.phases[phaseKey] = (debug.phases[phaseKey] || 0) + elapsed;
    debug.phases.total = Object.entries(debug.phases)
      .filter(([key]) => key !== 'total')
      .reduce((sum, [, value]) => sum + value, 0);
  }
  debug.steps.push(`${message} (${elapsed}ms)`);
  reportProgress(debug, options);
}

function markPhotoLimitReached(debug, photosCount, options) {
  if (photosCount >= MAX_PROFILE_PHOTOS) {
    debug.photoLimitReached = true;
    debug.steps.push(`photo limit reached (${MAX_PROFILE_PHOTOS})`);
    reportProgress(debug, options);
  }
}

async function inspectAlbumCandidate(albumUrl, referer, debug, options = {}) {
  const startedAt = nowMs();

  try {
    const html = await fetchHtml(albumUrl, referer, {
      ...options,
      timeoutMs: VALIDATION_FETCH_TIMEOUT_MS,
    });
    const photos = parsePhotosFromHtml(html);
    const pagination = extractAlbumPaginationHints(html);
    const isProfileAlbum =
      isProfilePicturesAlbumHtml(html) ||
      (isProfilePhotosPageUrl(albumUrl) && photos.length > 0);

    pushTimedStep(
      debug,
      `validate ${albumUrl}: profileAlbum=${isProfileAlbum}, photos=${photos.length}, hasNextPage=${pagination.hasNextPage}`,
      startedAt,
      options,
      'candidateValidation'
    );

    if (pagination.hasNextPage) {
      debug.steps.push(
        `pagination hint for ${albumUrl}: embedded=${pagination.embeddedPhotoCount}, cursor=${pagination.endCursor ? 'yes' : 'no'}`
      );
      reportProgress(debug, options);
    }

    if (!isProfileAlbum) return null;

    let acceptedPhotos = photos;
    if (photos.length > MAX_PROFILE_PHOTOS) {
      debug.steps.push(
        `validate ${albumUrl}: capping ${photos.length} parsed photo(s) to ${MAX_PROFILE_PHOTOS}`
      );
      reportProgress(debug, options);
      acceptedPhotos = photos.slice(0, MAX_PROFILE_PHOTOS);
      debug.photoLimitReached = true;
    }

    return { albumUrl, html, photos: acceptedPhotos, pagination };
  } catch (error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') throw error;
    pushTimedStep(
      debug,
      `validate ${albumUrl}: error ${error.message}`,
      startedAt,
      options,
      'candidateValidation'
    );
    return null;
  }
}

async function resolveEmbeddedPhotos(embedded, referer, debug, options = {}, extraHtml = '') {
  options.onPartialPhotos?.(embedded.photos);

  if (embedded.pagination?.hasNextPage) {
    const chosen = await chooseBestAlbum(
      [{ albumUrl: embedded.albumUrl, reason: embedded.reason }],
      referer,
      debug,
      options,
      `${extraHtml}\n${embedded.html || ''}`
    );
    if (chosen) return chosen;
  }

  return {
    albumUrl: embedded.albumUrl,
    albumHtml: embedded.html,
    photos: embedded.photos,
    pagination: embedded.pagination,
  };
}

function scoreCandidateFromAlbumsPage(albumsHtml, albumUrl) {
  const id = albumUrl.match(/set=a\.(\d+)/)?.[1];
  if (!id || !albumsHtml) return 0;

  const decoded = albumsHtml.replace(/\\u0026/g, '&');
  const idx = decoded.indexOf(`set=a.${id}`);
  if (idx === -1) return 0;

  const windowText = decoded.slice(idx, idx + 2000);
  const mediaCount = windowText.match(/"media_count"\s*:\s*(\d+)/i)?.[1];
  if (mediaCount) return Number(mediaCount);

  const countText = windowText.match(/(\d+)\s*(?:photos|foto)/i)?.[1];
  if (countText) return Number(countText);

  return 0;
}

async function chooseBestAlbum(candidates, referer, debug, options = {}, extraHtml = '') {
  const uniqueCandidates = [];
  const seen = new Set();

  for (const candidate of candidates) {
    if (seen.has(candidate.albumUrl)) continue;
    seen.add(candidate.albumUrl);
    uniqueCandidates.push(candidate);
  }

  uniqueCandidates.sort(
    (a, b) =>
      scoreCandidateFromAlbumsPage(extraHtml, b.albumUrl) -
      scoreCandidateFromAlbumsPage(extraHtml, a.albumUrl)
  );

  const inspections = [];
  const topCandidates = uniqueCandidates.slice(0, 2);
  const remainingCandidates = uniqueCandidates.slice(2);

  if (topCandidates.length > 1) {
    const parallelResults = await Promise.all(
      topCandidates.map((candidate) =>
        inspectAlbumCandidate(candidate.albumUrl, referer, debug, options).then((result) => ({
          candidate,
          result,
        }))
      )
    );
    for (const entry of parallelResults) {
      if (entry.result) inspections.push(entry);
    }
  } else if (topCandidates.length === 1) {
    const result = await inspectAlbumCandidate(topCandidates[0].albumUrl, referer, debug, options);
    if (result) inspections.push({ candidate: topCandidates[0], result });
  }

  for (const candidate of remainingCandidates) {
    if (inspections.some(({ result }) => result?.pagination?.hasNextPage && result.photos.length >= 8)) {
      debug.steps.push(
        `validate early stop after ${inspections.length} candidate(s); remaining ${remainingCandidates.length} skipped`
      );
      reportProgress(debug, options);
      break;
    }

    const result = await inspectAlbumCandidate(candidate.albumUrl, referer, debug, options);
    if (!result) continue;
    inspections.push({ candidate, result });

    if (result.pagination?.hasNextPage && result.photos.length >= 8) {
      debug.steps.push(
        `validate early stop after ${inspections.length} candidate(s); remaining skipped`
      );
      reportProgress(debug, options);
      break;
    }
  }

  const valid = inspections.filter(({ result }) => result != null);
  if (valid.length === 0) return null;

  valid.sort((a, b) => b.result.photos.length - a.result.photos.length);
  const best = valid[0].result;
  const mergedPhotos =
    valid.length > 1 ? mergePhotoLists(valid.map(({ result }) => result.photos)) : best.photos;

  if (valid.length > 1) {
    debug.steps.push(
      `merged ${mergedPhotos.length} unique photo(s) from ${valid.length} profile album candidate(s)`
    );
    reportProgress(debug, options);
  }

  debug.chosenAlbumUrl = best.albumUrl;
  debug.steps.push(`chosen album: ${best.albumUrl} (${best.photos.length} photo(s))`);
  reportProgress(debug, options);

  let photos = mergedPhotos.length > best.photos.length ? mergedPhotos : best.photos;
  options.onPartialPhotos?.(photos.slice(0, MAX_PROFILE_PHOTOS));
  let tabPagination = null;

  if (best.pagination?.hasNextPage) {
    debug.steps.push('hasNextPage: trying page-context tab pagination first');
    reportProgress(debug, options);

    const prefetchedDocCandidates = rankDocCandidates(
      extractDocIdCandidates(
        best.html,
        extractCollectionId(best.html, best.albumUrl),
        best.albumUrl,
        best.pagination.endCursor
      ),
      best.albumUrl
    );

    const tabStartedAt = nowMs();
    const tabResult = await paginateAlbumPhotosInTab({
      albumUrl: best.albumUrl,
      initialPhotos: photos,
      initialCursor: best.pagination.endCursor,
      maxPhotos: MAX_PROFILE_PHOTOS,
      prefetchedHtml: best.html,
      docCandidates: prefetchedDocCandidates.slice(0, 15),
      debug,
      signal: options.signal,
      onProgress: options.onProgress,
    });
    pushTimedStep(
      debug,
      'tab pagination phase',
      tabStartedAt,
      options,
      'tabPagination'
    );

    if (tabResult?.photos?.length) {
      photos = mergePhotoLists([photos, tabResult.photos]).slice(0, MAX_PROFILE_PHOTOS);
      options.onPartialPhotos?.(photos);
      best.pagination = {
        ...best.pagination,
        ...tabResult.pagination,
      };
      tabPagination = tabResult.pagination || null;
      if (tabResult.pagination?.hasNextPage && photos.length >= MAX_PROFILE_PHOTOS) {
        debug.photoLimitReached = true;
      }
    }

    if (
      shouldTryHtmlGraphqlFallback({
        photosCount: photos.length,
        pagination: best.pagination,
        tabPagination,
      })
    ) {
      debug.steps.push('tab pagination insufficient, trying HTML graphql fallback');
      reportProgress(debug, options);

      const graphqlStartedAt = nowMs();
      let paginated = await paginateAlbumPhotos({
        html: best.html,
        albumUrl: best.albumUrl,
        initialPhotos: photos,
        initialCursor: best.pagination.endCursor,
        maxPhotos: MAX_PROFILE_PHOTOS,
        debug,
        signal: options.signal,
        extraHtml,
        onProgress: options.onProgress,
        onPage: options.onPage,
        minDocScore: 140,
      });
      pushTimedStep(
        debug,
        'HTML graphql phase',
        graphqlStartedAt,
        options,
        'htmlGraphql'
      );
      photos = mergePhotoLists([photos, paginated.photos]).slice(0, MAX_PROFILE_PHOTOS);
      options.onPartialPhotos?.(photos);
      best.pagination = {
        ...best.pagination,
        ...paginated.pagination,
      };

      if (
        shouldTryHtmlGraphqlFallback({
          photosCount: photos.length,
          pagination: best.pagination,
          tabPagination,
        })
      ) {
        debug.steps.push('HTML graphql trusted pass insufficient, retrying low-score doc_id candidates');
        reportProgress(debug, options);

        const retryStartedAt = nowMs();
        paginated = await paginateAlbumPhotos({
          html: best.html,
          albumUrl: best.albumUrl,
          initialPhotos: photos,
          initialCursor: best.pagination.endCursor,
          maxPhotos: MAX_PROFILE_PHOTOS,
          debug,
          signal: options.signal,
          extraHtml,
          onProgress: options.onProgress,
          onPage: options.onPage,
          minDocScore: 0,
        });
        pushTimedStep(
          debug,
          'HTML graphql low-score phase',
          retryStartedAt,
          options,
          'htmlGraphql'
        );
        photos = mergePhotoLists([photos, paginated.photos]).slice(0, MAX_PROFILE_PHOTOS);
        options.onPartialPhotos?.(photos);
        best.pagination = {
          ...best.pagination,
          ...paginated.pagination,
        };
      }
    } else if (tabGraphqlPaginationSucceeded(tabPagination)) {
      debug.steps.push(
        `tab pagination complete: ${photos.length} photo(s), pagesFetched=${tabPagination.pagesFetched}, skipping HTML graphql fallback`
      );
      reportProgress(debug, options);
    } else if (best.pagination?.hasNextPage === false) {
      debug.steps.push(
        `album pagination exhausted at ${photos.length} photo(s), skipping HTML graphql fallback`
      );
      reportProgress(debug, options);
    }
  }

  markPhotoLimitReached(debug, photos.length, options);

  if (
    shouldTryProfilePhotosFallback({
      photosCount: photos.length,
      pagination: best.pagination,
      tabPagination,
    }) &&
    referer
  ) {
    const profilePhotosUrls = getPhotosAlbumsPageUrls(referer);
    const profilePhotosUrl = profilePhotosUrls[1] || null;

    if (profilePhotosUrl) {
      debug.steps.push(`pagination fallback: trying profile photos page ${profilePhotosUrl}`);
      reportProgress(debug, options);

      const fallbackStartedAt = nowMs();
      try {
        const photosPageHtml = await fetchHtml(profilePhotosUrl, referer, options);
        const photosPageHints = extractAlbumPaginationHints(photosPageHtml);
        const photosPagePhotos = parsePhotosFromHtml(photosPageHtml);

        if (photosPagePhotos.length > photos.length) {
          photos = mergePhotoLists([photos, photosPagePhotos]).slice(0, MAX_PROFILE_PHOTOS);
          options.onPartialPhotos?.(photos);
          debug.steps.push(`profile photos page embedded ${photosPagePhotos.length} photo(s)`);
          reportProgress(debug, options);
        }

        if (
          photos.length < MAX_PROFILE_PHOTOS &&
          (photosPageHints.hasNextPage || photosPageHints.endCursor)
        ) {
          const photosPrefetched = rankDocCandidates(
            extractDocIdCandidates(
              photosPageHtml,
              extractCollectionId(photosPageHtml, profilePhotosUrl),
              profilePhotosUrl,
              photosPageHints.endCursor
            ),
            profilePhotosUrl
          );

          const photosTabResult = await paginateAlbumPhotosInTab({
            albumUrl: profilePhotosUrl,
            initialPhotos: photos,
            initialCursor: photosPageHints.endCursor,
            maxPhotos: MAX_PROFILE_PHOTOS,
            prefetchedHtml: photosPageHtml,
            docCandidates: photosPrefetched.slice(0, 15),
            debug,
            signal: options.signal,
            onProgress: options.onProgress,
          });

          if (photosTabResult?.photos?.length) {
            photos = mergePhotoLists([photos, photosTabResult.photos]).slice(0, MAX_PROFILE_PHOTOS);
            options.onPartialPhotos?.(photos);
          } else {
            const photosPaginated = await paginateAlbumPhotos({
              html: photosPageHtml,
              albumUrl: profilePhotosUrl,
              initialPhotos: photos,
              initialCursor: photosPageHints.endCursor,
              maxPhotos: MAX_PROFILE_PHOTOS,
              debug,
              signal: options.signal,
              onProgress: options.onProgress,
              onPage: options.onPage,
              minDocScore: 0,
            });
            photos = mergePhotoLists([photos, photosPaginated.photos]).slice(0, MAX_PROFILE_PHOTOS);
            options.onPartialPhotos?.(photos);
          }
        }
      } catch (error) {
        if (error.name !== 'AbortError' && error.name !== 'TimeoutError') {
          debug.steps.push(`profile photos fallback failed: ${error.message}`);
          reportProgress(debug, options);
        } else {
          throw error;
        }
      }
      pushTimedStep(
        debug,
        'profile photos fallback phase',
        fallbackStartedAt,
        options,
        'profilePhotosFallback'
      );
    }
  }

  markPhotoLimitReached(debug, photos.length, options);

  return {
    albumUrl: best.albumUrl,
    albumHtml: best.html,
    photos: mergePhotoLists([photos]).slice(0, MAX_PROFILE_PHOTOS),
    pagination: best.pagination,
  };
}

async function processAlbumsPageResult(albumsPageUrl, albumsHtml, normalized, debug, options) {
  const candidates = extractProfilePictureAlbumFromAlbumsPage(albumsHtml);
  debug.candidates = [...(debug.candidates || []), ...candidates];

  if (candidates.length === 0) {
    const embedded = extractEmbeddedProfilePhotos(albumsHtml, albumsPageUrl);
    if (embedded) {
      debug.steps.push(`${embedded.reason}: ${embedded.photos.length} photo(s)`);
      reportProgress(debug, options);
      options.onPartialPhotos?.(embedded.photos);

      const chosen = await resolveEmbeddedPhotos(
        embedded,
        albumsPageUrl,
        debug,
        options,
        albumsHtml
      );
      if (chosen) {
        debug.pagination = chosen.pagination;
        debug.chosenAlbumUrl = chosen.albumUrl;
        debug.steps.push(
          `chosen from embedded photos: ${chosen.albumUrl} (${chosen.photos.length} photo(s))`
        );
        debug.steps.push(`total fetch time: ${debug.fetchMs}ms`);
        reportProgress(debug, options);
        return {
          albumUrl: chosen.albumUrl,
          albumHtml: chosen.albumHtml,
          preloadedPhotos: chosen.photos,
          profileUrl: normalized,
          debug,
        };
      }
    }

    debug.steps.push(`no Foto Profil album candidates on ${albumsPageUrl}`);
    reportProgress(debug, options);
    return null;
  }

  for (const candidate of candidates) {
    debug.steps.push(`candidate: ${candidate.albumUrl} (${candidate.reason})`);
  }
  reportProgress(debug, options);

  const chosen = await chooseBestAlbum(candidates, albumsPageUrl, debug, options, albumsHtml);
  if (chosen) {
    debug.pagination = chosen.pagination;
    debug.steps.push(`total fetch time: ${debug.fetchMs}ms`);
    reportProgress(debug, options);
    return {
      albumUrl: chosen.albumUrl,
      albumHtml: chosen.albumHtml,
      preloadedPhotos: chosen.photos,
      profileUrl: normalized,
      debug,
    };
  }

  const embedded = extractEmbeddedProfilePhotos(albumsHtml, albumsPageUrl);
  if (embedded) {
    debug.steps.push(`${embedded.reason}: ${embedded.photos.length} photo(s)`);
    reportProgress(debug, options);
    options.onPartialPhotos?.(embedded.photos);

    const embeddedChosen = await resolveEmbeddedPhotos(
      embedded,
      albumsPageUrl,
      debug,
      options,
      albumsHtml
    );
    if (embeddedChosen) {
      debug.pagination = embeddedChosen.pagination;
      debug.chosenAlbumUrl = embeddedChosen.albumUrl;
      debug.steps.push(
        `chosen from embedded photos: ${embeddedChosen.albumUrl} (${embeddedChosen.photos.length} photo(s))`
      );
      debug.steps.push(`total fetch time: ${debug.fetchMs}ms`);
      reportProgress(debug, options);
      return {
        albumUrl: embeddedChosen.albumUrl,
        albumHtml: embeddedChosen.albumHtml,
        preloadedPhotos: embeddedChosen.photos,
        profileUrl: normalized,
        debug,
      };
    }
  }

  return null;
}

export async function resolveProfilePhotosAlbumUrl(profileUrl, options = {}) {
  const normalized = normalizeProfileUrl(profileUrl);
  const debug = createDebugLog();
  debug.profileUrl = normalized;

  const profilePath = getProfilePath(normalized);
  debug.profilePath = profilePath;

  if (!profilePath) {
    debug.steps.push('invalid profile URL (blocked path like /reel)');
    reportProgress(debug, options);
    return { albumUrl: null, profileUrl: normalized, needsIframeResolve: true, debug };
  }

  const albumsPageUrls = getPhotosAlbumsPageUrls(normalized);
  debug.albumsPageUrl = albumsPageUrls[0] || null;
  reportProgress(debug, options);

  if (albumsPageUrls.length > 1) {
    throwIfAborted(options.signal);
    const parallelStartedAt = nowMs();

    const fetchResults = await Promise.allSettled(
      albumsPageUrls.map((url) => fetchHtml(url, normalized, options))
    );

    pushTimedStep(
      debug,
      `parallel fetch albums pages (${albumsPageUrls.length})`,
      parallelStartedAt,
      options,
      'albumsFetch'
    );

    for (let i = 0; i < albumsPageUrls.length; i += 1) {
      const result = fetchResults[i];
      if (result.status !== 'fulfilled') {
        debug.steps.push(
          `albums page fetch failed (${albumsPageUrls[i]}): ${result.reason?.message || result.reason}`
        );
        reportProgress(debug, options);
        continue;
      }

      const resolved = await processAlbumsPageResult(
        albumsPageUrls[i],
        result.value,
        normalized,
        debug,
        options
      );
      if (resolved) return resolved;
    }
  } else {
    for (const albumsPageUrl of albumsPageUrls) {
      throwIfAborted(options.signal);
      const albumsStartedAt = nowMs();

      try {
        const albumsHtml = await fetchHtml(albumsPageUrl, normalized, options);
        pushTimedStep(
          debug,
          `fetch albums page: ${albumsPageUrl}`,
          albumsStartedAt,
          options,
          'albumsFetch'
        );

        const resolved = await processAlbumsPageResult(
          albumsPageUrl,
          albumsHtml,
          normalized,
          debug,
          options
        );
        if (resolved) return resolved;
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        pushTimedStep(
          debug,
          `albums page fetch failed (${albumsPageUrl}): ${error.message}`,
          albumsStartedAt,
          options,
          'albumsFetch'
        );
      }
    }
  }

  debug.steps.push('trying hidden tab resolver next');
  debug.steps.push(`total fetch time: ${debug.fetchMs || 0}ms`);
  return { albumUrl: null, profileUrl: normalized, needsIframeResolve: true, debug };
}

export async function fetchAlbumHtml(albumUrl, referer, options = {}) {
  return fetchHtml(albumUrl, referer, options);
}

export function parseAlbumPhotos(html) {
  const photos = parsePhotosFromHtml(html);
  return photos.slice(0, MAX_PROFILE_PHOTOS);
}
