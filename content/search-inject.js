(function () {
  const PROCESSED_ATTR = 'data-fb-search-helper';
  const BUTTON_CLASS = 'fb-search-helper-btn';
  const DEBOUNCE_MS = 300;

  const EXCLUDED_PATH_PREFIXES = [
    '/search/',
    '/groups/',
    '/pages/',
    '/events/',
    '/watch/',
    '/marketplace/',
    '/gaming/',
    '/photo',
    '/media/',
    '/share/',
    '/hashtag/',
    '/reel',
    '/reels/',
    '/stories/',
    '/messages/',
    '/notifications/',
  ];

  const BLOCKED_SINGLE_SEGMENTS = new Set([
    'home',
    'login',
    'help',
    'search',
    'reel',
    'reels',
    'watch',
    'gaming',
    'marketplace',
    'groups',
    'pages',
    'events',
    'stories',
    'messages',
    'notifications',
    'friends',
    'bookmarks',
    'settings',
  ]);

  let debounceTimer = null;
  let lastHref = location.href;

  document.documentElement.setAttribute('data-fb-search-helper-loaded', '1');

  function isPeopleSearchPage() {
    if (location.pathname.startsWith('/search/people')) return true;
    if (
      location.pathname.startsWith('/search/results') &&
      new URLSearchParams(location.search).get('filters') === 'people'
    ) {
      return true;
    }
    return false;
  }

  function isProfileHref(href) {
    if (!href) return false;

    try {
      const url = new URL(href, location.origin);
      if (!url.hostname.includes('facebook.com')) return false;

      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (EXCLUDED_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))) {
        return false;
      }

      if (path === '/profile.php' && url.searchParams.has('id')) return true;
      if (/^\/people\/[^/]+\/\d+\/?$/.test(path)) return true;

      const segments = path.split('/').filter(Boolean);
      if (segments.length === 1 && !BLOCKED_SINGLE_SEGMENTS.has(segments[0])) {
        return segments[0].includes('.') || segments[0].length > 3;
      }

      return false;
    } catch {
      return false;
    }
  }

  function normalizeProfileUrl(href) {
    const url = new URL(href, location.origin);
    url.hash = '';
    ['__cft__', '__tn__', 'ref', 'fref', 's'].forEach((param) => url.searchParams.delete(param));
    return url.href;
  }

  function getCardName(card) {
    const nameSpan = card.querySelector('span[dir="auto"]');
    return nameSpan?.textContent?.trim() || '';
  }

  function scoreProfileLink(link, card) {
    const href = link.getAttribute('href');
    if (!isProfileHref(href)) return -1;

    let score = 0;
    const url = new URL(href, location.origin);
    const cardName = getCardName(card).toLowerCase();
    const linkText = (link.textContent || '').trim().toLowerCase();
    const ariaLabel = (link.getAttribute('aria-label') || '').trim().toLowerCase();

    if (url.pathname === '/profile.php' && url.searchParams.has('id')) score += 120;
    if (/^\/people\//.test(url.pathname)) score += 100;

    const segment = url.pathname.split('/').filter(Boolean)[0] || '';
    if (segment.includes('.')) score += 80;

    if (cardName && (linkText === cardName || ariaLabel === cardName)) score += 300;
    else if (cardName && (linkText.includes(cardName) || ariaLabel.includes(cardName))) score += 150;

    if (link.querySelector('image, img, svg')) score += 40;
    if (link.closest('[role="link"]')) score += 10;

    if (linkText.length <= 2) score -= 50;
    if (/reel|watch|marketplace|gaming/i.test(href)) score -= 200;

    return score;
  }

  function findProfileLink(card) {
    const links = Array.from(card.querySelectorAll('a[href]'));
    let best = null;
    let bestScore = -1;

    for (const link of links) {
      const score = scoreProfileLink(link, card);
      if (score > bestScore) {
        bestScore = score;
        best = link;
      }
    }

    return bestScore > 0 ? best : null;
  }

  function extractDisplayName(card, profileLink) {
    const cardName = getCardName(card);
    if (cardName) return cardName;

    const ariaLabel = profileLink.getAttribute('aria-label');
    if (ariaLabel) return ariaLabel.trim();

    return profileLink.textContent.trim() || 'Profile';
  }

  function extractPreviewAvatar(card, profileLink) {
    const img =
      profileLink.querySelector('img') ||
      card.querySelector('a[href] img') ||
      card.querySelector('image') ||
      card.querySelector('img');

    if (img?.src) return img.src;

    const svgImage = profileLink.querySelector('image');
    if (svgImage) {
      const href =
        svgImage.getAttribute('xlink:href') ||
        svgImage.getAttribute('href') ||
        svgImage.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (href) return href;
    }

    return null;
  }

  function isFriendActionButton(node) {
    const text = (node.textContent || '').toLowerCase();
    return (
      text.includes('teman') ||
      text.includes('friend') ||
      text.includes('add') ||
      text.includes('follow') ||
      text.includes('ikuti')
    );
  }

  function getCardButtons(card) {
    return Array.from(
      card.querySelectorAll('[role="button"], button, a[role="button"]')
    ).filter((node) => !node.classList.contains(BUTTON_CLASS));
  }

  function findFriendActionContainer(card) {
    for (const button of getCardButtons(card)) {
      if (!isFriendActionButton(button)) continue;

      const rect = button.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 20) continue;

      return button.parentElement || button;
    }

    return null;
  }

  function findWideActionContainer(card) {
    let best = null;
    let bestWidth = 0;

    for (const button of getCardButtons(card)) {
      const rect = button.getBoundingClientRect();
      if (rect.width < 60 || rect.height < 24) continue;

      if (rect.width > bestWidth) {
        bestWidth = rect.width;
        best = button.parentElement || button;
      }
    }

    return best;
  }

  function findCardActionFallback(card) {
    const profileLink = findProfileLink(card);
    if (!profileLink) return card;

    let node = profileLink.parentElement;
    for (let depth = 0; depth < 8 && node && node !== card; depth += 1) {
      if (node.querySelector('[role="button"], button, a[role="button"]')) {
        return node;
      }
      node = node.parentElement;
    }

    return card;
  }

  function findActionContainer(card) {
    return (
      findFriendActionContainer(card) ||
      findWideActionContainer(card) ||
      findCardActionFallback(card)
    );
  }

  function findCardContainer(link) {
    let node = link;

    for (let depth = 0; depth < 14 && node; depth += 1) {
      if (node.getAttribute?.('role') === 'article') {
        return node;
      }
      node = node.parentElement;
    }

    node = link;
    for (let depth = 0; depth < 14 && node; depth += 1) {
      if (node.contains(link) && getCardButtons(node).length > 0) {
        return node;
      }
      node = node.parentElement;
    }

    return link.closest('li, div') || link.parentElement;
  }

  function injectButton(card) {
    if (card.querySelector(`.${BUTTON_CLASS}`)) {
      card.setAttribute(PROCESSED_ATTR, '1');
      return;
    }

    const profileLink = findProfileLink(card);
    if (!profileLink) return;

    const actionContainer = findActionContainer(card);
    if (!actionContainer) return;

    const profileUrl = normalizeProfileUrl(profileLink.href);
    const displayName = extractDisplayName(card, profileLink);
    const previewAvatar = extractPreviewAvatar(card, profileLink);
    const friendContainer = findFriendActionContainer(card);

    const wrapper = document.createElement('div');
    wrapper.className = 'fb-search-helper-wrap';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = BUTTON_CLASS;
    button.textContent = 'Show photo profiles';
    button.title = 'Show profile photo history in side panel';

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      chrome.runtime.sendMessage(
        {
          type: 'OPEN_PROFILE_PHOTOS',
          profileUrl,
          displayName,
          previewAvatar,
        },
        () => {
          if (chrome.runtime.lastError) {
            console.warn('[FB Search Helper]', chrome.runtime.lastError.message);
          }
        }
      );
    });

    wrapper.appendChild(button);

    if (friendContainer) {
      friendContainer.insertBefore(wrapper, friendContainer.firstChild);
    } else {
      actionContainer.appendChild(wrapper);
    }

    card.setAttribute(PROCESSED_ATTR, '1');
  }

  function findResultCards() {
    const candidates = new Map();

    document.querySelectorAll('a[href]').forEach((link) => {
      if (!isProfileHref(link.getAttribute('href'))) return;

      const card = findCardContainer(link);
      if (!card) return;

      const profileLink = findProfileLink(card);
      if (!profileLink) return;

      const profileKey = normalizeProfileUrl(profileLink.href);
      if (!candidates.has(profileKey)) {
        candidates.set(profileKey, card);
      }
    });

    return Array.from(candidates.values());
  }

  function scanAndInject() {
    if (!isPeopleSearchPage()) return;
    findResultCards().forEach(injectButton);
  }

  function scheduleScan() {
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(scanAndInject, DEBOUNCE_MS);
  }

  function injectStyles() {
    if (document.getElementById('fb-search-helper-styles')) return;

    const style = document.createElement('style');
    style.id = 'fb-search-helper-styles';
    style.textContent = `
      .fb-search-helper-wrap {
        box-sizing: border-box;
        width: 100%;
        display: flex;
        justify-content: center;
        margin: 0 0 8px;
        padding: 0 0 4px;
      }
      .${BUTTON_CLASS} {
        display: flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        width: 100%;
        max-width: 100%;
        margin: 0;
        padding: 0 12px;
        height: 36px;
        border-radius: 6px;
        border: 1px solid #3e4042;
        background: #3a3b3c;
        color: #e4e6eb;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .${BUTTON_CLASS}:hover {
        background: #4e4f50;
      }
    `;
    document.documentElement.appendChild(style);
  }

  function hookSpaNavigation() {
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;

    history.pushState = function (...args) {
      originalPushState.apply(this, args);
      scheduleScan();
    };

    history.replaceState = function (...args) {
      originalReplaceState.apply(this, args);
      scheduleScan();
    };

    window.addEventListener('popstate', scheduleScan);

    window.setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        scheduleScan();
      }
    }, 1000);
  }

  injectStyles();
  hookSpaNavigation();
  scanAndInject();

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
