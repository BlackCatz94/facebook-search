(function () {
  const RESOLVER_FLAG = 'fbSearchHelperResolver';
  const MAX_ATTEMPTS = 5;
  const RETRY_DELAY_MS = 1500;

  let attempts = 0;
  let finished = false;

  function shouldRunResolver() {
    if (!window.location.search.includes(`${RESOLVER_FLAG}=1`)) return false;
    try {
      if (window.top !== window.self) return true;
    } catch {
      return true;
    }
    return window.top === window.self;
  }

  function isProfileAlbumHref(href) {
    if (!href) return false;
    return /\/media\/set\/\?set=a\.\d+.*type=3/i.test(href);
  }

  function findAlbumUrlInDom() {
    const links = document.querySelectorAll('a[href]');
    for (const link of links) {
      const href = link.href || link.getAttribute('href');
      const text = (link.textContent || '').trim().toLowerCase();
      if (
        isProfileAlbumHref(href) &&
        (text.includes('foto profil') ||
          text.includes('profile pictures') ||
          text.includes('profile photos'))
      ) {
        return new URL(href, location.origin).href;
      }
    }

    for (const link of links) {
      const href = link.href || link.getAttribute('href');
      if (isProfileAlbumHref(href)) {
        return new URL(href, location.origin).href;
      }
    }

    return null;
  }

  function findAlbumUrlInScripts() {
    const html = document.documentElement.innerHTML;
    const match = html.match(/\/media\/set\/\?set=a\.(\d+)(?:[^"'\\]*?)&type=3/i);
    if (match) {
      return `https://www.facebook.com/media/set/?set=a.${match[1]}&type=3`;
    }
    return null;
  }

  function findProfilePhotosTabLink() {
    const labels = ['foto profil', 'profile pictures', 'profile photos'];
    const links = document.querySelectorAll('a[href]');

    for (const link of links) {
      const text = (link.textContent || '').trim().toLowerCase();
      if (labels.some((label) => text.includes(label))) {
        if (isProfileAlbumHref(link.href)) return link.href;
      }
    }

    return null;
  }

  function getResolverRequestId() {
    try {
      const value = new URLSearchParams(window.location.search).get('fbSearchHelperRequestId');
      if (!value) return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function getProfileUrlFromPage() {
    try {
      const url = new URL(location.href);
      url.searchParams.delete('fbSearchHelperResolver');
      url.searchParams.delete('fbSearchHelperRequestId');
      return url.href;
    } catch {
      return location.href.split('?')[0];
    }
  }

  function reportAlbumUrl(albumUrl) {
    if (!albumUrl || finished) return;
    finished = true;

    chrome.runtime.sendMessage({
      type: 'ALBUM_FOUND',
      albumUrl,
      profileUrl: getProfileUrlFromPage(),
      requestId: getResolverRequestId(),
    });
  }

  function reportFailure() {
    if (finished) return;
    finished = true;

    chrome.runtime.sendMessage({
      type: 'RESOLVE_FAILED',
      error: 'Could not find profile photos album for this profile.',
      profileUrl: getProfileUrlFromPage(),
      requestId: getResolverRequestId(),
    });
  }

  function tryResolve() {
    if (finished) return;

    attempts += 1;

    const direct =
      findAlbumUrlInDom() ||
      findProfilePhotosTabLink() ||
      findAlbumUrlInScripts();

    if (direct) {
      reportAlbumUrl(direct);
      return;
    }

    const photosTab = Array.from(document.querySelectorAll('a[href]')).find((link) => {
      const href = link.getAttribute('href') || '';
      return /\/photos/i.test(href) && !/\/photo\.php/i.test(href);
    });

    if (photosTab && !sessionStorage.getItem('fbSearchHelperPhotosClicked')) {
      sessionStorage.setItem('fbSearchHelperPhotosClicked', '1');
      photosTab.click();
      window.setTimeout(tryResolve, RETRY_DELAY_MS);
      return;
    }

    if (attempts < MAX_ATTEMPTS) {
      window.setTimeout(tryResolve, RETRY_DELAY_MS);
      return;
    }

    reportFailure();
  }

  if (shouldRunResolver()) {
    sessionStorage.removeItem('fbSearchHelperPhotosClicked');

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', tryResolve);
    } else {
      tryResolve();
    }

    window.setTimeout(tryResolve, 2500);
  }
})();
