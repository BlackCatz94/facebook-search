import {
  parsePhotosFromHtml,
  extractProfilePictureAlbumFromAlbumsPage,
  isProfilePicturesAlbumHtml,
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

console.log('photo-parser tests passed');
