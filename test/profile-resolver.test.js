import {
  getPhotosAlbumsPageUrl,
  getPhotosAlbumsPageUrls,
  getProfilePath,
  normalizeProfileUrl,
  shouldTryHtmlGraphqlFallback,
  shouldTryProfilePhotosFallback,
  tabGraphqlPaginationSucceeded,
} from '../lib/profile-resolver.js';
import assert from 'node:assert';

assert.strictEqual(
  getPhotosAlbumsPageUrl('https://www.facebook.com/profile.php?id=100009532327176'),
  'https://www.facebook.com/profile.php?id=100009532327176&sk=photos_albums'
);

assert.deepStrictEqual(
  getPhotosAlbumsPageUrls('https://www.facebook.com/jason.luna.1004'),
  [
    'https://www.facebook.com/jason.luna.1004/photos_albums',
    'https://www.facebook.com/jason.luna.1004/photos',
  ]
);

assert.strictEqual(getProfilePath('https://www.facebook.com/reel/?s=tab'), null);

const tabSuccess = { source: 'page-graphql', pagesFetched: 2, hasNextPage: false, endCursor: 'cursor' };
assert.equal(tabGraphqlPaginationSucceeded(tabSuccess), true);
assert.equal(
  shouldTryHtmlGraphqlFallback({
    photosCount: 24,
    pagination: { hasNextPage: false, endCursor: 'cursor' },
    tabPagination: tabSuccess,
  }),
  false
);
assert.equal(
  shouldTryProfilePhotosFallback({
    photosCount: 24,
    pagination: { hasNextPage: false, endCursor: 'cursor' },
    tabPagination: tabSuccess,
  }),
  false
);
assert.equal(
  shouldTryHtmlGraphqlFallback({
    photosCount: 9,
    pagination: { hasNextPage: true, endCursor: 'cursor' },
    tabPagination: null,
  }),
  true
);

console.log('profile-resolver tests passed');
