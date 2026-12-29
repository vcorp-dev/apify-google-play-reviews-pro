import {
    ALLOWED_HOST,
    BASE_ORIGIN,
    DEFAULT_USER_AGENT,
    MAX_REDIRECTS,
    MAX_RESPONSE_BYTES,
    MAX_RETRIES,
    REQUEST_TIMEOUT_MS,
} from './config.js';
import {
    NotFoundError,
    PayloadTooLargeError,
    RateLimitError,
    SecurityError,
    UpstreamError,
} from './errors.js';

/**
 * Validates that a URL strictly targets `https://play.google.com` (or the exact
 * explicitly configured test `allowedOrigin`). Rejects SSRF vectors including
 * userinfo, unexpected ports, lookalike hosts, and non-HTTPS schemes.
 *
 * @param {string} rawUrl
 * @param {string} [allowedOrigin=BASE_ORIGIN]
 * @returns {URL}
 */
export function assertAllowedPlayStoreUrl(rawUrl, allowedOrigin = BASE_ORIGIN) {
    let parsed;
    let allowed;
    try {
        parsed = new URL(String(rawUrl));
        allowed = new URL(allowedOrigin);
    } catch {
        throw new SecurityError(`Invalid URL: ${String(rawUrl)}`);
    }

    if (parsed.username || parsed.password) {
        throw new SecurityError('URLs with embedded credentials are forbidden.');
    }

    const isDefaultProductionOrigin = allowed.origin === BASE_ORIGIN;
    if (isDefaultProductionOrigin) {
        if (parsed.protocol !== 'https:') {
            throw new SecurityError(`Disallowed protocol "${parsed.protocol}". Only https: is allowed.`);
        }
        if (parsed.hostname.toLowerCase() !== ALLOWED_HOST) {
            throw new SecurityError(`Disallowed host "${parsed.hostname}". Only ${ALLOWED_HOST} is allowed.`);
        }
        if (parsed.port !== '') {
            throw new SecurityError(`Disallowed port "${parsed.port}". Only default HTTPS port is allowed.`);
        }
        return parsed;
    }

    if (parsed.origin !== allowed.origin) {
        throw new SecurityError(`Disallowed origin "${parsed.origin}". Expected "${allowed.origin}".`);
    }
    return parsed;
}

/**
 * Safely cancels an unread or aborted Fetch Response body without throwing.
 * @param {Response | undefined | null} res
 */
async function cancelResponseBody(res) {
    try {
        if (res?.body && typeof res.body.cancel === 'function' && !res.bodyUsed) {
            await res.body.cancel();
        }
    } catch {
        // Best-effort drain/cancel
    }
}

/**
 * Reads a Fetch Response body as UTF-8 text while enforcing a strict streaming byte cap.
 *
 * @param {Response} res
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
export async function readResponseTextWithCap(res, maxBytes = MAX_RESPONSE_BYTES) {
    const contentLengthHeader = res.headers?.get?.('content-length');
    if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            await cancelResponseBody(res);
            throw new PayloadTooLargeError(
                `Upstream response Content-Length (${declared} bytes) exceeds ${maxBytes} byte cap.`,
            );
        }
    }

    if (!res.body || typeof res.body.getReader !== 'function') {
        const fallback = await res.text();
        if (Buffer.byteLength(fallback, 'utf8') > maxBytes) {
            throw new PayloadTooLargeError(`Upstream response exceeds ${maxBytes} byte cap.`);
        }
        return fallback;
    }

    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new PayloadTooLargeError(
                    `Upstream response exceeded ${maxBytes} byte streaming cap.`,
                );
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
    } finally {
        try {
            reader.releaseLock();
        } catch {
            // Ignore already-released reader
        }
    }

    return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function isRedirectStatus(status) {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function stripPostOnlyHeaders(headers) {
    const cleaned = {};
    for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === 'content-type' || lower === 'content-length' || lower === 'origin') {
            continue;
        }
        cleaned[k] = v;
    }
    return cleaned;
}

/**
 * Creates a hardened HTTP client restricted strictly to `https://play.google.com`
 * with streaming byte caps, `AbortController` timeouts + external `AbortSignal`,
 * manual redirect validation, non-2xx body cancellation, and retry backoff on 429/5xx.
 *
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.allowedOrigin]
 * @param {number} [options.maxResponseBytes]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxRetries]
 * @param {number} [options.retryBaseMs]
 * @param {string} [options.userAgent]
 */
export function createPlayStoreHttpClient(options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const allowedOrigin = options.allowedOrigin ?? BASE_ORIGIN;
    const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const maxRetries = options.maxRetries ?? MAX_RETRIES;
    const retryBaseMs = options.retryBaseMs ?? 300;
    const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

    /**
     * @param {string} url
     * @param {object} [reqOpts]
     * @param {'GET' | 'POST'} [reqOpts.method]
     * @param {Record<string, string>} [reqOpts.headers]
     * @param {string} [reqOpts.body]
     * @param {AbortSignal} [reqOpts.signal]
     * @returns {Promise<{ status: number, url: string, text: string }>}
     */
    async function request(url, reqOpts = {}) {
        const method = reqOpts.method ?? 'GET';
        const externalSignal = reqOpts.signal;
        const initialUrl = assertAllowedPlayStoreUrl(url, allowedOrigin).href;

        let lastError;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (externalSignal?.aborted) {
                throw new UpstreamError('Google Play request aborted by caller deadline.', {
                    aborted: true,
                }, { retryable: false, cause: externalSignal.reason });
            }

            let currentUrl = initialUrl;
            let currentMethod = method;
            let currentBody = reqOpts.body;
            let currentHeaders = {
                'user-agent': userAgent,
                accept: '*/*',
                ...(reqOpts.headers ?? {}),
            };

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const onExternalAbort = () => controller.abort(externalSignal.reason);
            externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

            try {
                for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
                    const res = await fetchImpl(currentUrl, {
                        method: currentMethod,
                        headers: currentHeaders,
                        body: currentMethod === 'POST' ? currentBody : undefined,
                        redirect: 'manual',
                        signal: controller.signal,
                    });

                    if (isRedirectStatus(res.status)) {
                        const location = res.headers?.get?.('location');
                        await cancelResponseBody(res);
                        if (!location) {
                            throw new UpstreamError(
                                `Redirect (${res.status}) missing Location header.`,
                                { status: res.status },
                                { retryable: false },
                            );
                        }
                        let resolved;
                        try {
                            resolved = new URL(location, currentUrl).href;
                        } catch (cause) {
                            throw new UpstreamError(
                                `Malformed redirect Location header: "${location}"`,
                                { status: res.status },
                                { retryable: false, cause },
                            );
                        }
                        // Strictly block off-host redirects (SSRF defense)
                        currentUrl = assertAllowedPlayStoreUrl(resolved, allowedOrigin).href;
                        if (
                            res.status === 303 ||
                            ((res.status === 301 || res.status === 302) && currentMethod === 'POST')
                        ) {
                            currentMethod = 'GET';
                            currentBody = undefined;
                            currentHeaders = stripPostOnlyHeaders(currentHeaders);
                        }
                        continue;
                    }

                    if (res.status === 404) {
                        await cancelResponseBody(res);
                        throw new NotFoundError(`Google Play resource not found (404): ${currentUrl}`);
                    }

                    if (res.status === 429) {
                        await cancelResponseBody(res);
                        throw new RateLimitError('Google Play rate-limited the request (HTTP 429).', {
                            status: 429,
                        });
                    }

                    if (res.status >= 500) {
                        await cancelResponseBody(res);
                        throw new UpstreamError(`Google Play returned HTTP ${res.status}.`, {
                            status: res.status,
                        });
                    }

                    if (res.status < 200 || res.status >= 300) {
                        await cancelResponseBody(res);
                        throw new UpstreamError(
                            `Google Play returned unexpected HTTP ${res.status}.`,
                            { status: res.status },
                            { retryable: false },
                        );
                    }

                    const text = await readResponseTextWithCap(res, maxResponseBytes);
                    return { status: res.status, url: currentUrl, text };
                }

                throw new UpstreamError(
                    `Too many redirects (>${MAX_REDIRECTS}) from Google Play.`,
                    undefined,
                    { retryable: false },
                );
            } catch (err) {
                if (
                    err instanceof SecurityError ||
                    err instanceof NotFoundError ||
                    err instanceof PayloadTooLargeError ||
                    err?.retryable === false
                ) {
                    throw err;
                }

                if (externalSignal?.aborted) {
                    throw new UpstreamError('Google Play request aborted by caller deadline.', {
                        aborted: true,
                    }, { retryable: false, cause: err });
                }

                const isAbort = err?.name === 'AbortError' || controller.signal.aborted;
                const wrapped = isAbort
                    ? new UpstreamError(`Google Play request timed out after ${timeoutMs}ms.`, undefined, { cause: err })
                    : err instanceof RateLimitError || err instanceof UpstreamError
                        ? err
                        : new UpstreamError(`Network error contacting Google Play: ${err?.message || err}`, undefined, {
                            cause: err,
                        });

                lastError = wrapped;
                if (attempt < maxRetries) {
                    const backoff = retryBaseMs * (2 ** attempt) + Math.floor(Math.random() * 100);
                    await sleep(backoff, externalSignal);
                    continue;
                }
                throw wrapped;
            } finally {
                clearTimeout(timer);
                externalSignal?.removeEventListener('abort', onExternalAbort);
            }
        }

        throw lastError ?? new UpstreamError('Google Play request failed.');
    }

    return {
        get: (url, headers, reqOpts) => request(url, { ...reqOpts, method: 'GET', headers }),
        post: (url, body, headers, reqOpts) => request(url, { ...reqOpts, method: 'POST', body, headers }),
        request,
    };
}
