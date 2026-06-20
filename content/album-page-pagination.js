(function () {
  const GRAPHQL_URL = 'https://www.facebook.com/api/graphql/';
  const PAGE_SIZE = 8;
  const LEGACY_ALBUM_PAGE_SIZE = 14;
  const MAX_PAGES = 30;
  const MAX_DOM_SCROLL_ROUNDS = 30;
  const FETCH_TIMEOUT_MS = 8000;
  const DEADLINE_MS = 40000;

  const MEDIA_SET_FALLBACK_QUERY_NAMES = [
    'ProfileCometAppCollectionMediaSetPaginatedQuery',
    'CometMediaSetDeepPaginationQuery',
    'CometAlbumPhotoGridPaginationQuery',
  ];

  function resolveMediaSetIdFromCollection(collectionId, albumUrl) {
    const fromUrl = getAlbumSetId(albumUrl);
    if (fromUrl) return fromUrl;
    if (!collectionId) return null;
    if (/^\d+$/.test(String(collectionId))) return String(collectionId);
    if (String(collectionId).startsWith('a.')) return String(collectionId).replace(/^a\./, '');
    const decoded = decodeCollectionToken(collectionId);
    const match = decoded.match(/app_collection:(\d+):/);
    return match?.[1] || null;
  }

  function buildLegacyAlbumVariables(collectionId, cursor, albumUrl) {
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

  function buildVariableSetsForQuery(queryName, collectionId, cursor, count, albumUrl) {
    if (queryName === 'ProfileCometLegacyAlbumGridViewPaginationQuery') {
      return buildLegacyAlbumVariables(collectionId, cursor, albumUrl);
    }
    return buildPaginationVariableSets(collectionId, cursor, count, albumUrl);
  }

  function buildPaginationVariableSets(collectionId, cursor, count, albumUrl) {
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

  function getQueryNamesForDocCandidate(docCandidate, albumUrl) {
    if (docCandidate?.queryName) return [docCandidate.queryName];
    if (!isMediaSetAlbumUrl(albumUrl)) return [null];
    return [
      'ProfileCometLegacyAlbumGridViewPaginationQuery',
      'ProfileCometAppCollectionMediaSetPaginatedQuery',
      'CometMediaSetDeepPaginationQuery',
      'CometAlbumPhotoGridPaginationQuery',
    ];
  }

  function expandDocCandidatesForAlbum(candidates) {
    return candidates || [];
  }

  function extractRelayPaginationBundle(html, albumUrl, cursor, collectionId) {
    const decoded = decodeEscapes(html);
    const albumSetId = getAlbumSetId(albumUrl);
    const anchors = [];
    if (cursor) anchors.push({ text: cursor, bonus: 40 });
    if (collectionId) anchors.push({ text: collectionId, bonus: 30 });
    if (albumSetId) anchors.push({ text: albumSetId, bonus: 20 });

    let best = null;
    for (const anchor of anchors.length ? anchors : [{ text: '', bonus: 0 }]) {
      const searchText = anchor.text || decoded.slice(0, 5000);
      const idx = anchor.text ? decoded.indexOf(anchor.text) : 0;
      if (idx === -1 && anchor.text) continue;
      const windowText = anchor.text
        ? decoded.slice(Math.max(0, idx - 7000), idx + 7000)
        : decoded.slice(0, 15000);

      for (const queryName of QUERY_NAMES) {
        if (!windowText.includes(queryName)) continue;
        const nameIndex = windowText.indexOf(queryName);
        const local = windowText.slice(Math.max(0, nameIndex - 600), nameIndex + 1200);
        const docMatch =
          local.match(/"params"\s*:\s*\{[^}]*"id"\s*:\s*"(\d{8,})"/) ||
          local.match(/"doc_id"\s*:\s*"(\d{8,})"/);
        if (!docMatch) continue;
        const score = 250 + anchor.bonus;
        if (!best || score > best.score) {
          best = {
            docId: docMatch[1],
            queryName,
            score,
            reason: 'relay pagination bundle',
          };
        }
      }
    }
    return best;
  }

  const QUERY_NAMES = [
    'ProfileCometLegacyAlbumGridViewPaginationQuery',
    'CometMediaSetDeepPaginationQuery',
    'CometAlbumPhotoGridPaginationQuery',
    'CometPhotoAlbumCollagePaginationQuery',
    'ProfileCometAppCollectionMediaSetPaginatedQuery',
    'ProfileCometAppCollectionPhotosRendererPaginationQuery',
    'ProfileCometCollectionAlbumGridViewPaginationQuery',
    'MediaSetMediaPickerPaginationQuery',
    'CometMediaSetPaginatedMediaSetQuery',
    'CometMediaSetPaginatedPhotosQuery',
  ];

  function normalizePhotoUrl(raw) {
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
    return match ? match[1] : path;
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

  function addPhotoToMap(photosMap, url) {
    if (!isLikelyProfilePhotoUrl(url)) return;
    const key = photoKey(url);
    photosMap.set(key, { url, thumb: url });
  }

  function filterPhotoList(photos) {
    const photosMap = new Map();
    for (const photo of photos || []) {
      addPhotoToMap(photosMap, photo?.url);
    }
    return Array.from(photosMap.values());
  }

  function installGraphqlCapture(queryStore, photoStore) {
    if (window.__fbSearchHelperFetchHooked) {
      if (Array.isArray(window.__fbSearchHelperCapturedQueries)) {
        for (const item of window.__fbSearchHelperCapturedQueries) queryStore.push(item);
      }
      if (Array.isArray(window.__fbSearchHelperCapturedPhotos)) {
        for (const item of window.__fbSearchHelperCapturedPhotos) photoStore.push(item);
      }
      return;
    }
    window.__fbSearchHelperFetchHooked = true;

    function captureRequest(bodyText) {
      if (!bodyText) return;
      try {
        const params = new URLSearchParams(bodyText);
        const docId = params.get('doc_id');
        const queryName = params.get('fb_api_req_friendly_name');
        if (docId && queryName && /Pagination|MediaSet|PhotoAlbum|Collage|Collection/i.test(queryName)) {
          queryStore.push({
            docId,
            queryName,
            variables: params.get('variables'),
          });
        }
      } catch {
        // Ignore capture errors.
      }
    }

    function captureResponse(responseText) {
      if (!responseText) return;
      const page = parseGraphqlResponse(responseText);
      if (page.photos.length > 0) {
        for (const photo of page.photos) photoStore.push(photo);
      }
    }

    const originalFetch = window.fetch.bind(window);
    window.fetch = async function hookedFetch(input, init = {}) {
      const url = typeof input === 'string' ? input : input?.url || '';
      let bodyText = '';
      if (typeof init.body === 'string') bodyText = init.body;
      else if (init.body instanceof URLSearchParams) bodyText = init.body.toString();
      if (url.includes('/api/graphql')) captureRequest(bodyText);

      const response = await originalFetch(input, init);
      if (url.includes('/api/graphql')) {
        response
          .clone()
          .text()
          .then((text) => captureResponse(text))
          .catch(() => {});
      }
      return response;
    };

    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
      this.__fbGraphqlUrl = typeof url === 'string' ? url : String(url);
      return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function send(body) {
      const url = this.__fbGraphqlUrl || '';
      if (url.includes('/api/graphql')) {
        const bodyText = typeof body === 'string' ? body : '';
        captureRequest(bodyText);
        this.addEventListener(
          'load',
          function onLoad() {
            captureResponse(this.responseText);
          },
          { once: true }
        );
      }
      return originalSend.call(this, body);
    };
  }

  function capturedToCandidates(captured) {
    const candidates = [];
    const seen = new Set();
    for (const [index, item] of captured.entries()) {
      const key = `${item.docId}:${item.queryName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        docId: item.docId,
        queryName: item.queryName,
        score: 195 - index,
        reason: 'network capture',
        variablesJson: item.variables,
      });
    }
    return candidates;
  }

  function decodeEscapes(text) {
    return String(text || '')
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

  function extractTokens(html) {
    const decoded = decodeEscapes(html);
    return {
      fbDtsg: firstMatch(decoded, [
        /"DTSGInitialData"\s*,\s*\[\]\s*,\s*\{"token"\s*:\s*"([^"]+)"/,
        /name="fb_dtsg"\s+value="([^"]+)"/,
        /"fb_dtsg"\s*:\s*"([^"]+)"/,
      ]),
      lsd: firstMatch(decoded, [
        /"LSD"\s*,\s*\[\]\s*,\s*\{"token"\s*:\s*"([^"]+)"/,
        /name="lsd"\s+value="([^"]+)"/,
        /"lsd"\s*:\s*"([^"]+)"/,
      ]),
      jazoest: firstMatch(decoded, [/name="jazoest"\s+value="(\d+)"/, /"jazoest"\s*:\s*"(\d+)"/]),
      userId: firstMatch(decoded, [
        /"USER_ID"\s*:\s*"(\d+)"/,
        /"actorID"\s*:\s*"(\d+)"/,
        /"__user"\s*:\s*"(\d+)"/,
      ]),
      asbdId: firstMatch(decoded, [/"async_get_token"\s*:\s*"(\d+)"/, /"asbd_id"\s*:\s*"(\d+)"/]),
    };
  }

  function getAlbumSetId(albumUrl) {
    try {
      return new URL(albumUrl).searchParams.get('set')?.replace(/^a\./, '') || null;
    } catch {
      return null;
    }
  }

  function isMediaSetAlbumUrl(albumUrl) {
    try {
      const url = new URL(albumUrl);
      return url.pathname.includes('/media/set') && url.searchParams.has('set');
    } catch {
      return false;
    }
  }

  function decodeCollectionToken(id) {
    if (!id || id.startsWith('a.')) return id;
    try {
      return atob(id);
    } catch {
      return id;
    }
  }

  function isPfbidCollectionToken(id) {
    return decodeCollectionToken(id).includes('pfbid');
  }

  function isAlbumSetCollectionToken(id, albumSetId) {
    if (!albumSetId || !id) return false;
    if (id === `a.${albumSetId}`) return true;
    const decoded = decodeCollectionToken(id);
    return decoded.includes(`app_collection:${albumSetId}:`) || decoded.includes(`:${albumSetId}:`);
  }

  function extractCollectionIdNearCursor(html, cursor, albumSetId = null) {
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

  function extractCollectionIdFromPaginationBlock(html, albumSetId = null) {
    const decoded = decodeEscapes(html);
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

  function getCollectionIdCandidates(html, albumUrl, cursor = null) {
    const decoded = decodeEscapes(html);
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

    if (albumSetId) {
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
      if (isAlbumSetCollectionToken(id, albumSetId)) add(id, 580);
      else if (isPfbidCollectionToken(id)) add(id, 5);
      else add(id, 40);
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

  function rankDocCandidates(candidates, albumUrl) {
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

  function collectionIdsFromCaptured(capturedQueries) {
    const ids = [];
    for (const item of capturedQueries) {
      if (!item.variables) continue;
      try {
        const parsed = JSON.parse(item.variables);
        const id = parsed.id || parsed.collectionToken || parsed.mediaSetID;
        if (id && !ids.includes(String(id))) ids.push(String(id));
      } catch {
        // Ignore malformed variables.
      }
    }
    return ids;
  }

  function extractCollectionId(html, albumUrl) {
    return getCollectionIdCandidates(html, albumUrl)[0] || null;
  }

  function extractDocIdFromHtml(html, collectionId, albumUrl) {
    const decoded = decodeEscapes(html);
    const albumSetId = getAlbumSetId(albumUrl);
    const isMediaSet = isMediaSetAlbumUrl(albumUrl);
    const candidates = [];

    function add(docId, queryName, score, reason) {
      if (!docId || !/^\d{8,}$/.test(docId)) return;
      candidates.push({ docId, queryName, score, reason });
    }

    if (albumSetId) {
      const mediaSetPatterns = [
        new RegExp(
          `"mediaSetID"\\s*:\\s*"${albumSetId}"[\\s\\S]{0,5000}?"doc_id"\\s*:\\s*"(\\d{8,})"`,
          'gi'
        ),
        new RegExp(`set=a\\.${albumSetId}[\\s\\S]{0,5000}?"doc_id"\\s*:\\s*"(\\d{8,})"`, 'gi'),
      ];
      for (const pattern of mediaSetPatterns) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(decoded)) !== null) {
          add(match[1], 'CometMediaSetDeepPaginationQuery', 185, 'near mediaSetID');
        }
      }
    }

    for (const queryName of QUERY_NAMES) {
      const escaped = queryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let match;

      const regexes = [
        new RegExp(`"name"\\s*:\\s*"${escaped}"[\\s\\S]{0,1200}?"doc_id"\\s*:\\s*"(\\d{8,})"`, 'gi'),
        new RegExp(`"doc_id"\\s*:\\s*"(\\d{8,})"[\\s\\S]{0,1200}?"name"\\s*:\\s*"${escaped}"`, 'gi'),
        new RegExp(`"params"\\s*:\\s*\\{[^}]*"id"\\s*:\\s*"(\\d{8,})"[^}]*\\}[\\s\\S]{0,800}?"name"\\s*:\\s*"${escaped}"`, 'gi'),
        new RegExp(`"${escaped}"[\\s\\S]{0,500}?(\\d{13,17})`, 'gi'),
      ];

      for (const regex of regexes) {
        regex.lastIndex = 0;
        while ((match = regex.exec(decoded)) !== null) {
          add(
            match[1],
            queryName,
            isMediaSet && /CometMediaSet/i.test(queryName) ? 170 : 120,
            'query window'
          );
        }
      }

      const loosePattern = new RegExp(`${escaped}[^\\d]{0,160}(\\d{13,17})`, 'gi');
      loosePattern.lastIndex = 0;
      while ((match = loosePattern.exec(decoded)) !== null) {
        add(
          match[1],
          queryName,
          isMediaSet && /CometMediaSet/i.test(queryName) ? 165 : 115,
          'bundle loose'
        );
      }
    }

    if (collectionId) {
      const anchor = decoded.indexOf(collectionId);
      if (anchor !== -1) {
        const windowText = decoded.slice(Math.max(0, anchor - 8000), anchor + 8000);
        for (const match of windowText.matchAll(/"params"\s*:\s*\{[^}]*"id"\s*:\s*"(\d{8,})"/g)) {
          add(match[1], null, 150, 'params near collection');
        }
        for (const match of windowText.matchAll(/"doc_id"\s*:\s*"(\d{8,})"/g)) {
          add(match[1], null, 140, 'doc_id near collection');
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates;
  }

  function extractDocIdFromRequire(albumUrl) {
    if (typeof require !== 'function') return [];

    const found = [];
    for (const queryName of QUERY_NAMES) {
      const moduleNames = [queryName, `${queryName}.graphql`, `${queryName}_graphql`];
      for (const moduleName of moduleNames) {
        try {
          const mod = require(moduleName);
          const targets = [mod, mod?.default].filter(Boolean);
          for (const target of targets) {
            const docId =
              target?.params?.id ||
              target?.operation?.params?.id ||
              target?.metadata?.refetch?.operation?.params?.id ||
              target?.getQueryID?.();
            if (docId) {
              found.push({
                docId: String(docId),
                queryName,
                score: 280,
                reason: `require(${moduleName})`,
              });
            }
          }
        } catch {
          // Module not loaded.
        }
      }
    }
    return found;
  }

  function extractDocIdFromWebpack(albumUrl) {
    const isMediaSet = isMediaSetAlbumUrl(albumUrl);
    const req = typeof __webpack_require__ !== 'undefined' ? __webpack_require__ : null;
    const cache = req?.c || req?.cache;
    if (!cache) return [];

    const found = [];
    for (const modId of Object.keys(cache)) {
      const exp = cache[modId]?.exports;
      const targets = [exp, exp?.default].filter(Boolean);
      for (const target of targets) {
        if (!target || typeof target !== 'object') continue;
        const name =
          target?.operation?.name ||
          target?.name ||
          target?.params?.name ||
          target?.metadata?.refetch?.operation?.name;
        if (!name || !/Pagination|MediaSet|PhotoAlbum/i.test(name)) continue;
        const docId =
          target?.operation?.params?.id ||
          target?.params?.id ||
          target?.metadata?.refetch?.operation?.params?.id;
        if (docId) {
          found.push({
            docId: String(docId),
            queryName: name,
            score: 180,
            reason: 'webpack module',
          });
        }
      }
    }
    return found;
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
    if (typeof node.has_next_page === 'boolean' && ('end_cursor' in node || 'start_cursor' in node)) {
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

  function parseGraphqlResponse(text) {
    const cleaned = text.replace(/^for\s*\(;;\);\s*/u, '').trim();
    let payload;
    try {
      payload = JSON.parse(cleaned);
    } catch {
      return {
        photos: [],
        pageInfo: { has_next_page: false, end_cursor: null },
        errors: [],
      };
    }

    const photoUrls = collectPhotoUrls(payload);
    const pageInfo = findPageInfo(payload) || { has_next_page: false, end_cursor: null };
    const photos = filterPhotoList(Array.from(photoUrls).map((url) => ({ url, thumb: url })));
    return {
      photos,
      pageInfo,
      errors: Array.isArray(payload?.errors) ? payload.errors : [],
    };
  }

  function mergePhotos(existing, incoming, extra = []) {
    const photosMap = new Map();
    for (const photo of existing) addPhotoToMap(photosMap, photo.url);
    for (const photo of incoming) addPhotoToMap(photosMap, photo.url);
    for (const photo of extra) addPhotoToMap(photosMap, photo.url);
    return Array.from(photosMap.values());
  }

  function getScrollContainer() {
    const main = document.querySelector('[role="main"]');
    if (main && main.scrollHeight > main.clientHeight + 40) return main;
    return document.scrollingElement || document.documentElement || document.body;
  }

  async function fetchGraphqlPage({
    tokens,
    docId,
    queryName,
    collectionId,
    albumUrl,
    cursor,
    variablesJson,
    variables,
  }) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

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

    let payloadVariables =
      variables ||
      buildPaginationVariableSets(collectionId, cursor, PAGE_SIZE, albumUrl)[0];
    if (variablesJson) {
      try {
        payloadVariables = { ...payloadVariables, ...JSON.parse(variablesJson) };
        payloadVariables.cursor = cursor || payloadVariables.cursor || null;
      } catch {
        // Use default variables.
      }
    }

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

  function collectDomPhotos() {
    const photosMap = new Map();
    const root = document.querySelector('[role="main"]') || document.body;

    for (const link of root.querySelectorAll('a[href*="/photo/"]')) {
      if (link.closest('[role="banner"], [role="navigation"], header, nav')) continue;

      const href = link.getAttribute('href') || link.href || '';
      if (!/\/photo(?:\.php)?\/?\?/i.test(href) && !href.includes('/photo/')) continue;

      const img = link.querySelector('img');
      if (!img) continue;

      const src = normalizePhotoUrl(img.currentSrc || img.src);
      if (!src) continue;

      const width = img.naturalWidth || img.width || 0;
      const height = img.naturalHeight || img.height || 0;
      if (width > 0 && height > 0 && Math.min(width, height) < 80) continue;

      addPhotoToMap(photosMap, src);
    }

    return Array.from(photosMap.values());
  }

  async function scrollCollectPhotos(maxPhotos, steps, deadlineAt) {
    let photos = collectDomPhotos();
    let stableRounds = 0;
    const maxScrolls = MAX_DOM_SCROLL_ROUNDS;
    const container = getScrollContainer();

    function clickLoadMore() {
      const selectors = ['[role="button"]', 'div[tabindex="0"]'];
      for (const selector of selectors) {
        for (const node of document.querySelectorAll(selector)) {
          const text = (node.textContent || '').toLowerCase();
          if (
            /see more|more photos|load more|lihat lainnya|foto lainnya|tampilkan/i.test(text) &&
            text.length < 80
          ) {
            node.click();
            return true;
          }
        }
      }
      return false;
    }

    for (let i = 0; i < maxScrolls && photos.length < maxPhotos; i += 1) {
      if (Date.now() >= deadlineAt) {
        steps.push('dom scroll stopped: deadline reached');
        break;
      }

      const links = Array.from(
        (document.querySelector('[role="main"]') || document.body).querySelectorAll('a[href*="/photo/"]')
      );
      const lastLink = links[links.length - 1];
      if (lastLink) lastLink.scrollIntoView({ block: 'end', behavior: 'instant' });

      if (container === document.body || container === document.documentElement) {
        window.scrollTo(0, document.body.scrollHeight);
      } else {
        container.scrollTop = Math.min(
          container.scrollTop + Math.max(container.clientHeight, 700),
          container.scrollHeight
        );
      }

      if (i % 3 === 2) clickLoadMore();

      await new Promise((resolve) => setTimeout(resolve, 400));
      const next = collectDomPhotos();
      if (next.length <= photos.length) {
        stableRounds += 1;
      } else {
        stableRounds = 0;
        photos = next;
      }
      if (stableRounds >= 4) break;
    }

    steps.push(`dom scroll collected ${photos.length} photo(s)`);
    return photos.slice(0, maxPhotos);
  }

  async function paginateFromCapturedQueries({
    capturedQueries,
    tokens,
    albumUrl,
    collectionId,
    initialCursor,
    maxPhotos,
    maxPages: pageLimit,
    photos,
    deadlineAt,
    steps,
  }) {
    for (const capture of capturedQueries.slice().reverse()) {
      if (Date.now() >= deadlineAt) break;
      if (!capture.docId || !capture.queryName || !capture.variables) continue;

      let variables;
      try {
        variables = JSON.parse(capture.variables);
      } catch {
        continue;
      }

      steps.push(
        `page replay capture docId=${capture.docId} query=${capture.queryName}`
      );

      let attemptPhotos = photos;
      let cursor = initialCursor;
      let hasNextPage = true;
      let pagesFetched = 0;

      while (hasNextPage && attemptPhotos.length < maxPhotos && pagesFetched < pageLimit) {
        if (Date.now() >= deadlineAt) break;

        let responseText;
        try {
          responseText = await fetchGraphqlPage({
            tokens,
            docId: capture.docId,
            queryName: capture.queryName,
            collectionId,
            albumUrl,
            cursor,
            variables: { ...variables, cursor: cursor || variables.cursor || null },
          });
        } catch (error) {
          steps.push(`page replay failed: ${error.message}`);
          break;
        }

        const page = parseGraphqlResponse(responseText);
        pagesFetched += 1;
        if (page.photos.length === 0) break;

        attemptPhotos = mergePhotos(attemptPhotos, page.photos).slice(0, maxPhotos);
        cursor = page.pageInfo?.end_cursor || null;
        hasNextPage = Boolean(page.pageInfo?.has_next_page && cursor);
        steps.push(
          `page replay page ${pagesFetched}: +${page.photos.length}, total=${attemptPhotos.length}`
        );
        if (!hasNextPage) break;
      }

      if (attemptPhotos.length > photos.length) {
        return {
          photos: attemptPhotos,
          pagination: {
            pagesFetched,
            hasNextPage,
            endCursor: cursor,
            docId: capture.docId,
            queryName: capture.queryName,
            collectionId,
            source: 'network-replay',
          },
        };
      }
    }
    return null;
  }

  async function paginateWithDocCandidate({
    docCandidate,
    collectionId,
    tokens,
    albumUrl,
    initialCursor,
    maxPhotos,
    maxPages: pageLimit,
    photos,
    deadlineAt,
    steps,
  }) {
    const queryNames = getQueryNamesForDocCandidate(docCandidate, albumUrl);
    let docRejected = false;

    for (const queryName of queryNames) {
      if (docRejected || Date.now() >= deadlineAt) break;

      const variableSets = buildVariableSetsForQuery(
        queryName,
        collectionId,
        initialCursor,
        PAGE_SIZE,
        albumUrl
      );

      for (const [variableIndex, variables] of variableSets.entries()) {
        if (Date.now() >= deadlineAt) break;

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

        let attemptPhotos = photos;
        let cursor = initialCursor;
        let hasNextPage = true;
        let pagesFetched = 0;

        steps.push(
          `page try docId=${docCandidate.docId} query=${queryName || 'unknown'} vars=${variableIndex} (${docCandidate.reason})`
        );

        while (hasNextPage && attemptPhotos.length < maxPhotos && pagesFetched < pageLimit) {
          if (Date.now() >= deadlineAt) break;

          let responseText;
          try {
            responseText = await fetchGraphqlPage({
              tokens,
              docId: docCandidate.docId,
              queryName,
              collectionId,
              albumUrl,
              cursor,
              variables: { ...requestVariables, cursor: cursor || requestVariables.cursor || null },
            });
          } catch (error) {
            steps.push(`page graphql failed: ${error.message}`);
            break;
          }

          const page = parseGraphqlResponse(responseText);
          pagesFetched += 1;

          if (page.photos.length === 0) {
            const errorHint = page.errors?.[0]?.message || page.errors?.[0]?.summary || '';
            steps.push(
              `page graphql page ${pagesFetched}: 0 photos${errorHint ? ` (${String(errorHint).slice(0, 80)})` : ''}`
            );
            if (/missing_required_variable_value/i.test(errorHint || '')) {
              docRejected = true;
            }
            break;
          }

          attemptPhotos = mergePhotos(attemptPhotos, page.photos).slice(0, maxPhotos);
          cursor = page.pageInfo?.end_cursor || null;
          hasNextPage = Boolean(page.pageInfo?.has_next_page && cursor);
          steps.push(
            `page graphql page ${pagesFetched}: +${page.photos.length}, total=${attemptPhotos.length}, hasNext=${hasNextPage}`
          );

          if (!hasNextPage) break;
        }

        if (attemptPhotos.length > photos.length) {
          return {
            photos: attemptPhotos,
            pagination: {
              pagesFetched,
              hasNextPage,
              endCursor: cursor,
              docId: docCandidate.docId,
              queryName,
              collectionId,
              source: 'page-graphql',
            },
          };
        }
      }
    }

    return null;
  }

  window.__fbSearchHelperPaginateAlbum = async function paginateAlbum(options) {
    const {
      albumUrl = location.href,
      initialPhotos = [],
      initialCursor = null,
      maxPhotos = 200,
      maxPages = MAX_PAGES,
      prefetchedHtml = '',
      docCandidates: prefetchedDocCandidates = [],
    } = options || {};

    const steps = [];
    const deadlineAt = Date.now() + DEADLINE_MS;
    const capturedQueries = [];
    const capturedPhotos = [];
    installGraphqlCapture(capturedQueries, capturedPhotos);

    const liveHtml = document.documentElement.innerHTML;
    const combinedHtml = `${liveHtml}\n${prefetchedHtml || ''}`;
    const html = combinedHtml;
    const tokens = extractTokens(liveHtml);
    const collectionCandidates = [
      ...collectionIdsFromCaptured(capturedQueries),
      ...getCollectionIdCandidates(html, albumUrl, initialCursor),
    ];
    const uniqueCollectionIds = [];
    const seenCollections = new Set();
    for (const id of collectionCandidates) {
      if (!id || seenCollections.has(id)) continue;
      seenCollections.add(id);
      uniqueCollectionIds.push(id);
    }

    let photos = filterPhotoList(initialPhotos);

    const hasLegacyPrefetch =
      Boolean(initialCursor) &&
      prefetchedDocCandidates.some((candidate) =>
        /ProfileCometLegacyAlbumGridViewPaginationQuery/i.test(candidate.queryName || '')
      );

    if (hasLegacyPrefetch) {
      steps.push('skipped dom scroll warm-up (legacy graphql prefetch ready)');
    } else {
      await scrollCollectPhotos(maxPhotos, steps, deadlineAt);
    }

    photos = mergePhotos(photos, collectDomPhotos(), capturedPhotos).slice(0, maxPhotos);
    steps.push(
      `after warm scroll: ${photos.length} photo(s), networkCaptures=${capturedQueries.length}, capturedPhotos=${capturedPhotos.length}`
    );

    if (!tokens.fbDtsg || !tokens.lsd || uniqueCollectionIds.length === 0) {
      steps.push(
        `page context missing tokens/collection: dtsg=${Boolean(tokens.fbDtsg)} lsd=${Boolean(tokens.lsd)} collections=${uniqueCollectionIds.length}`
      );
      return {
        photos,
        pagination: { pagesFetched: 0, hasNextPage: photos.length >= maxPhotos, source: 'dom-scroll' },
        steps,
      };
    }

    const relayBundle = extractRelayPaginationBundle(
      combinedHtml,
      albumUrl,
      initialCursor,
      uniqueCollectionIds[0]
    );

    let docCandidates = rankDocCandidates(
      expandDocCandidatesForAlbum([
        ...(relayBundle ? [relayBundle] : []),
        ...prefetchedDocCandidates,
        ...capturedToCandidates(capturedQueries),
        ...extractDocIdFromRequire(albumUrl),
        ...extractDocIdFromWebpack(albumUrl),
        ...extractDocIdFromHtml(combinedHtml, uniqueCollectionIds[0], albumUrl),
      ]),
      albumUrl
    );

    const uniqueDocs = [];
    const seen = new Set();
    for (const candidate of docCandidates.sort((a, b) => b.score - a.score)) {
      const key = `${candidate.docId}:${candidate.queryName || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueDocs.push(candidate);
    }

    steps.push(
      `page context docCandidates=${uniqueDocs.length}, prefetched=${prefetchedDocCandidates.length}, topDocId=${uniqueDocs[0]?.docId || 'none'}, topQuery=${uniqueDocs[0]?.queryName || 'unknown'}, topCollection=${uniqueCollectionIds[0]?.slice(0, 40) || 'none'}, topCollectionDecoded=${decodeCollectionToken(uniqueCollectionIds[0] || '').slice(0, 48)}, collections=${uniqueCollectionIds.length}, networkCaptures=${capturedQueries.length}`
    );

    if (uniqueDocs.length === 0) {
      return {
        photos,
        pagination: { pagesFetched: 0, hasNextPage: photos.length >= maxPhotos, source: 'dom-scroll' },
        steps,
      };
    }

    const baselineCount = photos.length;
    const collectionId = uniqueCollectionIds[0];

    if (capturedQueries.length > 0) {
      const replayResult = await paginateFromCapturedQueries({
        capturedQueries,
        tokens,
        albumUrl,
        collectionId,
        initialCursor,
        maxPhotos,
        maxPages,
        photos,
        deadlineAt,
        steps,
      });
      if (replayResult?.photos?.length > baselineCount) {
        return { ...replayResult, steps };
      }
    }

    for (const docCandidate of uniqueDocs.slice(0, 4)) {
      if (Date.now() >= deadlineAt) {
        steps.push('page graphql stopped: deadline reached');
        break;
      }

      const result = await paginateWithDocCandidate({
        docCandidate,
        collectionId,
        tokens,
        albumUrl,
        initialCursor,
        maxPhotos,
        maxPages,
        photos,
        deadlineAt,
        steps,
      });

      if (result?.photos?.length > baselineCount) {
        return { ...result, steps };
      }
    }

    photos = mergePhotos(photos, collectDomPhotos(), capturedPhotos).slice(0, maxPhotos);
    return {
      photos,
      pagination: {
        pagesFetched: 0,
        hasNextPage: photos.length >= maxPhotos,
        source: 'dom-scroll-fallback',
      },
      steps,
    };
  };
})();
