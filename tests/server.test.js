import test from 'node:test';
import assert from 'node:assert/strict';
import { createBillingController } from '../src/billing.js';
import { createHttpServer, resolveServerPort } from '../src/http-server.js';

function makeAppHtml(title = 'Mock Spotify') {
    const app = new Array(146).fill(null);
    app[0] = [title];
    app[13] = ['1,000,000,000+', 1_000_000_000, 3_200_000_000, '1B+'];
    app[51] = [['4.3', 4.35], [null, ['1', 1], ['2', 2], ['3', 3], ['4', 4], ['5', 5]], ['15', 15], ['10', 10]];
    app[68] = ['Spotify AB'];
    app[79] = [[['Music & Audio', null, 'MUSIC_AND_AUDIO']]];
    app[140] = [[['9.2.10']]];
    app[145] = [['Dec 15, 2026', [1797343662, 0]]];
    return `<script>AF_initDataCallback({key: 'ds:5', data:${JSON.stringify([null, [null, null, app]])}, sideChannel: {}});</script>`;
}

function makeRpcPage() {
    const inner = [
        [
            ['rev-1', ['Alice'], 5, null, 'Great!', [1798425187, 0], 4, null, null, null, '9.2.10'],
            ['rev-2', ['Bob'], 4, null, 'Solid', [1798425000, 0], 1, null, null, null, '9.2.9'],
        ],
        null,
    ];
    return `)]}'\n\n${JSON.stringify([['wrb.fr', 'oCPfdb', JSON.stringify(inner)]])}`;
}

function makeMockHttpClient() {
    return {
        get: async () => ({ status: 200, url: '', text: makeAppHtml() }),
        post: async (url) => ({ status: 200, url, text: makeRpcPage() }),
    };
}

async function withServer(serverOpts, fn) {
    const server = createHttpServer({ httpClient: makeMockHttpClient(), ...serverOpts });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test('resolveServerPort prioritizes PORT, then ACTOR_WEB_SERVER_PORT, then legacy ACTOR_STANDBY_PORT', () => {
    assert.equal(resolveServerPort({ PORT: '4001', ACTOR_WEB_SERVER_PORT: '4002', ACTOR_STANDBY_PORT: '4003' }), 4001);
    assert.equal(resolveServerPort({ ACTOR_WEB_SERVER_PORT: '4002', ACTOR_STANDBY_PORT: '4003' }), 4002);
    assert.equal(resolveServerPort({ ACTOR_STANDBY_PORT: '4003' }), 4003);
    assert.equal(resolveServerPort({}), 3000);
});

test('CORS headers include Mcp-Protocol-Version and x-actor-request-id', async () => {
    await withServer({ isStandby: true, requireActorRequestId: false }, async (base) => {
        const res = await fetch(`${base}/mcp`, { method: 'OPTIONS' });
        assert.equal(res.status, 204);
        const allowHeaders = res.headers.get('access-control-allow-headers') || '';
        assert.match(allowHeaders, /Mcp-Protocol-Version/);
        assert.match(allowHeaders, /x-actor-request-id/);
    });
});

test('readiness probe honored ONLY on GET / and GET /health, NEVER bypasses auth on /v1/* or /mcp', async () => {
    await withServer({ isStandby: false, serverApiKey: 'secret-123' }, async (base) => {
        const health = await fetch(`${base}/health`, {
            headers: { 'x-apify-container-server-readiness-probe': 'true' },
        });
        assert.equal(health.status, 200);
        const healthBody = await health.json();
        assert.equal(healthBody.probe, 'ready');

        for (const path of ['/v1/reviews', '/v1/app', '/mcp']) {
            const res = await fetch(`${base}${path}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-apify-container-server-readiness-probe': 'true',
                },
                body: '{not-valid-json',
            });
            assert.equal(res.status, 401, `expected 401 before body parse on ${path}`);
        }
    });
});

test('Standby production mode strictly requires x-actor-request-id and ignores client x-request-id spoofing', async () => {
    const charges = [];
    const billing = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async (opts) => {
            charges.push(opts);
            return { chargedCount: opts.count, eventChargeLimitReached: false };
        },
    });

    await withServer({ isStandby: true, requireActorRequestId: true, billing }, async (base) => {
        // Missing x-actor-request-id (even with x-request-id) MUST fail closed 400!
        const missing = await fetch(`${base}/v1/app`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-request-id': 'spoofed-client-id' },
            body: JSON.stringify({ app: 'com.spotify.music' }),
        });
        assert.equal(missing.status, 400);
        assert.equal(charges.length, 0);

        // With trusted x-actor-request-id + spoofed x-request-id: MUST bill under x-actor-request-id!
        const ok = await fetch(`${base}/v1/app`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-actor-request-id': 'apify-real-tenant-42',
                'x-request-id': 'spoofed-client-id',
            },
            body: JSON.stringify({ app: 'com.spotify.music' }),
        });
        assert.equal(ok.status, 200);
        assert.equal(charges[0].requestId, 'apify-real-tenant-42');
    });
});

test('Standby rejects stateKey and enforces apps/total-reviews caps', async () => {
    await withServer({ isStandby: true, requireActorRequestId: false }, async (base) => {
        const stateRes = await fetch(`${base}/v1/reviews`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ apps: ['com.spotify.music'], stateKey: 'daily' }),
        });
        assert.equal(stateRes.status, 400);

        const tooManyApps = await fetch(`${base}/v1/reviews`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                apps: ['a.b', 'c.d', 'e.f', 'g.h', 'i.j', 'k.l'],
                maxReviewsPerApp: 1,
            }),
        });
        assert.equal(tooManyApps.status, 400);

        const tooManyReviews = await fetch(`${base}/v1/reviews`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                apps: ['com.spotify.music', 'org.telegram.messenger'],
                maxReviewsPerApp: 600,
            }),
        });
        assert.equal(tooManyReviews.status, 400);
    });
});

test('REST returns 503 on chargeError and MCP returns isError:true on chargeError & budgetLimitReached', async () => {
    const failingBilling = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async () => {
            throw new Error('billing backend down');
        },
    });

    await withServer({ isStandby: true, requireActorRequestId: true, billing: failingBilling }, async (base) => {
        const revRes = await fetch(`${base}/v1/reviews`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-actor-request-id': 'req-fail-1' },
            body: JSON.stringify({ apps: ['com.spotify.music'], maxReviewsPerApp: 2 }),
        });
        assert.equal(revRes.status, 503);

        const appRes = await fetch(`${base}/v1/app`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-actor-request-id': 'req-fail-2' },
            body: JSON.stringify({ app: 'com.spotify.music' }),
        });
        assert.equal(appRes.status, 503);

        const mcpFailRes = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'x-actor-request-id': 'req-fail-3',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 10,
                method: 'tools/call',
                params: {
                    name: 'get_google_play_reviews',
                    arguments: { apps: ['com.spotify.music'], maxReviewsPerApp: 2 },
                },
            }),
        });
        const mcpFailText = await mcpFailRes.text();
        assert.match(mcpFailText, /"isError":true/);
        assert.match(mcpFailText, /BILLING_ERROR/);
    });

    const cappedBilling = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async () => ({ chargedCount: 0, eventChargeLimitReached: true }),
    });
    await withServer({ isStandby: true, requireActorRequestId: true, billing: cappedBilling }, async (base) => {
        const mcpCapRes = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'x-actor-request-id': 'req-cap-1',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 11,
                method: 'tools/call',
                params: {
                    name: 'get_google_play_reviews',
                    arguments: { apps: ['com.spotify.music'], maxReviewsPerApp: 2 },
                },
            }),
        });
        const mcpCapText = await mcpCapRes.text();
        assert.match(mcpCapText, /"isError":true/);
        assert.match(mcpCapText, /CHARGE_LIMIT_REACHED/);
    });
});

test('standalone free-tier caps total reviews across apps, honors 0, and does not charge quota on invalid JSON', async () => {
    await withServer(
        {
            isStandby: false,
            serverApiKey: '   ', // blank SERVER_API_KEY treated as unset
            freeTierMaxRequests: 2,
            freeTierMaxReviews: 2,
        },
        async (base) => {
            // Invalid JSON must NOT burn free-tier quota
            const badJson = await fetch(`${base}/v1/reviews`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{broken',
            });
            assert.equal(badJson.status, 400);

            // 2 apps with freeTierMaxReviews=2 -> clamped to 1 review per app (2 total)!
            const r1 = await fetch(`${base}/v1/reviews`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ apps: ['com.spotify.music', 'org.telegram.messenger'], maxReviewsPerApp: 50, delayMs: 0 }),
            });
            assert.equal(r1.status, 200);
            const j1 = await r1.json();
            assert.equal(j1.reviews.length, 2);

            const r2 = await fetch(`${base}/v1/app`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ app: 'com.spotify.music' }),
            });
            assert.equal(r2.status, 200);

            const r3 = await fetch(`${base}/v1/app`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ app: 'com.spotify.music' }),
            });
            assert.equal(r3.status, 429);
        },
    );

    await withServer({ isStandby: false, serverApiKey: undefined, freeTierMaxRequests: 0 }, async (base) => {
        const res = await fetch(`${base}/v1/app`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ app: 'com.spotify.music' }),
        });
        assert.equal(res.status, 429, 'FREE_TIER_MAX_REQUESTS=0 must block immediately');
    });
});

test('POST /mcp rejects JSON-RPC batch arrays and does not burn free-tier quota on Zod failures', async () => {
    await withServer({ isStandby: false, serverApiKey: undefined, freeTierMaxRequests: 1, freeTierMaxReviews: 5 }, async (base) => {
        // JSON-RPC batch array -> 400
        const batchRes = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }]),
        });
        assert.equal(batchRes.status, 400);

        // Invalid Zod argument on tools/call -> must NOT burn free-tier quota
        const badCall = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: 'get_google_play_reviews', arguments: { apps: [] } },
            }),
        });
        const badCallText = await badCall.text();
        assert.match(badCallText, /error|isError/i);

        // Quota (1) must still be available!
        const okRes = await fetch(`${base}/v1/app`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ app: 'com.spotify.music' }),
        });
        assert.equal(okRes.status, 200);
    });
});

test('POST /v1/reviews rejects non-numeric/null/empty maxReviewsPerApp with HTTP 400', async () => {
    await withServer({ isStandby: false, serverApiKey: undefined, freeTierMaxRequests: 10, freeTierMaxReviews: 5 }, async (base) => {
        for (const badVal of ['abc', null, '', 1.5]) {
            const res = await fetch(`${base}/v1/reviews`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ apps: ['com.spotify.music'], maxReviewsPerApp: badVal }),
            });
            assert.equal(res.status, 400, `expected 400 for maxReviewsPerApp=${JSON.stringify(badVal)}`);
        }
    });
});

test('Standby POST /v1/reviews, POST /v1/app, and compact POST /mcp work with multi-tenant billing', async () => {
    const charges = [];
    const billing = createBillingController({
        isAtHomeImpl: () => true,
        chargeImpl: async (opts) => {
            charges.push(opts);
            return { chargedCount: opts.count, eventChargeLimitReached: false };
        },
    });

    await withServer({ isStandby: true, requireActorRequestId: true, billing }, async (base) => {
        const revRes = await fetch(`${base}/v1/reviews`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-actor-request-id': 'req-rest-1' },
            body: JSON.stringify({ apps: ['com.spotify.music'], maxReviewsPerApp: 5, delayMs: 0 }),
        });
        assert.equal(revRes.status, 200);
        const revData = await revRes.json();
        assert.equal(revData.reviews.length, 2);
        assert.equal(revData.appSummaries[0].title, 'Mock Spotify');

        const appRes = await fetch(`${base}/v1/app`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-actor-request-id': 'req-app-1' },
            body: JSON.stringify({ app: 'com.spotify.music' }),
        });
        assert.equal(appRes.status, 200);
        const appData = await appRes.json();
        assert.equal(appData.summary.title, 'Mock Spotify');

        const callToolRes = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'x-actor-request-id': 'req-mcp-2',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                    name: 'get_google_play_reviews',
                    arguments: { apps: ['com.spotify.music'], maxReviewsPerApp: 2 },
                },
            }),
        });
        assert.equal(callToolRes.status, 200);
        const callText = await callToolRes.text();
        assert.match(callText, /rev-1/);
        assert.doesNotMatch(callText, /\\n  "appSummaries"/, 'MCP payload should be compact JSON');
    });

    const requestIds = new Set(charges.map((c) => c.requestId));
    assert.ok(requestIds.has('req-rest-1'));
    assert.ok(requestIds.has('req-app-1'));
    assert.ok(requestIds.has('req-mcp-2'));
    assert.equal(new Set(charges.map((c) => c.idempotencyKey)).size, charges.length);
});
