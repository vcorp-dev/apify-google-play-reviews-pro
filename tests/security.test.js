import test from 'node:test';
import assert from 'node:assert/strict';
import {
    assertAllowedPlayStoreUrl,
    createPlayStoreHttpClient,
    readResponseTextWithCap,
} from '../src/http-client.js';
import { PayloadTooLargeError, SecurityError, UpstreamError } from '../src/errors.js';

test('assertAllowedPlayStoreUrl strictly enforces https://play.google.com', () => {
    assert.equal(
        assertAllowedPlayStoreUrl('https://play.google.com/store/apps/details?id=com.spotify.music').hostname,
        'play.google.com',
    );
    assert.throws(() => assertAllowedPlayStoreUrl('http://play.google.com/store/apps/details'), SecurityError);
    assert.throws(() => assertAllowedPlayStoreUrl('https://127.0.0.1/admin'), SecurityError);
    assert.throws(() => assertAllowedPlayStoreUrl('https://169.254.169.254/latest/meta-data/'), SecurityError);
    assert.throws(() => assertAllowedPlayStoreUrl('https://play.google.com.attacker.test/'), SecurityError);
    assert.throws(() => assertAllowedPlayStoreUrl('https://user:pass@play.google.com/'), SecurityError);
    assert.throws(() => assertAllowedPlayStoreUrl('https://play.google.com:8443/'), SecurityError);
    assert.throws(() => assertAllowedPlayStoreUrl('file:///etc/passwd'), SecurityError);
});

test('http-client blocks off-host redirects and cancels response body', async () => {
    let cancelled = false;
    const clientWithSpy = createPlayStoreHttpClient({
        maxRetries: 0,
        fetchImpl: async () => ({
            status: 302,
            headers: new Headers({ location: 'http://127.0.0.1:8080/internal' }),
            bodyUsed: false,
            body: { cancel: async () => { cancelled = true; } },
        }),
    });

    await assert.rejects(
        () => clientWithSpy.get('https://play.google.com/store/apps/details?id=com.spotify.music'),
        SecurityError,
    );
    assert.equal(cancelled, true);
});

test('http-client short-circuits malformed redirect Location without retries and strips POST headers on 303', async () => {
    let malformedCalls = 0;
    const malformedClient = createPlayStoreHttpClient({
        maxRetries: 2,
        retryBaseMs: 1,
        fetchImpl: async () => {
            malformedCalls++;
            return {
                status: 302,
                headers: new Headers({ location: 'http://[invalid-ipv6' }),
                bodyUsed: false,
                body: { cancel: async () => {} },
            };
        },
    });
    await assert.rejects(
        () => malformedClient.get('https://play.google.com/store/apps/details?id=com.spotify.music'),
        UpstreamError,
    );
    assert.equal(malformedCalls, 1, 'malformed redirect Location must not retry');

    const captured = [];
    const redirectClient = createPlayStoreHttpClient({
        maxRetries: 0,
        fetchImpl: async (url, init) => {
            captured.push({ url, method: init.method, headers: init.headers });
            if (captured.length === 1) {
                return {
                    status: 303,
                    headers: new Headers({ location: 'https://play.google.com/store/apps/details?id=com.spotify.music' }),
                    bodyUsed: false,
                    body: { cancel: async () => {} },
                };
            }
            return new Response('ok', { status: 200 });
        },
    });
    await redirectClient.post(
        'https://play.google.com/_/PlayStoreUi/data/batchexecute',
        'f.req=1',
        { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://play.google.com' },
    );
    assert.equal(captured[1].method, 'GET');
    assert.equal(captured[1].headers['content-type'], undefined);
    assert.equal(captured[1].headers.origin, undefined);
});

test('http-client cancels body on non-2xx responses (429/500/404/403)', async () => {
    for (const status of [404, 429, 500, 403]) {
        let cancelled = false;
        const client = createPlayStoreHttpClient({
            maxRetries: 0,
            fetchImpl: async () => ({
                status,
                headers: new Headers(),
                bodyUsed: false,
                body: { cancel: async () => { cancelled = true; } },
            }),
        });
        await assert.rejects(
            () => client.get('https://play.google.com/store/apps/details?id=com.spotify.music'),
        );
        assert.equal(cancelled, true, `expected body cancel on HTTP ${status}`);
    }
});

test('readResponseTextWithCap enforces streaming byte cap via Content-Length and reader', async () => {
    let clCancelled = false;
    const oversizedCl = {
        headers: new Headers({ 'content-length': '1000' }),
        bodyUsed: false,
        body: { cancel: async () => { clCancelled = true; } },
    };
    await assert.rejects(() => readResponseTextWithCap(oversizedCl, 500), PayloadTooLargeError);
    assert.equal(clCancelled, true);

    let streamCancelled = false;
    const chunks = [new Uint8Array(60), new Uint8Array(60)];
    let idx = 0;
    const streamRes = {
        headers: new Headers(),
        bodyUsed: false,
        body: {
            getReader: () => ({
                read: async () => (idx < chunks.length ? { done: false, value: chunks[idx++] } : { done: true, value: undefined }),
                cancel: async () => { streamCancelled = true; },
                releaseLock: () => {},
            }),
        },
    };
    await assert.rejects(() => readResponseTextWithCap(streamRes, 100), PayloadTooLargeError);
    assert.equal(streamCancelled, true);
});

test('http-client enforces AbortController timeout', async () => {
    const client = createPlayStoreHttpClient({
        timeoutMs: 30,
        maxRetries: 0,
        fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            });
        }),
    });

    await assert.rejects(
        () => client.get('https://play.google.com/store/apps/details?id=com.spotify.music'),
        (err) => err instanceof UpstreamError && /timed out/.test(err.message),
    );
});
