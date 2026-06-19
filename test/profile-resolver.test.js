import {
  getPhotosAlbumsPageUrl,
  getPhotosAlbumsPageUrls,
  getProfilePath,
  normalizeProfileUrl,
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

console.log('profile-resolver tests passed');
