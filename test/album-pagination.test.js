import assert from 'node:assert';
import {
  extractCollectionId,
  extractDocIdCandidates,
  extractGraphqlDocId,
  extractGraphqlTokens,
  extractPaginationConfig,
  getCollectionIdCandidates,
  getAlbumSetId,
  isPfbidCollectionToken,
  isAlbumSetCollectionToken,
  parseGraphqlPhotoPage,
  resolveMediaSetIdFromCollection,
  buildPaginationVariableSets,
  buildLegacyAlbumVariables,
  expandDocCandidatesForAlbum,
  getQueryNamesForDocCandidate,
} from '../lib/album-pagination.js';

const sampleAlbumHtml = `
<html><body>
<input name="fb_dtsg" value="dtsg-token" />
<input name="lsd" value="lsd-token" />
<input name="jazoest" value="12345" />
<script>
{"USER_ID":"999"}
{"fb_api_req_friendly_name":"CometMediaSetDeepPaginationQuery","doc_id":"1234567890"}
{"id":"YXBwX2NvbGxlY3Rpb246MTIzNDU2"}
set=a.1586782877280
{"page_info":{"has_next_page":true,"end_cursor":"cursor-abc"}}
</script>
</body></html>
`;

const tokens = extractGraphqlTokens(sampleAlbumHtml);
assert.equal(tokens.fbDtsg, 'dtsg-token');
assert.equal(tokens.lsd, 'lsd-token');
assert.equal(tokens.userId, '999');

const doc = extractGraphqlDocId(sampleAlbumHtml);
assert.equal(doc.docId, '1234567890');
assert.equal(doc.queryName, 'CometMediaSetDeepPaginationQuery');

const collectionId = extractCollectionId(
  sampleAlbumHtml,
  'https://www.facebook.com/media/set/?set=a.1586782877280&type=3'
);
assert.ok(collectionId);

const docCandidates = extractDocIdCandidates(sampleAlbumHtml, collectionId);
assert.ok(docCandidates.length >= 1, 'expected doc id candidates');
assert.equal(docCandidates[0].docId, '1234567890');

const nearCollectionHtml = `
<script>
{"id":"YXBwX2NvbGxlY3Rpb246cGZiaWQwMkJINWZDb1Nm"}
"name":"CometMediaSetDeepPaginationQuery","params":{"id":"9876543210"}}
</script>`;
const nearCandidates = extractDocIdCandidates(nearCollectionHtml, 'YXBwX2NvbGxlY3Rpb246cGZiaWQwMkJINWZDb1Nm');
assert.ok(nearCandidates.some((item) => item.docId === '9876543210'), 'expected doc id near collection');

const albumUrl = 'https://www.facebook.com/media/set/?set=a.112493522612865&type=3';
const albumSetId = getAlbumSetId(albumUrl);
const albumCollectionToken =
  typeof btoa === 'function' ? btoa(`app_collection:${albumSetId}:3`) : null;

const pfbidHtml = `
<script>
{"id":"YXBwX2NvbGxlY3Rpb246cGZiaWQwMkJINWZDb1Nm","page_info":{"has_next_page":true,"end_cursor":"cursor-pfbid"}}
set=a.${albumSetId}
{"id":"${albumCollectionToken}"}
</script>`;

const rankedCollections = getCollectionIdCandidates(pfbidHtml, albumUrl, 'cursor-pfbid');
assert.ok(rankedCollections.length > 0, 'expected collection candidates');
assert.equal(
  isAlbumSetCollectionToken(rankedCollections[0], albumSetId),
  true,
  'album set token should rank above pfbid'
);
assert.equal(isPfbidCollectionToken(rankedCollections[0]), false, 'top collection should not be pfbid');

const mediaSetDocHtml = `
<script>
"mediaSetID":"${albumSetId}"
"CometMediaSetDeepPaginationQuery"
"doc_id":"5555555555"
"ProfileCometAppCollectionPhotosRendererPaginationQuery"
"doc_id":"27028962643386672"
</script>`;
const mediaSetDocs = extractDocIdCandidates(mediaSetDocHtml, albumCollectionToken, albumUrl);
assert.ok(
  mediaSetDocs.some((item) => item.docId === '5555555555'),
  'expected CometMediaSet doc id near mediaSetID'
);

assert.equal(
  resolveMediaSetIdFromCollection(albumCollectionToken, albumUrl),
  albumSetId,
  'expected numeric media set id from collection token'
);
const variableSets = buildPaginationVariableSets(albumCollectionToken, 'cursor', 8, albumUrl);
assert.ok(
  variableSets.some((item) => item.mediaSetID === albumSetId),
  'expected mediaSetID variable set'
);
assert.equal(variableSets[0].id, albumSetId, 'expected numeric album id first');
assert.equal(variableSets[0].count, 14, 'expected legacy page size first');

const legacyVars = buildLegacyAlbumVariables(albumCollectionToken, 'cursor-abc', albumUrl);
assert.deepEqual(legacyVars[0], {
  count: 14,
  cursor: 'cursor-abc',
  scale: 1,
  id: albumSetId,
});

const expanded = expandDocCandidatesForAlbum([
  { docId: '24509960031928090', score: 60, reason: 'queryID' },
  { docId: '69601403571572937', score: 240, reason: 'operation CometMediaSetDeepPaginationQuery' },
]);
assert.equal(expanded.length, 2, 'expected all candidates to pass through');

const queryNames = getQueryNamesForDocCandidate({ docId: '1', score: 60, reason: 'queryID' }, albumUrl);
assert.equal(
  queryNames[0],
  'ProfileCometLegacyAlbumGridViewPaginationQuery',
  'expected LegacyAlbumGrid first for profile album'
);

const config = extractPaginationConfig(
  sampleAlbumHtml,
  'https://www.facebook.com/media/set/?set=a.1586782877280&type=3'
);
assert.equal(config.ready, true);

const graphqlResponse = JSON.stringify({
  data: {
    node: {
      pageItems: {
        edges: [
          {
            node: {
              node: {
                __typename: 'Photo',
                viewer_image: {
                  uri: 'https://scontent.xx.fbcdn.net/v/t1.0-9/111_222.jpg?w=400',
                },
              },
            },
          },
        ],
        page_info: { has_next_page: true, end_cursor: 'cursor-next' },
      },
    },
  },
});

const page = parseGraphqlPhotoPage(graphqlResponse);
assert.equal(page.photos.length, 1);
assert.equal(page.pageInfo.has_next_page, true);
assert.equal(page.pageInfo.end_cursor, 'cursor-next');

const legacyGridResponse = JSON.stringify({
  data: {
    node: {
      __typename: 'Album',
      grid_media: {
        edges: [
          {
            node: {
              __typename: 'Photo',
              id: '1944613016067564',
              image: { uri: 'https://scontent.xx.fbcdn.net/v/t39.30808-6/photo1.jpg' },
              viewer_image: { height: 1080, width: 1080 },
            },
            cursor: 'edge-cursor-1',
          },
          {
            node: {
              __typename: 'Photo',
              id: '1828306331031567',
              image: { uri: 'https://scontent.xx.fbcdn.net/v/t39.30808-6/photo2.jpg' },
            },
          },
        ],
        page_info: {
          end_cursor: 'AQHS-ZIvFyXc1ra60UqhjMmjuMDLNjI5TCM1eEnSSo',
          has_next_page: true,
        },
      },
      id: '112493522612865',
    },
  },
});

const legacyPage = parseGraphqlPhotoPage(legacyGridResponse);
assert.equal(legacyPage.photos.length, 2, 'expected photos from grid_media edges');
assert.equal(legacyPage.pageInfo.has_next_page, true);
assert.equal(legacyPage.pageInfo.end_cursor, 'AQHS-ZIvFyXc1ra60UqhjMmjuMDLNjI5TCM1eEnSSo');

console.log('album-pagination tests passed');
