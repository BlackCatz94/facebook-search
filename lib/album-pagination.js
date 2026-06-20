import { mergePhotoLists, parsePhotosFromHtml } from './photo-parser.js';
import { MAX_PAGES } from './pagination-limits.js';

const GRAPHQL_URL = 'https://www.facebook.com/api/graphql/';
const PAGE_SIZE = 8;
const MAX_COMBINATION_ATTEMPTS = 18;
const GRAPHQL_TIMEOUT_MS = 8000;
const MIN_TRUSTED_DOC_SCORE = 140;

const LEGACY_ALBUM_PAGE_SIZE = 14;

const PAGINATION_QUERY_NAMES = [
  'ProfileCometLegacyAlbumGridViewPaginationQuery',
  'CometMediaSetDeepPaginationQuery',
  'CometAlbumPhotoGridPaginationQuery',
  'CometPhotoAlbumCollagePaginationQuery',
  'CometPhotoAlbumCollageCollagePaginationQuery',
  'ProfileCometAppCollectionMediaSetPaginatedQuery',
  'ProfileCometAppCollectionPhotosRendererPaginationQuery',
  'ProfileCometCollectionAlbumGridViewPaginationQuery',
  'MediaSetMediaPickerPaginationQuery',
  'CometMediaSetPaginatedMediaSetQuery',
  'CometMediaSetPaginatedPhotosQuery',
];

const MEDIA_SET_FALLBACK_QUERY_NAMES = [
  'CometMediaSetDeepPaginationQuery',
  'ProfileCometAppCollectionMediaSetPaginatedQuery',
  'CometAlbumPhotoGridPaginationQuery',
  'CometMediaSetPaginatedMediaSetQuery',
  'MediaSetMediaPickerPaginationQuery',
];

const PAGINATION_CONTEXT_RE =
  /Pagination|pageItems|MediaSet|media_set|collage_media|profile_photos|ProfileComet|CometPhotoAlbum/i;

export function resolveMediaSetIdFromCollection(collectionId, albumUrl = null) {
  const fromUrl = albumUrl ? getAlbumSetId(albumUrl) : null;
  if (fromUrl) return fromUrl;
  if (!collectionId) return null;
  if (/^\d+$/.test(String(collectionId))) return String(collectionId);
  if (String(collectionId).startsWith('a.')) return String(collectionId).replace(/^a\./, '');
  const decoded = decodeCollectionToken(collectionId);
  const match = decoded.match(/app_collection:(\d+):/);
  return match?.[1] || null;
}

export function buildLegacyAlbumVariables(collectionId, cursor, albumUrl) {
  const albumSetId = resolveMediaSetIdFromCollection(collectionId, albumUrl);
  if (!albumSetId) return [];
  return [
    {
      count: LEGACY_ALBUM_PAGE_SIZE,
      cursor: cursor || null,
      scale: 1,
      id: albumSetId,
    },
  ];
}

export function buildVariableSetsForQuery(queryName, collectionId, cursor, count, albumUrl) {
  if (queryName === 'ProfileCometLegacyAlbumGridViewPaginationQuery') {
    return buildLegacyAlbumVariables(collectionId, cursor, albumUrl);
  }
  return buildPaginationVariableSets(collectionId, cursor, count, albumUrl);
}

export function buildPaginationVariableSets(collectionId, cursor, count, albumUrl) {
  const albumSetId = resolveMediaSetIdFromCollection(collectionId, albumUrl);
  const encodedId =
    albumSetId && typeof btoa === 'function' ? btoa(`app_collection:${albumSetId}:3`) : null;

  const sets = [];

  if (albumSetId) {
    sets.push({
      count: LEGACY_ALBUM_PAGE_SIZE,
      cursor: cursor || null,
      scale: 1,
      id: albumSetId,
    });
  }

  sets.push(
    { count, cursor: cursor || null, scale: 1, id: collectionId },
    { count, cursor: cursor || null, id: collectionId },
    { first: count, after: cursor || null, scale: 1, id: collectionId }
  );

  if (albumSetId) {
    sets.push({ count, cursor: cursor || null, scale: 1, mediaSetID: albumSetId, id: collectionId });
    if (encodedId) {
      sets.push({ count, cursor: cursor || null, scale: 1, id: encodedId });
    }
  }

  return sets.slice(0, 5);
}

export function getQueryNamesForDocCandidate(docCandidate, albumUrl, isProfileAlbum = true) {
  if (docCandidate?.queryName) return [docCandidate.queryName];
  if (!isMediaSetAlbumUrl(albumUrl)) return [null];
  if (isProfileAlbum) {
    return [
      'ProfileCometLegacyAlbumGridViewPaginationQuery',
      'ProfileCometAppCollectionMediaSetPaginatedQuery',
      'CometMediaSetDeepPaginationQuery',
      'CometAlbumPhotoGridPaginationQuery',
    ];
  }
  return ['CometMediaSetDeepPaginationQuery', 'CometAlbumPhotoGridPaginationQuery'];
}

export function expandDocCandidatesForAlbum(docCandidates) {
  return docCandidates || [];
}

const VARIABLE_BUILDERS = [
  (collectionId, cursor, count) => ({
    count,
    cursor: cursor || null,
    scale: 1,
    id: collectionId,
  }),
  (collectionId, cursor, count) => ({
    count,
    cursor: cursor || null,
    id: collectionId,
  }),
  (collectionId, cursor, count) => ({
    first: count,
    after: cursor || null,
    scale: 1,
    id: collectionId,
  }),
  (collectionId, cursor, count) => {
    const setId = collectionId.replace(/^a\./, '');
    return {
      count,
      cursor: cursor || null,
      scale: 1,
      mediaSetID: setId,
    };
  },
  (collectionId, cursor, count) => {
    const setId = collectionId.replace(/^a\./, '');
    const albumSetId = setId.replace(/^a\./, '');
    return {
      count,
      cursor: cursor || null,
      scale: 1,
      mediaSetID: albumSetId,
    };
  },
  (collectionId, cursor, count) => {
    const setId = collectionId.replace(/^a\./, '');
    return {
      count,
      cursor: cursor || null,
      scale: 1,
      mediaSetID: setId,
      id:
        collectionId.startsWith('YXBw') || collectionId.startsWith('aW1hZ2V')
          ? collectionId
          : typeof btoa === 'function'
            ? btoa(`app_collection:${setId}:3`)
            : collectionId,
    };
  },
];

function decodeEscapes(text) {
  return text
    .replace(/\\u0026/g, '&')
    .replace(/\\u003d/g, '=')
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"');
}

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function extractGraphqlTokens(html) {
  const decoded = decodeEscapes(html || '');

  const fbDtsg = firstMatch(decoded, [
    /"DTSGInitialData"\s*,\s*\[\]\s*,\s*\{"token"\s*:\s*"([^"]+)"/,
    /"DTSGInitData"\s*,\s*\[\]\s*,\s*\{"token"\s*:\s*"([^"]+)"/,
    /name="fb_dtsg"\s+value="([^"]+)"/,
    /"fb_dtsg"\s*:\s*"([^"]+)"/,
  ]);

  const lsd = firstMatch(decoded, [
    /"LSD"\s*,\s*\[\]\s*,\s*\{"token"\s*:\s*"([^"]+)"/,
    /name="lsd"\s+value="([^"]+)"/,
    /"lsd"\s*:\s*"([^"]+)"/,
  ]);

  const jazoest = firstMatch(decoded, [
    /name="jazoest"\s+value="(\d+)"/,
    /"jazoest"\s*:\s*"(\d+)"/,
  ]);

  const userId = firstMatch(decoded, [
    /"USER_ID"\s*:\s*"(\d+)"/,
    /"actorID"\s*:\s*"(\d+)"/,
    /"userID"\s*:\s*"(\d+)"/,
    /"__user"\s*:\s*"(\d+)"/,
  ]);

  const asbdId = firstMatch(decoded, [/"async_get_token"\s*:\s*"(\d+)"/, /"asbd_id"\s*:\s*"(\d+)"/]);

  return { fbDtsg, lsd, jazoest, userId, asbdId };
}

export function extractDocIdCandidates(html, collectionId = null, albumUrl = null, cursor = null) {
  const decoded = decodeEscapes(html || '');
  const albumSetId = albumUrl ? getAlbumSetId(albumUrl) : null;
  const isMediaSet = isMediaSetAlbumUrl(albumUrl);
  const candidates = new Map();

  function add(docId, queryName, score, reason) {
    if (!docId || !/^\d{8,}$/.test(docId)) return;
    const key = `${docId}:${queryName || 'unknown'}`;
    const existing = candidates.get(key);
    if (!existing || score > existing.score) {
      candidates.set(key, { docId, queryName, score, reason });
    }
  }

  function scoreContext(context) {
    let score = 0;
    if (PAGINATION_CONTEXT_RE.test(context)) score += 40;
    for (const name of PAGINATION_QUERY_NAMES) {
      if (context.includes(name)) {
        score += 100;
        return { score, queryName: name };
      }
    }
    if (/Pagination/i.test(context)) score += 30;
    return { score, queryName: null };
  }

  for (const match of decoded.matchAll(/"doc_id"\s*:\s*"(\d{8,})"/g)) {
    const context = decoded.slice(Math.max(0, match.index - 1200), match.index + 1200);
    const { score, queryName } = scoreContext(context);
    add(match[1], queryName, score + 10, 'doc_id field');
  }

  for (const match of decoded.matchAll(
    /"name"\s*:\s*"([^"]*Pagination[^"]*)"[\s\S]{0,800}?"params"\s*:\s*\{[^}]*"id"\s*:\s*"(\d{8,})"/gi
  )) {
    add(match[2], match[1], 140, 'operation params.id');
  }

  for (const match of decoded.matchAll(
    /"params"\s*:\s*\{[^}]*"id"\s*:\s*"(\d{8,})"[^}]*\}[\s\S]{0,800}?"name"\s*:\s*"([^"]*Pagination[^"]*)"/gi
  )) {
    add(match[1], match[2], 135, 'params.id before name');
  }

  for (const match of decoded.matchAll(/"queryID"\s*:\s*"(\d{8,})"/g)) {
    const context = decoded.slice(Math.max(0, match.index - 800), match.index + 800);
    const { score, queryName } = scoreContext(context);
    if (score > 0) add(match[1], queryName, score + 20, 'queryID');
  }

  for (const match of decoded.matchAll(/"__dr"\s*:\s*"(\d{10,})"/g)) {
    const context = decoded.slice(Math.max(0, match.index - 800), match.index + 800);
    const { score, queryName } = scoreContext(context);
    if (score > 0) add(match[1], queryName, score + 25, '__dr');
  }

  const anchorTexts = [cursor, collectionId, albumSetId ? `set=a.${albumSetId}` : null, albumSetId].filter(
    Boolean
  );
  for (const anchor of anchorTexts) {
    let searchFrom = 0;
    while (searchFrom < decoded.length) {
      const idx = decoded.indexOf(String(anchor), searchFrom);
      if (idx === -1) break;
      searchFrom = idx + String(anchor).length;
      const windowText = decoded.slice(Math.max(0, idx - 10000), idx + 10000);
      for (const match of windowText.matchAll(/"params"\s*:\s*\{[^}]*"id"\s*:\s*"(\d{8,})"/g)) {
        const context = windowText.slice(
          Math.max(0, match.index - 600),
          Math.min(windowText.length, match.index + 600)
        );
        const { queryName } = scoreContext(context);
        add(match[1], queryName, queryName ? 130 : 72, 'params.id near anchor');
      }
      for (const match of windowText.matchAll(/"queryID"\s*:\s*"(\d{8,})"/g)) {
        const context = windowText.slice(
          Math.max(0, match.index - 600),
          Math.min(windowText.length, match.index + 600)
        );
        const { score, queryName } = scoreContext(context);
        add(match[1], queryName, Math.max(score, 35) + 25, 'queryID near anchor');
      }
    }
  }

  for (const match of decoded.matchAll(/"(\d{10,})"\s*,\s*"(Comet[^"]*Pagination[^"]*Query)"/g)) {
    add(match[1], match[2], 145, 'array pair comet');
  }

  for (const match of decoded.matchAll(/"(\d{10,})"\s*,\s*"(ProfileComet[^"]*Pagination[^"]*Query)"/g)) {
    add(match[1], match[2], isMediaSet ? 80 : 145, 'array pair profile');
  }

  if (albumSetId) {
    const mediaSetPatterns = [
      new RegExp(
        `"mediaSetID"\\s*:\\s*"${albumSetId}"[\\s\\S]{0,5000}?"doc_id"\\s*:\\s*"(\\d{8,})"`,
        'gi'
      ),
      new RegExp(
        `"doc_id"\\s*:\\s*"(\\d{8,})"[\\s\\S]{0,5000}?"mediaSetID"\\s*:\\s*"${albumSetId}"`,
        'gi'
      ),
      new RegExp(`set=a\\.${albumSetId}[\\s\\S]{0,5000}?"doc_id"\\s*:\\s*"(\\d{8,})"`, 'gi'),
    ];
    for (const pattern of mediaSetPatterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(decoded)) !== null) {
        const context = decoded.slice(Math.max(0, match.index - 1500), match.index + 1500);
        const { queryName } = scoreContext(context);
        const resolvedName =
          queryName ||
          (context.includes('CometMediaSetDeepPaginationQuery')
            ? 'CometMediaSetDeepPaginationQuery'
            : null);
        add(match[1], resolvedName, 185, 'near mediaSetID');
      }
    }
  }

  for (const queryName of PAGINATION_QUERY_NAMES) {
    const escaped = queryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const opPatterns = [
      new RegExp(
        `"name"\\s*:\\s*"${escaped}"[\\s\\S]{0,400}?"params"\\s*:\\s*\\{[^}]*"id"\\s*:\\s*"(\\d{8,})"`,
        'gi'
      ),
      new RegExp(
        `"params"\\s*:\\s*\\{[^}]*"id"\\s*:\\s*"(\\d{8,})"[^}]*\\}[\\s\\S]{0,400}?"name"\\s*:\\s*"${escaped}"`,
        'gi'
      ),
    ];
    for (const pattern of opPatterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(decoded)) !== null) {
        add(match[1], queryName, 240, `operation ${queryName}`);
      }
    }

    const windowPatterns = [
      new RegExp(`"name"\\s*:\\s*"${escaped}"[\\s\\S]{0,1500}?"doc_id"\\s*:\\s*"(\\d{8,})"`, 'gi'),
      new RegExp(`"doc_id"\\s*:\\s*"(\\d{8,})"[\\s\\S]{0,1500}?"name"\\s*:\\s*"${escaped}"`, 'gi'),
      new RegExp(`"params"\\s*:\\s*\\{[^}]*"id"\\s*:\\s*"(\\d{8,})"[^}]*\\}[\\s\\S]{0,1000}?"name"\\s*:\\s*"${escaped}"`, 'gi'),
    ];

    for (const pattern of windowPatterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(decoded)) !== null) {
        add(match[1], queryName, isMediaSet && /CometMediaSet/i.test(queryName) ? 175 : 155, `window ${queryName}`);
      }
    }

    const loosePattern = new RegExp(`${escaped}[^\\d]{0,160}(\\d{13,17})`, 'gi');
    loosePattern.lastIndex = 0;
    let looseMatch;
    while ((looseMatch = loosePattern.exec(decoded)) !== null) {
      add(
        looseMatch[1],
        queryName,
        isMediaSet && /CometMediaSet/i.test(queryName) ? 165 : 125,
        'bundle loose'
      );
    }
  }

  for (const match of decoded.matchAll(/"(Comet[^"]*Pagination[^"]*Query)"[\s,]{0,80}"(\d{10,})"/g)) {
    add(match[2], match[1], 150, 'relay pair');
  }

  for (const match of decoded.matchAll(/"(ProfileComet[^"]*Pagination[^"]*Query)"[\s,]{0,80}"(\d{10,})"/g)) {
    add(match[2], match[1], 150, 'relay pair profile');
  }

  if (collectionId) {
    const anchor = decoded.indexOf(collectionId);
    if (anchor !== -1) {
      const windowText = decoded.slice(Math.max(0, anchor - 5000), anchor + 5000);
      for (const match of windowText.matchAll(/"doc_id"\s*:\s*"(\d{8,})"/g)) {
        const context = windowText.slice(
          Math.max(0, match.index - 1000),
          Math.min(windowText.length, match.index + 1000)
        );
        let { score, queryName } = scoreContext(context);
        if (!queryName && isMediaSet) {
          queryName = 'CometMediaSetDeepPaginationQuery';
          score += 90;
        }
        add(match[1], queryName, score + 80, 'near collectionId');
      }
      for (const match of windowText.matchAll(
        /"params"\s*:\s*\{[^}]*"id"\s*:\s*"(\d{8,})"[^}]*\}[\s\S]{0,500}?"name"\s*:\s*"([^"]+)"/g
      )) {
        if (/Pagination|MediaSet|Photo/i.test(match[2])) {
          add(match[1], match[2], isMediaSet ? 170 : 160, 'operation near collectionId');
        }
      }
    }
  }

  for (const operation of extractGraphqlOperationsFromHtml(html, albumUrl)) {
    add(operation.docId, operation.queryName, operation.score, operation.reason);
  }

  const relayBundle = extractRelayPaginationBundle(html, albumUrl, cursor, collectionId);
  if (relayBundle) {
    add(relayBundle.docId, relayBundle.queryName, relayBundle.score, relayBundle.reason);
  }

  return Array.from(candidates.values()).sort((a, b) => b.score - a.score);
}

export function extractGraphqlDocId(html, queryNames = PAGINATION_QUERY_NAMES) {
  const candidates = extractDocIdCandidates(html);
  if (candidates.length > 0) {
    const best = candidates[0];
    return { docId: best.docId, queryName: best.queryName || 'GenericPaginationQuery' };
  }

  const decoded = decodeEscapes(html || '');

  for (const queryName of queryNames) {
    const escaped = queryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = [
      new RegExp(`"doc_id"\\s*:\\s*"(\\d+)"[^\\}]{0,4000}?"fb_api_req_friendly_name"\\s*:\\s*"${escaped}"`, 'i'),
      new RegExp(`"fb_api_req_friendly_name"\\s*:\\s*"${escaped}"[^\\}]{0,4000}?"doc_id"\\s*:\\s*"(\\d+)"`, 'i'),
      new RegExp(`"${escaped}"[\\s\\S]{0,5000}?"doc_id"\\s*:\\s*"(\\d+)"`, 'i'),
    ];

    const docId = firstMatch(decoded, patterns);
    if (docId) return { docId, queryName };
  }

  return null;
}

export function extractCollectionId(html, albumUrl) {
  return getCollectionIdCandidates(html, albumUrl)[0] || null;
}

export function getAlbumSetId(albumUrl) {
  try {
    return new URL(albumUrl).searchParams.get('set')?.replace(/^a\./, '') || null;
  } catch {
    return null;
  }
}

export function extractGraphqlOperationsFromHtml(html, albumUrl = null) {
  const decoded = decodeEscapes(html || '');
  const albumSetId = albumUrl ? getAlbumSetId(albumUrl) : null;
  const operations = new Map();

  function add(docId, queryName, score, reason) {
    if (!docId || !/^\d{8,}$/.test(docId)) return;
    const key = `${docId}:${queryName || 'unknown'}`;
    const existing = operations.get(key);
    if (!existing || score > existing.score) {
      operations.set(key, { docId, queryName, score, reason });
    }
  }

  const embeddedPatterns = [
    /fb_api_req_friendly_name\\":\\"([^"\\]+)\\"[\s\S]{0,800}?doc_id\\":\\"(\d{8,})\\"/gi,
    /doc_id\\":\\"(\d{8,})\\"[\s\S]{0,800}?fb_api_req_friendly_name\\":\\"([^"\\]+)\\"/gi,
    /"fb_api_req_friendly_name"\s*:\s*"([^"]+)"[\s\S]{0,800}?"doc_id"\s*:\s*"(\d{8,})"/gi,
    /"doc_id"\s*:\s*"(\d{8,})"[\s\S]{0,800}?"fb_api_req_friendly_name"\s*:\s*"([^"]+)"/gi,
  ];

  for (const pattern of embeddedPatterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(decoded)) !== null) {
      const queryName = match[1].includes('Query') ? match[1] : match[2];
      const docId = match[1].includes('Query') ? match[2] : match[1];
      if (/Pagination|MediaSet|PhotoAlbum|Collage|Collection/i.test(queryName)) {
        add(docId, queryName, 210, 'embedded graphql request');
      }
    }
  }

  const collectionTokens = [];
  if (albumSetId) {
    if (typeof btoa === 'function') {
      collectionTokens.push(btoa(`app_collection:${albumSetId}:3`));
    }
    collectionTokens.push(`a.${albumSetId}`, albumSetId);
  }

  for (const token of collectionTokens) {
    let searchFrom = 0;
    while (searchFrom < decoded.length) {
      const idx = decoded.indexOf(token, searchFrom);
      if (idx === -1) break;
      searchFrom = idx + token.length;
      const windowText = decoded.slice(Math.max(0, idx - 3500), idx + 3500);
      const docMatch = windowText.match(/"doc_id"\s*:\s*"(\d{8,})"/);
      if (!docMatch) continue;
      const queryMatch = windowText.match(
        /"(Comet[^"]*Pagination[^"]*Query|ProfileComet[^"]*Pagination[^"]*Query|MediaSet[^"]*Query)"/
      );
      add(
        docMatch[1],
        queryMatch?.[1] || 'CometMediaSetDeepPaginationQuery',
        195,
        'doc_id near album collection token'
      );
    }
  }

  return Array.from(operations.values());
}

export function extractRelayPaginationBundle(html, albumUrl, cursor = null, collectionId = null) {
  const decoded = decodeEscapes(html || '');
  const albumSetId = albumUrl ? getAlbumSetId(albumUrl) : null;
  const anchors = [];

  if (cursor) anchors.push({ text: cursor, bonus: 40 });
  if (collectionId) anchors.push({ text: collectionId, bonus: 30 });
  if (albumSetId) anchors.push({ text: albumSetId, bonus: 20 });

  let best = null;

  function considerWindow(windowText, bonus) {
    for (const queryName of PAGINATION_QUERY_NAMES) {
      if (!windowText.includes(queryName)) continue;

      const nameIndex = windowText.indexOf(queryName);
      const local = windowText.slice(Math.max(0, nameIndex - 600), nameIndex + 1200);

      const docMatch =
        local.match(
          new RegExp(
            `"name"\\s*:\\s*"${queryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[\\s\\S]{0,500}?"params"\\s*:\\s*\\{[^}]*"id"\\s*:\\s*"(\\d{8,})"`
          )
        ) ||
        local.match(/"doc_id"\s*:\s*"(\d{8,})"/) ||
        local.match(/"params"\s*:\s*\{[^}]*"id"\s*:\s*"(\d{8,})"/);

      if (!docMatch) continue;

      let variables = null;
      const varMatch =
        windowText.match(
          /\{"count":\d+,"cursor":(?:null|"[^"]*"),"scale":\d+,"id":"[^"]+"\}/
        ) ||
        windowText.match(
          /"variables"\s*:\s*(\{"count":\d+[^}]+\})/
        );
      if (varMatch) {
        try {
          variables = JSON.parse(varMatch[0].startsWith('{') ? varMatch[0] : varMatch[1]);
        } catch {
          // Ignore malformed variables.
        }
      }

      const score = 250 + bonus;
      if (!best || score > best.score) {
        best = {
          docId: docMatch[1],
          queryName,
          variables,
          score,
          reason: 'relay pagination bundle',
        };
      }
    }
  }

  if (anchors.length === 0) {
    considerWindow(decoded, 0);
    return best;
  }

  for (const anchor of anchors) {
    let searchFrom = 0;
    while (searchFrom < decoded.length) {
      const idx = decoded.indexOf(anchor.text, searchFrom);
      if (idx === -1) break;
      searchFrom = idx + anchor.text.length;
      const windowText = decoded.slice(Math.max(0, idx - 7000), idx + 7000);
      considerWindow(windowText, anchor.bonus);
    }
  }

  return best;
}

export function isMediaSetAlbumUrl(albumUrl) {
  try {
    const url = new URL(albumUrl);
    return url.pathname.includes('/media/set') && url.searchParams.has('set');
  } catch {
    return false;
  }
}

export function decodeCollectionToken(id) {
  if (!id || id.startsWith('a.')) return id;
  try {
    if (typeof atob === 'function' && /^[A-Za-z0-9+/=]+$/.test(id)) {
      return atob(id);
    }
  } catch {
    // Not base64.
  }
  return id;
}

export function isPfbidCollectionToken(id) {
  return decodeCollectionToken(id).includes('pfbid');
}

export function isAlbumSetCollectionToken(id, albumSetId) {
  if (!albumSetId || !id) return false;
  if (id === `a.${albumSetId}`) return true;
  const decoded = decodeCollectionToken(id);
  return (
    decoded.includes(`app_collection:${albumSetId}:`) ||
    decoded === `app_collection:${albumSetId}` ||
    decoded.includes(`:${albumSetId}:`)
  );
}

export function extractCollectionIdNearCursor(html, cursor, albumSetId = null) {
  if (!cursor || !html) return null;
  const decoded = decodeEscapes(html);
  const anchor = decoded.indexOf(cursor);
  if (anchor === -1) return null;

  const windowText = decoded.slice(Math.max(0, anchor - 8000), anchor + 2000);
  const candidates = [];

  for (const match of windowText.matchAll(/"id"\s*:\s*"(YXBwX2NvbGxlY3Rpb24[^"]+)"/g)) {
    candidates.push(match[1]);
  }

  if (candidates.length === 0) return null;

  if (albumSetId) {
    const albumMatch = candidates.find((id) => isAlbumSetCollectionToken(id, albumSetId));
    if (albumMatch) return albumMatch;

    const nonPfbid = candidates.find((id) => !isPfbidCollectionToken(id));
    if (nonPfbid) return nonPfbid;
  }

  return candidates[0];
}

export function extractCollectionIdFromPaginationBlock(html, albumSetId = null) {
  const decoded = decodeEscapes(html || '');
  const blockPattern =
    /"id"\s*:\s*"(YXBwX2NvbGxlY3Rpb24[^"]+)"[\s\S]{0,1200}?"page_info"\s*:\s*\{[^}]*"has_next_page"\s*:\s*true/gi;
  const matches = [...decoded.matchAll(blockPattern)];

  if (albumSetId) {
    const albumMatch = matches.find((match) => isAlbumSetCollectionToken(match[1], albumSetId));
    if (albumMatch) return albumMatch[1];
  }

  return matches[0]?.[1] || null;
}

function scoreCollectionId(id, albumSetId) {
  if (albumSetId && isAlbumSetCollectionToken(id, albumSetId)) return 200;
  if (isPfbidCollectionToken(id)) return 10;
  if (id.startsWith('YXBwX2NvbGxlY3Rpb24')) return 50;
  if (id.startsWith('aW1hZ2V')) return 40;
  if (id.startsWith('a.')) return 30;
  return 20;
}

export function rankDocCandidates(candidates, albumUrl) {
  const isMediaSet = isMediaSetAlbumUrl(albumUrl);
  return candidates
    .map((candidate) => {
      let score = candidate.score ?? 0;
      const queryName = candidate.queryName || '';
      if (isMediaSet && /ProfileCometLegacyAlbumGridViewPaginationQuery/i.test(queryName)) {
        score += 220;
      }
      if (isMediaSet && /CometMediaSet|CometAlbumPhotoGrid|MediaSetMediaPicker/i.test(queryName)) {
        score += 80;
      }
      if (isMediaSet && /ProfileCometAppCollectionPhotosRenderer/i.test(queryName)) {
        score -= 150;
      }
      if (isMediaSet && /ProfileComet/i.test(queryName) && !/MediaSet|LegacyAlbumGridView/i.test(queryName)) {
        score -= 40;
      }
      return { ...candidate, score };
    })
    .sort((a, b) => b.score - a.score);
}

export function getCollectionIdCandidates(html, albumUrl, cursor = null) {
  const decoded = decodeEscapes(html || '');
  const albumSetId = getAlbumSetId(albumUrl);
  const ranked = [];
  const seen = new Set();

  function add(id, priority = 0) {
    if (!id || seen.has(id)) return;
    seen.add(id);
    ranked.push({ id, priority });
  }

  const paginationBlockId = extractCollectionIdFromPaginationBlock(decoded, albumSetId);
  if (paginationBlockId) {
    add(
      paginationBlockId,
      isAlbumSetCollectionToken(paginationBlockId, albumSetId) ? 1100 : 700
    );
  }

  const nearCursor = extractCollectionIdNearCursor(decoded, cursor, albumSetId);
  if (nearCursor) {
    let priority = 800;
    if (albumSetId && isAlbumSetCollectionToken(nearCursor, albumSetId)) priority = 1000;
    else if (isPfbidCollectionToken(nearCursor)) priority = 5;
    add(nearCursor, priority);
  }

  if (albumSetId && typeof btoa === 'function') {
    for (const suffix of [3, 5, 7, 9, 11, 13, 15, 17]) {
      const encoded = btoa(`app_collection:${albumSetId}:${suffix}`);
      add(encoded, decoded.includes(encoded) ? 650 : 600);
    }
    add(`a.${albumSetId}`, 450);
    add(albumSetId, 420);

    const nearAlbumPatterns = [
      new RegExp(`set=a\\.${albumSetId}[\\s\\S]{0,2500}?"id"\\s*:\\s*"([^"]+)"`, 'i'),
      new RegExp(`"id"\\s*:\\s*"([^"]+)"[\\s\\S]{0,2500}?set=a\\.${albumSetId}`, 'i'),
      new RegExp(`"mediaSetID"\\s*:\\s*"${albumSetId}"[\\s\\S]{0,2500}?"id"\\s*:\\s*"([^"]+)"`, 'i'),
    ];
    for (const pattern of nearAlbumPatterns) {
      const match = decoded.match(pattern);
      if (match?.[1] && match[1].length > 8) {
        add(
          match[1],
          isAlbumSetCollectionToken(match[1], albumSetId) ? 620 : isPfbidCollectionToken(match[1]) ? 8 : 520
        );
      }
    }
  }

  for (const match of decoded.matchAll(/"collectionToken"\s*:\s*"([^"]+)"/gi)) {
    if (match[1].length > 8) {
      add(match[1], isAlbumSetCollectionToken(match[1], albumSetId) ? 520 : 15);
    }
  }

  for (const match of decoded.matchAll(/"id"\s*:\s*"(YXBwX2NvbGxlY3Rpb24[^"]+)"/gi)) {
    const id = match[1];
    if (isAlbumSetCollectionToken(id, albumSetId)) {
      add(id, 580);
    } else if (isPfbidCollectionToken(id)) {
      add(id, 5);
    } else {
      add(id, 40);
    }
  }

  const sorted = ranked.sort(
    (a, b) =>
      b.priority - a.priority ||
      scoreCollectionId(b.id, albumSetId) - scoreCollectionId(a.id, albumSetId)
  );

  const hasAlbumSetToken = albumSetId
    ? sorted.some((item) => isAlbumSetCollectionToken(item.id, albumSetId))
    : false;

  const filtered = hasAlbumSetToken
    ? sorted.filter((item) => !isPfbidCollectionToken(item.id))
    : sorted;

  return filtered.map((item) => item.id);
}

export function buildPaginationVariables(collectionId, cursor, count = PAGE_SIZE) {
  return {
    count,
    cursor: cursor || null,
    scale: 1,
    id: collectionId,
  };
}

function stripJsonGuards(text) {
  return text.replace(/^for\s*\(;;\);\s*/u, '').trim();
}

export function parseGraphqlJsonPayloads(text) {
  const payloads = [];
  const cleaned = stripJsonGuards(text);

  try {
    payloads.push(JSON.parse(cleaned));
    return payloads;
  } catch {
    // Facebook sometimes returns multiple JSON objects or line-delimited payloads.
  }

  const chunks = cleaned.split(/\r?\n/).filter(Boolean);
  for (const chunk of chunks) {
    try {
      payloads.push(JSON.parse(chunk));
    } catch {
      // Ignore non-json lines.
    }
  }

  if (payloads.length === 0) {
    const objectMatches = cleaned.match(/\{"data"[\s\S]*?\}(?=\s*\{|\s*$)/g) || [];
    for (const objectText of objectMatches) {
      try {
        payloads.push(JSON.parse(objectText));
      } catch {
        // Ignore malformed chunks.
      }
    }
  }

  return payloads;
}

function collectPhotoUrls(node, urls = new Set()) {
  if (!node || typeof node !== 'object') return urls;

  if (node.__typename === 'Photo' || node.__isMedia === 'Photo') {
    const uri =
      node.viewer_image?.uri ||
      node.photo_image?.uri ||
      node.image?.uri ||
      node.uri ||
      node.thumbnailImage?.uri;
    if (uri && typeof uri === 'string') urls.add(uri);
  }

  if (Array.isArray(node)) {
    for (const item of node) collectPhotoUrls(item, urls);
    return urls;
  }

  for (const value of Object.values(node)) {
    collectPhotoUrls(value, urls);
  }

  return urls;
}

function findPageInfo(node, found = null) {
  if (!node || typeof node !== 'object' || found) return found;

  if (
    typeof node.has_next_page === 'boolean' &&
    ('end_cursor' in node || 'start_cursor' in node)
  ) {
    return node;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      found = findPageInfo(item, found);
      if (found) return found;
    }
    return found;
  }

  for (const value of Object.values(node)) {
    found = findPageInfo(value, found);
    if (found) return found;
  }

  return found;
}

export function parseGraphqlPhotoPage(responseText) {
  const payloads = parseGraphqlJsonPayloads(responseText);
  const photoUrls = new Set();
  let pageInfo = null;
  let errors = [];

  for (const payload of payloads) {
    collectPhotoUrls(payload, photoUrls);
    pageInfo = findPageInfo(payload, pageInfo);
    if (Array.isArray(payload?.errors)) {
      errors = errors.concat(payload.errors);
    }
  }

  const photos = Array.from(photoUrls).map((url) => ({ url, thumb: url }));

  return {
    photos,
    pageInfo: pageInfo || { has_next_page: false, end_cursor: null },
    errors,
  };
}

export function extractPaginationConfig(html, albumUrl, cursor = null) {
  const tokens = extractGraphqlTokens(html);
  const collectionId = extractCollectionId(html, albumUrl);
  const docCandidates = extractDocIdCandidates(html, collectionId, albumUrl, cursor);
  const doc = docCandidates[0] || extractGraphqlDocId(html);

  return {
    tokens,
    docId: doc?.docId || null,
    queryName: doc?.queryName || null,
    docCandidates,
    collectionId,
    ready: Boolean(tokens.fbDtsg && tokens.lsd && collectionId),
  };
}

async function fetchGraphqlPage(config, albumUrl, cursor, options = {}) {
  const { tokens, docId, queryName, collectionId } = config;
  const { signal, timeoutMs = 12000, variables } = options;
  const payloadVariables =
    variables || buildPaginationVariableSets(collectionId, cursor, PAGE_SIZE, albumUrl)[0];

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new DOMException(`GraphQL timeout after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);

  if (signal) {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  const body = new URLSearchParams();
  if (tokens.userId) {
    body.set('av', tokens.userId);
    body.set('__user', tokens.userId);
  }
  body.set('__a', '1');
  body.set('__comet_req', '15');
  body.set('fb_dtsg', tokens.fbDtsg);
  if (tokens.jazoest) body.set('jazoest', tokens.jazoest);
  body.set('lsd', tokens.lsd);
  body.set('fb_api_caller_class', 'RelayModern');
  if (queryName) body.set('fb_api_req_friendly_name', queryName);
  body.set('variables', JSON.stringify(payloadVariables));
  body.set('doc_id', docId);
  body.set('server_timestamps', 'true');
  if (queryName === 'ProfileCometLegacyAlbumGridViewPaginationQuery') {
    body.set('__crn', 'comet.fbweb.CometProfileLegacyAlbumViewRoute');
  }

  try {
    const response = await fetch(GRAPHQL_URL, {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: '*/*',
        Origin: 'https://www.facebook.com',
        Referer: albumUrl,
        'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
        ...(tokens.lsd ? { 'x-fb-lsd': tokens.lsd } : {}),
        ...(tokens.asbdId ? { 'x-asbd-id': tokens.asbdId } : {}),
        ...(queryName ? { 'x-fb-friendly-name': queryName } : {}),
      },
      body: body.toString(),
    });

    if (!response.ok) {
      throw new Error(`GraphQL HTTP ${response.status}`);
    }

    return response.text();
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function paginateAlbumPhotos({
  html,
  albumUrl,
  initialPhotos = [],
  initialCursor = null,
  maxPhotos = 40,
  debug,
  signal,
  onPage,
  extraHtml = '',
  onProgress,
  minDocScore = MIN_TRUSTED_DOC_SCORE,
}) {
  const combinedHtml = `${html || ''}\n${extraHtml || ''}`;
  const config = extractPaginationConfig(combinedHtml, albumUrl, initialCursor);
  const collectionCandidates = getCollectionIdCandidates(combinedHtml, albumUrl, initialCursor);
  let docCandidates =
    config.docCandidates?.length > 0
      ? config.docCandidates
      : config.docId
        ? [{ docId: config.docId, queryName: config.queryName, score: 100 }]
        : [];
  const relayBundle = extractRelayPaginationBundle(
    combinedHtml,
    albumUrl,
    initialCursor,
    collectionCandidates[0]
  );
  if (relayBundle) {
    docCandidates.unshift({
      docId: relayBundle.docId,
      queryName: relayBundle.queryName,
      score: relayBundle.score,
      reason: relayBundle.reason,
      variablesJson: relayBundle.variables ? JSON.stringify(relayBundle.variables) : null,
    });
  }
  docCandidates = rankDocCandidates(expandDocCandidatesForAlbum(docCandidates), albumUrl);

  if (!config.tokens.fbDtsg || !config.tokens.lsd || !collectionCandidates.length) {
    debug?.steps?.push(
      `pagination skipped: tokens=${Boolean(config.tokens.fbDtsg)}/${Boolean(config.tokens.lsd)} docCandidates=${docCandidates.length} collectionId=${collectionCandidates[0] || 'none'}`
    );
    return {
      photos: initialPhotos,
      pagination: {
        pagesFetched: 0,
        hasNextPage: Boolean(initialCursor),
        endCursor: initialCursor,
      },
    };
  }

  if (docCandidates.length === 0) {
    debug?.steps?.push('pagination skipped: no doc_id candidates found in album HTML');
    onProgress?.(debug);
    return {
      photos: initialPhotos,
      pagination: {
        pagesFetched: 0,
        hasNextPage: Boolean(initialCursor),
        endCursor: initialCursor,
      },
    };
  }

  const eligibleDocCandidates = docCandidates.filter(
    (candidate) => (candidate.score ?? 0) >= minDocScore
  );

  if (eligibleDocCandidates.length === 0) {
    debug?.steps?.push(
      `pagination skipped: no doc_id candidates at or above score ${minDocScore} (best=${docCandidates[0]?.score ?? 'none'})`
    );
    onProgress?.(debug);
    return {
      photos: initialPhotos,
      pagination: {
        pagesFetched: 0,
        hasNextPage: Boolean(initialCursor),
        endCursor: initialCursor,
      },
    };
  }

  debug?.steps?.push(
    `pagination config: docCandidates=${eligibleDocCandidates.length}, topDocId=${eligibleDocCandidates[0].docId}, query=${eligibleDocCandidates[0].queryName || 'unknown'}, topCollection=${collectionCandidates[0]?.slice(0, 36) || 'none'}…, collectionCandidates=${collectionCandidates.length}, minScore=${minDocScore}`
  );
  onProgress?.(debug);

  let combinationAttempts = 0;
  const collectionId = collectionCandidates[0];

  for (const docCandidate of eligibleDocCandidates.slice(0, 4)) {
    const queryNames = getQueryNamesForDocCandidate(docCandidate, albumUrl, true);
    let docRejected = false;

    for (const queryName of queryNames) {
      if (docRejected || combinationAttempts >= MAX_COMBINATION_ATTEMPTS) break;

      const variableSets = buildVariableSetsForQuery(
        queryName,
        collectionId,
        initialCursor,
        PAGE_SIZE,
        albumUrl
      );

      for (const [variableIndex, variables] of variableSets.entries()) {
        if (combinationAttempts >= MAX_COMBINATION_ATTEMPTS) {
          debug?.steps?.push(`pagination stopped after ${MAX_COMBINATION_ATTEMPTS} combination attempt(s)`);
          onProgress?.(debug);
          break;
        }
        combinationAttempts += 1;

        let requestVariables = { ...variables, cursor: initialCursor || variables.cursor || null };
        if (docCandidate.variablesJson) {
          try {
            requestVariables = {
              ...JSON.parse(docCandidate.variablesJson),
              cursor: initialCursor || null,
            };
          } catch {
            // Use builder variables.
          }
        }

        const activeConfig = {
          tokens: config.tokens,
          docId: docCandidate.docId,
          queryName,
          collectionId,
        };

        let photos = [...initialPhotos];
        let cursor = initialCursor;
        let hasNextPage = true;
        let pagesFetched = 0;

        debug?.steps?.push(
          `pagination try docId=${docCandidate.docId} query=${queryName || 'unknown'} vars=${variableIndex} (${docCandidate.reason || 'scored'})`
        );
        onProgress?.(debug);

        while (hasNextPage && photos.length < maxPhotos && pagesFetched < MAX_PAGES) {
          if (signal?.aborted) break;

          const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
          let responseText;

          try {
            responseText = await fetchGraphqlPage(activeConfig, albumUrl, cursor, {
              signal,
              variables: { ...requestVariables, cursor: cursor || requestVariables.cursor || null },
              timeoutMs: GRAPHQL_TIMEOUT_MS,
            });
          } catch (error) {
            debug?.steps?.push(`pagination request failed: ${error.message}`);
            break;
          }

          const page = parseGraphqlPhotoPage(responseText);
          pagesFetched += 1;

          if (page.photos.length === 0) {
            const errorHint = page.errors?.[0]?.message || page.errors?.[0]?.summary || '';
            debug?.steps?.push(
              `pagination page ${pagesFetched}: 0 photos${errorHint ? ` (${errorHint.slice(0, 80)})` : ''}`
            );
            onProgress?.(debug);
            if (/missing_required_variable_value/i.test(errorHint || '')) {
              docRejected = true;
            }
            break;
          }

          photos = mergePhotoLists([photos, page.photos]).slice(0, maxPhotos);
          cursor = page.pageInfo?.end_cursor || null;
          hasNextPage = Boolean(page.pageInfo?.has_next_page && cursor);

          const elapsed = Math.round(
            (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt
          );
          debug?.steps?.push(
            `pagination page ${pagesFetched}: +${page.photos.length} photo(s), total=${photos.length}, hasNext=${hasNextPage} (${elapsed}ms)`
          );
          onProgress?.(debug);

          onPage?.({ photos, cursor, hasNextPage, pagesFetched });

          if (!hasNextPage) break;
        }

        if (photos.length > initialPhotos.length) {
          return {
            photos,
            pagination: {
              pagesFetched,
              hasNextPage,
              endCursor: cursor,
              collectionId,
              docId: docCandidate.docId,
              queryName,
            },
          };
        }
      }
    }
    if (combinationAttempts >= MAX_COMBINATION_ATTEMPTS) break;
  }

  debug?.steps?.push('pagination exhausted all docId/collection/variable combinations');

  return {
    photos: initialPhotos,
    pagination: {
      pagesFetched: 0,
      hasNextPage: Boolean(initialCursor),
      endCursor: initialCursor,
    },
  };
}

export function parsePhotosFromGraphqlResponse(responseText) {
  return parseGraphqlPhotoPage(responseText).photos;
}
