import test from 'node:test';
import assert from 'node:assert/strict';
import { createBillingController } from '../src/billing.js';
import { runGooglePlayPipeline } from '../src/service.js';

test('LIVE E2E: extracts real app metadata & 10 reviews for com.spotify.music (us/en)', async () => {
    const billing = createBillingController({
        isAtHomeImpl: () => false,
        chargeImpl: async (o) => ({ chargedCount: o.count, eventChargeLimitReached: false }),
    });

    const result = await runGooglePlayPipeline(
        {
            apps: ['com.spotify.music'],
            maxReviewsPerApp: 10,
            country: 'us',
            lang: 'en',
            sort: 'newest',
            delayMs: 100,
        },
        {
            billing,
            collectRecords: true,
            throwOnSingleAppError: true,
        },
    );

    assert.equal(result.appSummaries.length, 1);
    const summary = result.appSummaries[0];
    assert.equal(summary.appId, 'com.spotify.music');
    assert.match(summary.title, /Spotify/i);
    assert.ok(summary.developer);
    assert.ok(summary.rating > 0 && summary.rating <= 5);
    assert.ok(summary.ratingsCount > 0);
    assert.ok(summary.installs);

    assert.equal(result.reviews.length, 10);
    for (const r of result.reviews) {
        assert.equal(r.recordType, 'review');
        assert.equal(r.appId, 'com.spotify.music');
        assert.ok(r.reviewId);
        assert.ok(r.score >= 1 && r.score <= 5);
        assert.ok(r.at);
        assert.equal(r.country, 'us');
        assert.equal(r.lang, 'en');
    }

    // Print concise sample for verification report
    console.log('\n=== LIVE APP SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));
    console.log('\n=== LIVE REVIEWS SAMPLE (first 3 of 10) ===');
    console.log(JSON.stringify(result.reviews.slice(0, 3), null, 2));
    console.log('\n=== LIVE RUN SUMMARY ===');
    console.log(JSON.stringify(result.runSummary, null, 2));
});
