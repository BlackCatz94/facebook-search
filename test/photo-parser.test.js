import {
  parsePhotosFromHtml,
  extractProfilePictureAlbumFromAlbumsPage,
  extractEmbeddedProfilePhotos,
  isProfilePicturesAlbumHtml,
  isProfilePhotosPageUrl,
  extractAlbumPaginationHints,
  mergePhotoLists,
  filterPhotos,
} from '../lib/photo-parser.js';
import assert from 'node:assert';

const sampleAlbumsPageHtml = `
<html><body>
<a href="/media/set/?set=a.1493670997552804&amp;type=3">Foto Profil</a>
<script>
{"name":"Foto Sampul","id":"111"}
{"name":"Foto Profil","id":"1493670997552804","url":"\\/media\\/set\\/?set=a.1493670997552804&type=3"}
</script>
</body></html>
`;

const sampleAlbumHtml = `
<html><body>
<h1>Foto Profil</h1>
<script>
{"__typename":"Photo","photo_image":{"uri":"https:\\/\\/scontent.xx.fbcdn.net\\/v\\/t1.0-9\\/111_222.jpg?w=200&h=200"}}
{"__typename":"Photo","photo_image":{"uri":"https:\\/\\/scontent.xx.fbcdn.net\\/v\\/t1.0-9\\/111_333.jpg?w=400&h=400"}}
</script>
</body></html>
`;

assert.ok(isProfilePicturesAlbumHtml(sampleAlbumHtml), 'expected profile album html');
assert.ok(!isProfilePicturesAlbumHtml('<html><h1>Reels</h1></html>'), 'reject reels page');

const candidates = extractProfilePictureAlbumFromAlbumsPage(sampleAlbumsPageHtml);
assert.ok(
  candidates.some((item) => item.albumUrl.includes('1493670997552804')),
  'expected profile album candidate from albums page'
);

const photos = parsePhotosFromHtml(sampleAlbumHtml);
assert.ok(photos.length >= 1, 'expected at least one photo');

const hints = extractAlbumPaginationHints(`
<html><script>
{"page_info":{"has_next_page":true,"end_cursor":"abc123"}}
{"__typename":"Photo","photo_image":{"uri":"https://scontent.xx.fbcdn.net/v/t1.0-9/1.jpg"}}
</script></html>
`);
assert.ok(hints.hasNextPage, 'expected pagination hint');
assert.equal(hints.endCursor, 'abc123', 'expected end cursor');
assert.ok(hints.embeddedPhotoCount >= 1, 'expected embedded photo count');

const merged = mergePhotoLists([
  [{ url: 'https://scontent.xx.fbcdn.net/v/t1.0-9/111_222.jpg?w=200' }],
  [{ url: 'https://scontent.xx.fbcdn.net/v/t1.0-9/333_444.jpg?w=200' }],
]);
assert.equal(merged.length, 2, 'expected merged unique photos');

const filtered = filterPhotos([
  { url: 'https://scontent.xx.fbcdn.net/v/t1.0-9/111_222.jpg?w=200' },
  { url: 'https://static.xx.fbcdn.net/rsrc.php/v4/y-/r/messenger.png' },
]);
assert.equal(filtered.length, 1, 'expected UI icon URL to be filtered out');

const soleType3Html = `
<script>
{"name":"Timeline Photos","url":"\\/media\\/set\\/?set=a.999&type=1"}
set=a.1493670997552804&amp;type=3
photos_albums
</script>`;
const soleCandidates = extractProfilePictureAlbumFromAlbumsPage(soleType3Html);
assert.ok(
  soleCandidates.some((item) => item.albumUrl.includes('1493670997552804')),
  'expected sole type=3 album candidate'
);

const gridAlbumHtml = `
<script>
set=a.1493670997552804&type=3
{"__isMediaSet":"Album","grid_media":{"edges":[]}}
</script>`;
assert.ok(
  isProfilePicturesAlbumHtml(gridAlbumHtml),
  'expected legacy grid album html without title label'
);

const photosPageHtml = `
<script>
{"page":"photos","__typename":"Photo","image":{"uri":"https:\\/\\/scontent.xx.fbcdn.net\\/v\\/t39.30808-6\\/small1.jpg"}}
CometProfilePhotos
</script>`;
const photosPageUrl = 'https://www.facebook.com/katherine.maison/photos';
assert.equal(isProfilePhotosPageUrl(photosPageUrl), true);
const embedded = extractEmbeddedProfilePhotos(photosPageHtml, photosPageUrl);
assert.ok(embedded, 'expected embedded profile photos from /photos page');
assert.equal(embedded.photos.length, 1);
assert.equal(embedded.albumUrl, photosPageUrl);

console.log('photo-parser tests passed');
