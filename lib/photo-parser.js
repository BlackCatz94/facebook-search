const PROFILE_ALBUM_NAMES = [
  'Profile Pictures',
  'Profile pictures',
  'Profile photos',
  'Foto Profil',
  'Foto profil',
  'Foto Profil ',
];

const PROFILE_ALBUM_MARKERS =
  /foto profil|profile pictures|profile photos|"album_type"\s*:\s*"profile"|"type"\s*:\s*"profile"/i;

const REJECT_ALBUM_CONTEXT =
  /"name"\s*:\s*"reels"|\bfoto sampul\b|cover photos|timeline photos|semua foto|all photos/i;

function decodeEscapes(text) {
  return text
    .replace(/\\u0026/g, '&')
    .replace(/\\u003d/g, '=')
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"');
}

function normalizeUrl(raw) {
  if (!raw) return null;
  let url = decodeEscapes(String(raw)).replace(/\\+$/, '');
  if (url.startsWith('//')) url = `https:${url}`;
  if (!url.startsWith('http')) return null;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.includes('fbcdn.net')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function photoKey(url) {
  const path = url.split('?')[0];
  const match = path.match(/(\d+(?:_\d+)*)\.(?:jpg|jpeg|png|webp)/i);
  if (match) return match[1];
  return path;
}

function scoreUrl(url) {
  const wMatch = url.match(/[?&](?:w|width)=(\d+)/i);
  const hMatch = url.match(/[?&](?:h|height)=(\d+)/i);
  const width = wMatch ? Number(wMatch[1]) : 0;
  const height = hMatch ? Number(hMatch[1]) : 0;
  return width * height || url.length;
}

function isLikelyProfilePhotoUrl(url) {
  if (!url) return false;
  if (url.includes('static.xx.fbcdn.net')) return false;
  if (url.includes('rsrc.php')) return false;
  if (url.includes('/emoji/')) return false;
  if (url.includes('safe_image.php')) return false;
  if (!url.includes('scontent') && !url.includes('/v/t')) return false;

  const wMatch = url.match(/[?&](?:w|width)=(\d+)/i);
  if (wMatch && Number(wMatch[1]) < 100) return false;

  const hMatch = url.match(/[?&](?:h|height)=(\d+)/i);
  if (hMatch && Number(hMatch[1]) < 100) return false;

  return true;
}

export function filterPhotos(photos) {
  return photos.filter((photo) => isLikelyProfilePhotoUrl(photo?.url));
}

function addPhoto(photosMap, url) {
  if (!isLikelyProfilePhotoUrl(url)) return;

  const key = photoKey(url);
  const existing = photosMap.get(key);
  if (!existing || scoreUrl(url) > scoreUrl(existing.url)) {
    photosMap.set(key, { url, thumb: url });
  }
}

function extractPhotoUrisFromJson(blob, photosMap) {
  const photoContextMatches = blob.matchAll(
    /"__typename"\s*:\s*"Photo"[\s\S]{0,500}?"uri"\s*:\s*"(https:[^"]+)"/gi
  );
  for (const match of photoContextMatches) {
    const url = normalizeUrl(match[1]);
    if (url) addPhoto(photosMap, url);
  }

  const nestedUriMatches = blob.matchAll(
    /"photo_image"\s*:\s*\{[\s\S]{0,300}?"uri"\s*:\s*"(https:[^"]+)"/gi
  );
  for (const match of nestedUriMatches) {
    const url = normalizeUrl(match[1]);
    if (url) addPhoto(photosMap, url);
  }

  const imageUriMatches = blob.matchAll(
    /"image"\s*:\s*\{[\s\S]{0,200}?"uri"\s*:\s*"(https:[^"]+)"/gi
  );
  for (const match of imageUriMatches) {
    const url = normalizeUrl(match[1]);
    if (url) addPhoto(photosMap, url);
  }
}

function albumUrlFromId(id) {
  return `https://www.facebook.com/media/set/?set=a.${id}&type=3`;
}

function contextHasProfileAlbumName(text) {
  const lower = text.toLowerCase();
  return (
    lower.includes('foto profil') ||
    lower.includes('profile pictures') ||
    lower.includes('profile photos') ||
    /"album_type"\s*:\s*"profile"/i.test(text) ||
    /"type"\s*:\s*"profile"/i.test(text)
  );
}

function isRejectedAlbumContext(context) {
  return REJECT_ALBUM_CONTEXT.test(context);
}

function addCandidate(found, albumUrl, reason) {
  if (!found.some((item) => item.albumUrl === albumUrl)) {
    found.push({ albumUrl, reason });
  }
}

function extractSoleType3AlbumCandidate(decoded, found) {
  const onAlbumsPage =
    /photos_albums|sk=photos_albums|photo_albums|"page"\s*:\s*"photos"/i.test(decoded);
  if (!onAlbumsPage) return;

  const type3Ids = [];
  for (const match of decoded.matchAll(/set=a\.(\d+)(?:&amp;|&)[^"'\\]*type=3/gi)) {
    if (!type3Ids.includes(match[1])) type3Ids.push(match[1]);
  }

  if (type3Ids.length === 1) {
    addCandidate(
      found,
      albumUrlFromId(type3Ids[0]),
      `sole type=3 album on profile photos page -> set=a.${type3Ids[0]}`
    );
  }
}

function extractProfileAlbumIdCandidates(decoded, found) {
  const idMatches = decoded.matchAll(
    /"album_type"\s*:\s*"profile"[\s\S]{0,800}?"id"\s*:\s*"(\d{8,})"/gi
  );
  for (const match of idMatches) {
    addCandidate(
      found,
      albumUrlFromId(match[1]),
      `matched album_type profile id -> set=a.${match[1]}`
    );
  }
}

function extractNamedAlbumCandidates(decoded, found) {
  for (const name of PROFILE_ALBUM_NAMES) {
    const escapedName = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    const patterns = [
      new RegExp(`"name"\\s*:\\s*"${escapedName}"[\\s\\S]{0,3000}?set=a\\.(\\d+)`, 'gi'),
      new RegExp(`"${escapedName}"[\\s\\S]{0,3000}?/media/set/\\?set=a\\.(\\d+)`, 'gi'),
      new RegExp(`${escapedName}[\\s\\S]{0,3000}?set=a\\.(\\d+)`, 'gi'),
      new RegExp(`"title"\\s*:\\s*"${escapedName}"[\\s\\S]{0,3000}?set=a\\.(\\d+)`, 'gi'),
    ];

    for (const pattern of patterns) {
      for (const match of decoded.matchAll(pattern)) {
        addCandidate(
          found,
          albumUrlFromId(match[1]),
          `matched album name "${name.trim()}" near set=a.${match[1]}`
        );
      }
    }
  }

  const profileTypeMatches = decoded.matchAll(
    /"album_type"\s*:\s*"profile"[\s\S]{0,1200}?set=a\.(\d+)/gi
  );
  for (const match of profileTypeMatches) {
    addCandidate(found, albumUrlFromId(match[1]), `matched album_type profile -> set=a.${match[1]}`);
  }
}

function extractHrefAlbumCandidates(decoded, found) {
  const hrefMatches = decoded.matchAll(
    /href="(\/media\/set\/\?set=a\.(\d+)(?:[^"]*)?type=3)"/gi
  );
  for (const match of hrefMatches) {
    const start = Math.max(0, match.index - 500);
    const end = Math.min(decoded.length, match.index + match[0].length + 500);
    const context = decoded.slice(start, end);
    if (isRejectedAlbumContext(context)) continue;
    if (contextHasProfileAlbumName(context)) {
      const href = match[1].replace(/&amp;/g, '&');
      addCandidate(
        found,
        `https://www.facebook.com${href}`,
        `matched href near profile album label -> set=a.${match[2]}`
      );
    }
  }
}

function extractFallbackType3Candidates(decoded, found) {
  const onAlbumsPage =
    /photos_albums|sk=photos_albums|photo_albums|"page"\s*:\s*"photos"/i.test(decoded);

  if (!onAlbumsPage) return;

  const type3Matches = decoded.matchAll(/set=a\.(\d+)(?:&amp;|&)[^"'\\]*type=3/gi);
  for (const match of type3Matches) {
    const start = Math.max(0, match.index - 700);
    const end = Math.min(decoded.length, match.index + 700);
    const context = decoded.slice(start, end);
    if (isRejectedAlbumContext(context)) continue;
    if (!contextHasProfileAlbumName(context)) continue;

    addCandidate(
      found,
      albumUrlFromId(match[1]),
      `fallback type=3 link with profile album context -> set=a.${match[1]}`
    );
  }
}

export function extractProfilePictureAlbumFromAlbumsPage(html) {
  if (!html) return [];

  const decoded = decodeEscapes(html);
  const found = [];

  extractNamedAlbumCandidates(decoded, found);
  extractProfileAlbumIdCandidates(decoded, found);
  extractHrefAlbumCandidates(decoded, found);
  extractFallbackType3Candidates(decoded, found);
  extractSoleType3AlbumCandidate(decoded, found);

  return found;
}

export function isProfilePhotosPageUrl(pageUrl) {
  if (!pageUrl) return false;
  try {
    const path = new URL(pageUrl, 'https://www.facebook.com').pathname.replace(/\/+$/, '');
    return /\/photos$/i.test(path) && !/\/photos_albums$/i.test(path);
  } catch {
    return /\/photos(?:[/?]|$)/i.test(pageUrl) && !/photos_albums/i.test(pageUrl);
  }
}

export function isProfilePhotosPageHtml(html, pageUrl = '') {
  if (!html) return false;
  const decoded = decodeEscapes(html);
  if (isProfilePhotosPageUrl(pageUrl)) return true;
  return (
    /CometProfilePhotos|ProfilePhotosTab|profile_photos|grid_media/i.test(decoded) &&
    /"page"\s*:\s*"photos"/i.test(decoded)
  );
}

export function extractEmbeddedProfilePhotos(html, pageUrl) {
  if (!html || !pageUrl) return null;

  const decoded = decodeEscapes(html);
  const onPhotosPage = isProfilePhotosPageUrl(pageUrl);
  const onAlbumsPage = /photos_albums|sk=photos_albums/i.test(pageUrl);
  if (!onPhotosPage && !onAlbumsPage) return null;

  const photos = parsePhotosFromHtml(html);
  if (photos.length === 0) return null;

  const looksLikeProfileSection =
    contextHasProfileAlbumName(decoded) ||
    /CometProfilePhotos|ProfilePhotosTab|profile_photos|grid_media|CometProfileLegacyAlbumViewRoute/i.test(
      decoded
    ) ||
    (onPhotosPage && /"page"\s*:\s*"photos"/i.test(decoded));

  if (!looksLikeProfileSection) return null;

  const albumCandidates = extractProfilePictureAlbumFromAlbumsPage(html);
  const albumUrl = albumCandidates[0]?.albumUrl || (onPhotosPage ? pageUrl : null);
  if (!albumUrl) return null;

  return {
    albumUrl,
    html,
    photos,
    pagination: extractAlbumPaginationHints(html),
    reason: onPhotosPage
      ? 'embedded photos on profile /photos page'
      : 'embedded photos on profile albums page',
  };
}

export function isProfilePicturesAlbumHtml(html) {
  if (!html) return false;

  const decoded = decodeEscapes(html);

  if (
    /CometProfileLegacyAlbumViewRoute|grid_media|"__isMediaSet"\s*:\s*"Album"/i.test(decoded) &&
    /set=a\.\d+[^"'\\]*type=3|media\/set\/\?set=a\.\d+[^"'\\]*type=3/i.test(decoded)
  ) {
    return true;
  }

  if (contextHasProfileAlbumName(decoded)) {
    if (/"name"\s*:\s*"reels"/i.test(decoded) && !/foto profil|profile pictures/i.test(decoded)) {
      return false;
    }
    return true;
  }

  return false;
}

export function parsePhotosFromHtml(html) {
  if (!html) return [];

  const photosMap = new Map();
  const decoded = decodeEscapes(html);

  extractPhotoUrisFromJson(decoded, photosMap);

  const scriptChunks = decoded.match(/<script[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const chunk of scriptChunks) {
    if (chunk.includes('"Photo"') && chunk.includes('photo_image')) {
      extractPhotoUrisFromJson(chunk, photosMap);
    }
  }

  return Array.from(photosMap.values()).sort(
    (a, b) => scoreUrl(b.url) - scoreUrl(a.url)
  );
}

export function extractAlbumPaginationHints(html) {
  if (!html) {
    return {
      hasNextPage: false,
      endCursor: null,
      embeddedPhotoCount: 0,
      hasGraphqlTokens: false,
    };
  }

  const decoded = decodeEscapes(html);
  const hasNextPage = /"has_next_page"\s*:\s*true/i.test(decoded);
  const endCursor =
    decoded.match(/"end_cursor"\s*:\s*"([^"\\]+)"/)?.[1]?.replace(/\\+/g, '') || null;
  const embeddedPhotoCount = parsePhotosFromHtml(html).length;
  const hasGraphqlTokens =
    /"DTSGInitialData"|name="fb_dtsg"|"LSD"|name="lsd"/i.test(decoded);

  return {
    hasNextPage,
    endCursor,
    embeddedPhotoCount,
    hasGraphqlTokens,
  };
}

export function mergePhotoLists(lists) {
  const photosMap = new Map();

  for (const photos of lists) {
    for (const photo of photos) {
      addPhoto(photosMap, photo.url);
    }
  }

  return Array.from(photosMap.values()).sort(
    (a, b) => scoreUrl(b.url) - scoreUrl(a.url)
  );
}

export function extractProfilePictureAlbumUrls(html) {
  return extractProfilePictureAlbumFromAlbumsPage(html).map((item) => item.albumUrl);
}

export function extractAlbumUrlsFromHtml(html) {
  return extractProfilePictureAlbumUrls(html);
}
