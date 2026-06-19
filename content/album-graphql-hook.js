(function () {
  if (window.__fbSearchHelperFetchHooked) return;
  window.__fbSearchHelperFetchHooked = true;
  window.__fbSearchHelperCapturedQueries = window.__fbSearchHelperCapturedQueries || [];
  window.__fbSearchHelperCapturedPhotos = window.__fbSearchHelperCapturedPhotos || [];

  const queryStore = window.__fbSearchHelperCapturedQueries;
  const photoStore = window.__fbSearchHelperCapturedPhotos;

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
    if (!responseText || typeof responseText !== 'string') return;
    const cleaned = responseText.replace(/^for\s*\(;;\);\s*/u, '').trim();
    let payload;
    try {
      payload = JSON.parse(cleaned);
    } catch {
      return;
    }

    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (node.__typename === 'Photo' || node.__isMedia === 'Photo') {
        const uri =
          node.viewer_image?.uri ||
          node.photo_image?.uri ||
          node.image?.uri ||
          node.uri;
        if (uri && typeof uri === 'string' && uri.includes('fbcdn.net')) {
          photoStore.push({ url: uri, thumb: uri });
        }
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      for (const value of Object.values(node)) walk(value);
    }

    walk(payload);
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
})();
