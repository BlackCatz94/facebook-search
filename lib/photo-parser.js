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
  if (!url.includes('scontent') && !url.includes('/v/t')) return false;

  const wMatch = url.match(/[?&](?:w|width)=(\d+)/i);
  if (wMatch && Number(wMatch[1]) < 100) return false;

  const hMatch = url.match(/[?&](?:h|height)=(\d+)/i);
  if (hMatch && Number(hMatch[1]) < 100) return false;

  return true;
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
  extractHrefAlbumCandidates(decoded, found);
  extractFallbackType3Candidates(decoded, found);

  return found;
}

export function isProfilePicturesAlbumHtml(html) {
  if (!html) return false;

  const decoded = decodeEscapes(html);

  if (!contextHasProfileAlbumName(decoded)) {
    return false;
  }

  if (/"name"\s*:\s*"reels"/i.test(decoded) && !/foto profil|profile pictures/i.test(decoded)) {
    return false;
  }

  return true;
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

export function extractProfilePictureAlbumUrls(html) {
  return extractProfilePictureAlbumFromAlbumsPage(html).map((item) => item.albumUrl);
}

export function extractAlbumUrlsFromHtml(html) {
  return extractProfilePictureAlbumUrls(html);
}
