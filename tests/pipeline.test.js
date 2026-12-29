import test from 'node:test';
import assert from 'node:assert/strict';
import { createBillingController } from '../src/billing.js';
import { normalizePipelineInput, runGooglePlayPipeline } from '../src/service.js';

function makeAppHtml(title = 'Spotify') {
    const app = new Array(146).fill(null);
    app[0] = [title];
    app[13] = ['1,000,000,000+', 1_000_000_000, 3_000_000_000, '1B+'];
    app[51] = [['4.3', 4.35], [null, ['1', 1], ['2', 2], ['3', 3], ['4', 4], ['5', 5]], ['15', 15], ['10', 10]];
    app[68] = ['Spotify AB'];
    app[79] = [[['Music & Audio', null, 'MUSIC_AND_AUDIO']]];
    app[140] = [[['9.2.10']]];
    app[145] = [['Dec 15, 2026', [1797343662, 0]]];
    return `<script>window.WIZ_global_data={"FdrFJe":"fsid1","cfb2h":"bl1"};</script><script>AF_initDataCallback({key: 'ds:5', data:${JSON.stringify([null, [null, null, app]])}, sideChannel: {}});</script>`;
}

function makeRpcPage(reviews, nextToken = null) {
    const inner = [reviews, nextToken ? [null, nextToken] : null];
    const outer = [['wrb.fr', 'oCPfdb', JSON.stringify(inner)]];
    return `)]}'\n\n${JSON.stringify(outer)}`;
}

function rawRev(id, score, text) {
    return [id, [`User ${id}`], score, null, text, [1798425187, 0], 3, null, null, null, '9.2.10'];
}

test('pipeline rejects reserved stateKey names, invalid maxReviewsPerApp, summary-only fan-out, and zero-output requests', () => {
    for (const reserved of ['RUN_SUMMARY', 'APP_SUMMARIES', 'input', 'OUTPUT']) {
        assert.throws(() => normalizePipelineInput({ apps: ['com.spotify.music'], stateKey: reserved }), /reserved/);
    }
    for (const badMax of ['abc', null, '', 1.5, -1, true]) {
        assert.throws(
            () => normalizePipelineInput({ apps: ['com.spotify.music'], maxReviewsPerApp: badMax }),
            /maxReviewsPerApp/,
            `expected ValidationError for ${JSON.stringify(badMax)}`,
        );
    }
    const sixteenApps = Array.from({ length: 16 }, (_, i) => `com.example.app${i}`);
    assert.throws(
        () => normalizePipelineInput({ apps: sixteenApps, maxReviewsPerApp: 0 }),
        /Summary-only runs/,
    );
    assert.throws(
        () => normalizePipelineInput({ apps: ['com.spotify.music'], maxReviewsPerApp: 0, includeAppSummary: false }),
        /Nothing to extract/,
    );
});

test('pipeline paginates, deduplicates cross-page, clamps pageSize, and streams collectRecords=false', async () => {
    const rpcSizes = [];
    const httpClient = {
        get: async () => ({ status: 200, url: '', text: makeAppHtml() }),
        post: async (url, body) => {
            const outer = JSON.parse(new URLSearchParams(body).get('f.req'));
            const inner = JSON.parse(outer[0][0][1]);
            rpcSizes.push(inner[1][2][0]);
            if (rpcSizes.length === 1) {
                return {
                    status: 200,
                    url,
                    text: makeRpcPage([rawRev('r1', 5, 'Amazing'), rawRev('r2', 4, 'Nice')], 'tok-2'),
                };
            }
            return {
                status: 200,
                url,
                // r1 repeats across page boundary!
                text: makeRpcPage([rawRev('r1', 5, 'Dup across page'), rawRev('r3', 5, 'Good')], null),
            };
        },
    };

    const streamed = [];
    const result = await runGooglePlayPipeline(
        { apps: ['com.spotify.music'], maxReviewsPerApp: 3, pageSize: 40, delayMs: 0 },
        {
            httpClient,
            collectRecords: false,
            onReview: (r) => streamed.push(r),
            billing: createBillingController({
                isAtHomeImpl: () => true,
                chargeImpl: async (o) => ({ chargedCount: o.count, eventChargeLimitReached: false }),
            }),
        },
    );

    assert.equal(result.reviews, undefined);
    assert.deepEqual(rpcSizes, [3, 1], 'pageSize must clamp strictly to remaining');
    assert.deepEqual(streamed.map((r) => r.reviewId), ['r1', 'r2', 'r3']);
    assert.equal(result.runSummary.emittedReviews, 3);
    assert.equal(result.runSummary.pagesFetched, 2);
});

test('pipeline stops after 4 consecutive zero-yield pages (compute-drain guard)', async () => {
    let calls = 0;
    const httpClient = {
        get: async () => ({ status: 200, url: '', text: makeAppHtml() }),
        post: async (url) => {
            calls++;
            // Always returns duplicate or empty reviews with a fresh token
            return { status: 200, url, text: makeRpcPage([rawRev('dup', 1, 'wrong star')], `tok-${calls}`) };
        },
    };

    const result = await runGooglePlayPipeline(
        { apps: ['com.spotify.music'], maxReviewsPerApp: 10, minRating: 4, maxRating: 5, delayMs: 0 },
        {
            httpClient,
            billing: createBillingController({
                isAtHomeImpl: () => true,
                chargeImpl: async (o) => ({ chargedCount: o.count, eventChargeLimitReached: false }),
            }),
        },
    );

    assert.equal(calls, 4);
    assert.equal(result.runSummary.stoppedReason, 'zero_yield');
    assert.equal(result.runSummary.emittedReviews, 0);
});

test('pipeline enforces zero uncharged leaks and delivers paid final items on eventChargeLimitReached', async () => {
    const httpClient = {
        get: async () => ({ status: 200, url: '', text: makeAppHtml() }),
        post: async (url) => ({
            status: 200,
            url,
            text: makeRpcPage([rawRev('r1', 5, 'one'), rawRev('r2', 5, 'two'), rawRev('r3', 5, 'three')], 'tok-more'),
        }),
    };

    const emitted = [];
    const result = await runGooglePlayPipeline(
        { apps: ['com.spotify.music'], maxReviewsPerApp: 10, delayMs: 0 },
        {
            httpClient,
            onReview: (r) => emitted.push(r),
            billing: createBillingController({
                isAtHomeImpl: () => true,
                chargeImpl: async (o) => {
                    if (o.eventName === 'actor-start') return { chargedCount: 1, eventChargeLimitReached: false };
                    return { chargedCount: 1, eventChargeLimitReached: true };
                },
            }),
        },
    );

    assert.deepEqual(emitted.map((r) => r.reviewId), ['r1']);
    assert.deepEqual(result.reviews.map((r) => r.reviewId), ['r1']);
    assert.equal(result.runSummary.budgetLimitReached, true);
    assert.equal(result.runSummary.stoppedReason, 'budget_limit');
});

test('pipeline commits delivered stateKey IDs in finally when onReview throws mid-app', async () => {
    const httpClient = {
        get: async () => ({ status: 200, url: '', text: makeAppHtml() }),
        post: async (url) => ({
            status: 200,
            url,
            text: makeRpcPage([rawRev('r1', 5, 'one'), rawRev('r2', 5, 'two')], null),
        }),
    };

    let savedState = null;
    const result = await runGooglePlayPipeline(
        { apps: ['com.spotify.music'], maxReviewsPerApp: 5, stateKey: 'daily', delayMs: 0 },
        {
            httpClient,
            previousState: { 'com.spotify.music': ['old-0'] },
            onReview: async (r) => {
                if (r.reviewId === 'r2') throw new Error('disk push failed');
            },
            onStateUpdated: (st) => { savedState = st; },
            billing: createBillingController({
                isAtHomeImpl: () => false,
                chargeImpl: async (o) => ({ chargedCount: o.count, eventChargeLimitReached: false }),
            }),
        },
    );

    assert.equal(result.runSummary.errors.length, 1);
    assert.deepEqual(savedState['com.spotify.music'], ['old-0', 'r1']);
    assert.deepEqual(result.nextState['com.spotify.music'], ['old-0', 'r1']);
});

test('pipeline supports stateKey incremental diffing (new vs seen) and onlyNew', async () => {
    const httpClient = {
        get: async () => ({ status: 200, url: '', text: makeAppHtml() }),
        post: async (url) => ({
            status: 200,
            url,
            text: makeRpcPage([rawRev('r1', 5, 'already seen'), rawRev('r2', 4, 'brand new')], null),
        }),
    };

    const billing = createBillingController({
        isAtHomeImpl: () => false,
        chargeImpl: async (o) => ({ chargedCount: o.count, eventChargeLimitReached: false }),
    });

    const tagged = await runGooglePlayPipeline(
        { apps: ['com.spotify.music'], maxReviewsPerApp: 5, stateKey: 'daily', onlyNew: false, delayMs: 0 },
        { httpClient, billing, previousState: { 'com.spotify.music': ['r1'] } },
    );
    assert.equal(tagged.reviews[0].diffStatus, 'seen');
    assert.equal(tagged.reviews[1].diffStatus, 'new');
    assert.deepEqual(tagged.nextState['com.spotify.music'], ['r1', 'r2']);

    const onlyNewRes = await runGooglePlayPipeline(
        { apps: ['com.spotify.music'], maxReviewsPerApp: 5, stateKey: 'daily', onlyNew: true, delayMs: 0 },
        { httpClient, billing, previousState: { 'com.spotify.music': ['r1'] } },
    );
    assert.deepEqual(onlyNewRes.reviews.map((r) => r.reviewId), ['r2']);
    assert.equal(onlyNewRes.runSummary.diff.skippedSeenCount, 1);
});

test('pipeline pushes exact starFilter when minRating === maxRating', async () => {
    let capturedBody = '';
    const httpClient = {
        get: async () => ({ status: 200, url: '', text: makeAppHtml() }),
        post: async (url, body) => {
            capturedBody = body;
            return { status: 200, url, text: makeRpcPage([rawRev('r1', 1, 'crash')], null) };
        },
    };

    await runGooglePlayPipeline(
        { apps: ['com.spotify.music'], maxReviewsPerApp: 5, minRating: 1, maxRating: 1, delayMs: 0 },
        {
            httpClient,
            billing: createBillingController({
                isAtHomeImpl: () => false,
                chargeImpl: async (o) => ({ chargedCount: o.count, eventChargeLimitReached: false }),
            }),
        },
    );

    const outer = JSON.parse(new URLSearchParams(capturedBody).get('f.req'));
    const inner = JSON.parse(outer[0][0][1]);
    assert.deepEqual(inner[1][4], [null, 1]);
});
