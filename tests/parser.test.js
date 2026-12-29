import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildAppUrl,
    buildReviewsBatchExecuteRequest,
    extractInitDataBlock,
    extractWizTokens,
    normalizeAppId,
    normalizeCountry,
    normalizeLang,
    normalizeReview,
    parseAppSummary,
    parseReviewsBatchExecuteResponse,
    playTimestampToIso,
} from '../src/parser.js';

function makeDs5Html(overrides = {}) {
    const app = new Array(146).fill(null);
    app[0] = [overrides.title ?? 'Test App: Music & More'];
    app[13] = ['1,000,000+', 1000000, 1456789, '1M+'];
    app[51] = [
        ['4.5', 4.5234],
        [null, ['100', 100], ['200', 200], ['300', 300], ['400', 400], ['1000', 1000]],
        ['2,000', 2000],
        ['850', 850],
    ];
    app[68] = ['Example Developer Inc.', null, '123456'];
    app[79] = [[['Music & Audio', null, 'MUSIC_AND_AUDIO']]];
    app[95] = [[[null, null, null, [null, null, 'https://play-lh.googleusercontent.com/icon-test']]]];
    app[140] = overrides.version
        ? [[[overrides.version]]]
        : [[null, []], [[[35]], [null, []]]];
    app[145] = [['Dec 15, 2026', [1797343662, 317000000]]];

    const ds5 = [null, [null, null, app]];
    return `<!doctype html><html><head>
<meta property="og:title" content="Test App Fallback - Apps on Google Play">
<script>window.WIZ_global_data = {"FdrFJe" : "5965124341280119957", "cfb2h" : "boq_playuiserver_20261216.12_p0"};</script>
<script>AF_initDataCallback({ key: "ds:5", hash: '1', data:${JSON.stringify(ds5)}, sideChannel: {}});</script>
</head><body></body></html>`;
}

function makeBatchExecuteResponse(rawReviews, nextToken = null) {
    const inner = [rawReviews, nextToken ? [null, nextToken] : null];
    const outer = [['wrb.fr', 'oCPfdb', JSON.stringify(inner), null, null, null, 'generic']];
    const body = JSON.stringify(outer);
    return `)]}'\n\n${body.length}\n${body}\n`;
}

test('normalizeAppId accepts package IDs and exact Play Store detail URLs', () => {
    assert.equal(normalizeAppId('com.spotify.music'), 'com.spotify.music');
    assert.equal(
        normalizeAppId('https://play.google.com/store/apps/details?id=com.spotify.music&hl=en&gl=us'),
        'com.spotify.music',
    );
    assert.equal(normalizeAppId('  org.telegram.messenger  '), 'org.telegram.messenger');
});

test('normalizeAppId rejects malformed IDs, extra paths, and SSRF URLs', () => {
    assert.throws(() => normalizeAppId(''), /cannot be empty/);
    assert.throws(() => normalizeAppId('not_a_package'), /Invalid Android package ID/);
    assert.throws(() => normalizeAppId('http://play.google.com/store/apps/details?id=com.spotify.music'), /https:/);
    assert.throws(() => normalizeAppId('https://evil.com/store/apps/details?id=com.spotify.music'), /Disallowed host/);
    assert.throws(() => normalizeAppId('https://play.google.com.evil.com/store/apps/details?id=com.spotify.music'), /Disallowed host/);
    assert.throws(() => normalizeAppId('https://user:pass@play.google.com/store/apps/details?id=com.spotify.music'), /credentials/);
    assert.throws(() => normalizeAppId('https://play.google.com:8443/store/apps/details?id=com.spotify.music'), /ports/);
    assert.throws(() => normalizeAppId('https://play.google.com/store/apps/details/extra?id=com.spotify.music'), /URL path must be/);
    assert.throws(() => normalizeAppId('https://play.google.com/store/apps/details?id=../bad'), /invalid "id"/);
});

test('normalizeCountry and normalizeLang validate tags strictly', () => {
    assert.equal(normalizeCountry('US'), 'us');
    assert.equal(normalizeLang('pt_BR'), 'pt-BR');
    assert.throws(() => normalizeCountry('usa'), /Invalid country/);
    assert.throws(() => normalizeLang('english-very-long'), /Invalid language/);
});

test('extractWizTokens and extractInitDataBlock handle whitespace and double quotes', () => {
    const html = makeDs5Html({ title: 'App with ] and } inside "string"' });
    const tokens = extractWizTokens(html);
    assert.equal(tokens.fsid, '5965124341280119957');
    assert.equal(tokens.bl, 'boq_playuiserver_20261216.12_p0');

    const ds5 = extractInitDataBlock(html, 'ds:5');
    assert.equal(ds5[1][2][0][0], 'App with ] and } inside "string"');
});

test('extractInitDataBlock does NOT bleed into ds:6 when ds:5 is missing data:', () => {
    const html = `<script>AF_initDataCallback({key: 'ds:5', hash: '1', sideChannel: {}});</script>
<script>AF_initDataCallback({key: 'ds:6', hash: '2', data:[[["BLEED"]]], sideChannel: {}});</script>`;
    assert.equal(extractInitDataBlock(html, 'ds:5'), null);
    assert.deepEqual(extractInitDataBlock(html, 'ds:6'), [[['BLEED']]]);
});

test('parseAppSummary parses all metadata fields from ds:5', () => {
    const summary = parseAppSummary(makeDs5Html({ version: '9.2.10' }), {
        appId: 'com.example.app',
        country: 'us',
        lang: 'en',
    });

    assert.equal(summary.appId, 'com.example.app');
    assert.equal(summary.title, 'Test App: Music & More');
    assert.equal(summary.developer, 'Example Developer Inc.');
    assert.equal(summary.rating, 4.52);
    assert.equal(summary.installs, '1,000,000+');
    assert.equal(summary.minInstalls, 1_000_000);
    assert.equal(summary.realInstalls, 1_456_789);
    assert.equal(summary.ratingsCount, 2000);
    assert.equal(summary.reviewsCount, 850);
    assert.deepEqual(summary.histogram, { 1: 100, 2: 200, 3: 300, 4: 400, 5: 1000 });
    assert.equal(summary.genre, 'Music & Audio');
    assert.equal(summary.genreId, 'MUSIC_AND_AUDIO');
    assert.equal(summary.version, '9.2.10');
    assert.equal(summary.updated, 'Dec 15, 2026');
    assert.ok(summary.updatedAt.startsWith('2026-12-15T'));
    assert.equal(summary.url, buildAppUrl('com.example.app', { country: 'us', lang: 'en' }));
});

test('parseAppSummary returns null for missing version (never fabricated) and decodes reversed og:title entities', () => {
    const missingVersion = parseAppSummary(makeDs5Html(), { appId: 'com.example.app' });
    assert.equal(missingVersion.version, null);

    const reversedOg = '<meta content="Rock &amp; Roll &#39;Live&#39; - Apps on Google Play" property="og:title">';
    const minimal = parseAppSummary(reversedOg, { appId: 'com.example.rock' });
    assert.equal(minimal.title, "Rock & Roll 'Live'");
    assert.equal(minimal.rating, null);
    assert.equal(minimal.histogram, null);
});

test('buildReviewsBatchExecuteRequest encodes sort, pagination token, and exact star filter', () => {
    const req = buildReviewsBatchExecuteRequest({
        appId: 'com.spotify.music',
        sort: 'relevant',
        pageSize: 40,
        token: 'tok-123',
        starFilter: 2,
        fsid: 'f1',
        bl: 'b1',
        lang: 'en',
        country: 'gb',
    });
    const url = new URL(req.url);
    assert.equal(url.hostname, 'play.google.com');
    assert.equal(url.searchParams.get('rpcids'), 'oCPfdb');
    assert.equal(url.searchParams.get('gl'), 'gb');
    assert.equal(url.searchParams.get('hl'), 'en');
    assert.equal(url.searchParams.get('f.sid'), 'f1');
    assert.equal(url.searchParams.get('bl'), 'b1');

    const fReq = new URLSearchParams(req.body).get('f.req');
    const outer = JSON.parse(fReq);
    assert.equal(outer[0][0][0], 'oCPfdb');
    const inner = JSON.parse(outer[0][0][1]);
    assert.deepEqual(inner, [null, [2, 1, [40, null, 'tok-123'], null, [null, 2]], ['com.spotify.music', 7]]);
});

test('parseReviewsBatchExecuteResponse extracts reviews, replies, timestamps, and nextToken', () => {
    const rawReview = [
        'rev-001',
        ['Alice'],
        4,
        null,
        'Great app overall!',
        [1798425187, 500000000],
        12,
        ['Spotify AB', 'Thanks for the feedback!', [1798429000, 0]],
        null,
        null,
        '9.2.10.3040',
    ];
    const responseText = makeBatchExecuteResponse([rawReview], 'next-page-token');
    const parsed = parseReviewsBatchExecuteResponse(responseText, {
        appId: 'com.spotify.music',
        country: 'us',
        lang: 'en',
    });

    assert.equal(parsed.nextToken, 'next-page-token');
    assert.equal(parsed.reviews.length, 1);
    const rev = parsed.reviews[0];
    assert.equal(rev.recordType, 'review');
    assert.equal(rev.reviewId, 'rev-001');
    assert.equal(rev.userName, 'Alice');
    assert.equal(rev.score, 4);
    assert.equal(rev.text, 'Great app overall!');
    assert.equal(rev.thumbsUpCount, 12);
    assert.equal(rev.at, playTimestampToIso([1798425187, 500000000]));
    assert.equal(rev.appVersion, '9.2.10.3040');
    assert.equal(rev.replyText, 'Thanks for the feedback!');
    assert.equal(rev.repliedAt, playTimestampToIso([1798429000, 0]));
    assert.equal(rev.country, 'us');
    assert.equal(rev.lang, 'en');
});

test('parseReviewsBatchExecuteResponse rejects missing envelope and normalizes null inner payload', () => {
    assert.throws(() => parseReviewsBatchExecuteResponse(")]}'\n10\n[[\"other\"]]", {
        appId: 'com.spotify.music',
        country: 'us',
        lang: 'en',
    }), /missing "oCPfdb"/);

    const nullPayload = ")]}'\n" + JSON.stringify([['wrb.fr', 'oCPfdb', null]]);
    const res = parseReviewsBatchExecuteResponse(nullPayload, {
        appId: 'com.spotify.music',
        country: 'us',
        lang: 'en',
    });
    assert.deepEqual(res, { reviews: [], nextToken: null });
    assert.equal(normalizeReview(['', ['Bob']], { appId: 'a.b', country: 'us', lang: 'en' }), null);
});
