import {
  extractProfilePictureAlbumFromAlbumsPage,
  isProfilePicturesAlbumHtml,
  parsePhotosFromHtml,
} from './photo-parser.js';

const FETCH_HEADERS = {
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
};

const MAX_PROFILE_PHOTOS = 40;

const DEFAULT_FETCH_TIMEOUT_MS = 15000;

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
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
  return { steps: [], candidates: [], chosenAlbumUrl: null };
}

async function validateAlbumUrl(albumUrl, referer, debug, options = {}) {
  try {
    const html = await fetchHtml(albumUrl, referer, options);
    const isProfileAlbum = isProfilePicturesAlbumHtml(html);
    const photos = parsePhotosFromHtml(html);

    debug.steps.push(
      `validate ${albumUrl}: profileAlbum=${isProfileAlbum}, photos=${photos.length}`
    );

    if (!isProfileAlbum) return null;

    if (photos.length === 0) {
      return albumUrl;
    }

    if (photos.length > MAX_PROFILE_PHOTOS) {
      debug.steps.push(`reject ${albumUrl}: too many photos (${photos.length})`);
      return null;
    }

    return albumUrl;
  } catch (error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') throw error;
    debug.steps.push(`validate ${albumUrl}: error ${error.message}`);
    return null;
  }
}

export async function resolveProfilePhotosAlbumUrl(profileUrl, options = {}) {
  const normalized = normalizeProfileUrl(profileUrl);
  const debug = createDebugLog();
  debug.profileUrl = normalized;

  const profilePath = getProfilePath(normalized);
  debug.profilePath = profilePath;

  if (!profilePath) {
    debug.steps.push('invalid profile URL (blocked path like /reel)');
    return { albumUrl: null, profileUrl: normalized, needsIframeResolve: true, debug };
  }

  const albumsPageUrls = getPhotosAlbumsPageUrls(normalized);
  debug.albumsPageUrl = albumsPageUrls[0] || null;

  for (const albumsPageUrl of albumsPageUrls) {
    throwIfAborted(options.signal);
    debug.steps.push(`fetch albums page: ${albumsPageUrl}`);

    try {
      const albumsHtml = await fetchHtml(albumsPageUrl, normalized, options);
      const candidates = extractProfilePictureAlbumFromAlbumsPage(albumsHtml);
      debug.candidates = [...(debug.candidates || []), ...candidates];

      if (candidates.length === 0) {
        debug.steps.push(`no Foto Profil candidates on ${albumsPageUrl}`);
        continue;
      }

      for (const candidate of candidates) {
        throwIfAborted(options.signal);
        debug.steps.push(`candidate: ${candidate.albumUrl} (${candidate.reason})`);
        const validated = await validateAlbumUrl(candidate.albumUrl, albumsPageUrl, debug, options);
        if (validated) {
          debug.chosenAlbumUrl = validated;
          debug.steps.push(`chosen album: ${validated}`);
          return { albumUrl: validated, profileUrl: normalized, debug };
        }
      }
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      debug.steps.push(`albums page fetch failed (${albumsPageUrl}): ${error.message}`);
    }
  }

  debug.steps.push('falling back to iframe resolver');
  return { albumUrl: null, profileUrl: normalized, needsIframeResolve: true, debug };
}

export async function fetchAlbumHtml(albumUrl, referer, options = {}) {
  return fetchHtml(albumUrl, referer, options);
}

export function parseAlbumPhotos(html) {
  const photos = parsePhotosFromHtml(html);
  if (photos.length > MAX_PROFILE_PHOTOS) {
    return [];
  }
  return photos;
}
