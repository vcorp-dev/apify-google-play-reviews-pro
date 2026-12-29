#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Actor } from 'apify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
    BRAND,
    DEFAULT_FREE_TIER_MAX_REQUESTS,
    DEFAULT_FREE_TIER_MAX_REVIEWS,
    MAX_BODY_BYTES,
    SERVICE_NAME,
    SERVICE_VERSION,
    STANDBY_MAX_APPS,
    STANDBY_MAX_DELAY_MS,
    STANDBY_MAX_PAGES_TOTAL,
    STANDBY_MAX_RUNTIME_MS,
    STANDBY_MAX_TOTAL_REVIEWS,
} from './config.js';
import { createBillingController } from './billing.js';
import {
    AuthError,
    BillingError,
    PayloadTooLargeError,
    PaymentRequiredError,
    PlayStoreError,
    RateLimitError,
    ValidationError,
} from './errors.js';
import { createMcpServer } from './mcp-server.js';
import { normalizePipelineInput, runGooglePlayPipeline } from './service.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const CORS_HEADERS = Object.freeze({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, Mcp-Session-Id, Mcp-Protocol-Version, x-actor-request-id, x-request-id',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
});

function sha256Digest(value) {
    return crypto.createHash('sha256').update(String(value)).digest();
}

function timingSafeEqualStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    return crypto.timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function parseEnvNonNegInt(raw, fallback) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parseRequestUrl(req) {
    const rawPath = req.url || '/';
    try {
        const rawHost = typeof req.headers.host === 'string' && req.headers.host.trim()
            ? req.headers.host.trim()
            : 'localhost';
        return new URL(rawPath, `http://${rawHost}`);
    } catch {
        return new URL(rawPath, 'http://localhost');
    }
}

function extractPresentedKey(req) {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
        const token = auth.slice(7).trim();
        if (token) return token;
    }
    const xApiKey = req.headers['x-api-key'];
    if (typeof xApiKey === 'string' && xApiKey.trim()) {
        return xApiKey.trim();
    }
    return undefined;
}

/**
 * Resolves the billing request ID strictly preferring Apify's trusted `x-actor-request-id`.
 * Client-supplied `x-request-id` can NEVER override it in Standby mode.
 * In production Standby mode (`requireActorRequestId === true`), missing or malformed
 * `x-actor-request-id` fails closed with HTTP 400 (never fabricates a random UUID).
 */
export function resolveRequestId(req, { isStandby, requireActorRequestId }) {
    const actorReqIdRaw = req.headers['x-actor-request-id'];
    if (typeof actorReqIdRaw === 'string') {
        const cleaned = actorReqIdRaw.trim();
        if (REQUEST_ID_RE.test(cleaned)) {
            return cleaned;
        }
        if (isStandby && requireActorRequestId) {
            throw new ValidationError('Invalid x-actor-request-id header format.');
        }
    }

    if (isStandby) {
        if (requireActorRequestId) {
            throw new ValidationError('Missing required x-actor-request-id header in Apify Standby mode.');
        }
        // Local Standby test/dev only: never let client `x-request-id` impersonate another tenant ID
        return crypto.randomUUID();
    }

    const clientReqIdRaw = req.headers['x-request-id'];
    if (typeof clientReqIdRaw === 'string') {
        const cleaned = clientReqIdRaw.trim();
        if (REQUEST_ID_RE.test(cleaned)) {
            return cleaned;
        }
    }
    return crypto.randomUUID();
}

function drainRequest(req) {
    try {
        if (req && !req.readableEnded && !req.destroyed) {
            req.resume();
        }
    } catch {
        // Best-effort drain
    }
}

async function readJsonBody(req) {
    const chunks = [];
    let totalBytes = 0;

    for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
            drainRequest(req);
            throw new PayloadTooLargeError(`Request body exceeds ${MAX_BODY_BYTES} byte limit.`);
        }
        chunks.push(chunk);
    }

    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return undefined;

    try {
        return JSON.parse(raw);
    } catch {
        throw new ValidationError('Invalid JSON in request body.');
    }
}

function sendJson(res, statusCode, payload) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        ...CORS_HEADERS,
    });
    res.end(JSON.stringify(payload));
}

/**
 * Resolves the HTTP bind port prioritizing `PORT`, then `ACTOR_WEB_SERVER_PORT`,
 * then legacy `ACTOR_STANDBY_PORT`, defaulting to `3000`.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveServerPort(env = process.env) {
    const raw = env.PORT || env.ACTOR_WEB_SERVER_PORT || env.ACTOR_STANDBY_PORT || 3000;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3000;
}

/**
 * Creates a request-scoped AbortController that fires on either client disconnect
 * or overall Standby deadline.
 */
function createRequestDeadlineController(req, res, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort(new Error(`Standby request deadline (${timeoutMs}ms) exceeded.`));
    }, timeoutMs);
    const onClose = () => {
        if (!res.writableEnded) {
            controller.abort(new Error('Client closed connection.'));
        }
    };
    res.once('close', onClose);
    return {
        signal: controller.signal,
        cleanup: () => {
            clearTimeout(timer);
            res.removeListener('close', onClose);
        },
    };
}

/**
 * Creates the dual-mode Standby / Standalone HTTP server exposing:
 * - `GET /`, `GET /health` (readiness probe; `x-apify-container-server-readiness-probe` honored ONLY here)
 * - `POST /v1/reviews` (JSON REST API)
 * - `POST /v1/app` (JSON REST API for app metadata summary)
 * - `POST /mcp` (Stateless Streamable HTTP MCP server)
 *
 * @param {object} [options]
 * @param {boolean} [options.isStandby]
 * @param {boolean} [options.requireActorRequestId]
 * @param {string} [options.serverApiKey]
 * @param {any} [options.httpClient]
 * @param {string} [options.baseOrigin]
 * @param {ReturnType<typeof createBillingController>} [options.billing]
 * @param {number} [options.freeTierMaxRequests]
 * @param {number} [options.freeTierMaxReviews]
 * @param {number} [options.standbyMaxApps]
 * @param {number} [options.standbyMaxTotalReviews]
 * @param {number} [options.standbyMaxPagesTotal]
 * @param {number} [options.standbyMaxRuntimeMs]
 * @param {number} [options.standbyMaxDelayMs]
 * @param {NodeJS.ProcessEnv} [options.env]
 */
export function createHttpServer(options = {}) {
    const env = options.env ?? process.env;
    const isStandby = options.isStandby ?? env.APIFY_META_ORIGIN === 'STANDBY';
    const requireActorRequestId = options.requireActorRequestId ?? (isStandby && Actor.isAtHome());
    const rawKey = options.serverApiKey !== undefined ? options.serverApiKey : env.SERVER_API_KEY;
    const serverApiKey = typeof rawKey === 'string' && rawKey.trim() !== '' ? rawKey.trim() : undefined;
    const billing = options.billing ?? createBillingController({ failClosed: Actor.isAtHome() });

    const freeTierMaxRequests = options.freeTierMaxRequests !== undefined
        ? Math.max(0, Math.floor(Number(options.freeTierMaxRequests)))
        : parseEnvNonNegInt(env.FREE_TIER_MAX_REQUESTS, DEFAULT_FREE_TIER_MAX_REQUESTS);
    const freeTierMaxReviews = options.freeTierMaxReviews !== undefined
        ? Math.max(0, Math.floor(Number(options.freeTierMaxReviews)))
        : parseEnvNonNegInt(env.FREE_TIER_MAX_REVIEWS, DEFAULT_FREE_TIER_MAX_REVIEWS);

    const standbyMaxApps = options.standbyMaxApps ?? STANDBY_MAX_APPS;
    const standbyMaxTotalReviews = options.standbyMaxTotalReviews ?? STANDBY_MAX_TOTAL_REVIEWS;
    const standbyMaxPagesTotal = options.standbyMaxPagesTotal ?? STANDBY_MAX_PAGES_TOTAL;
    const standbyMaxRuntimeMs = options.standbyMaxRuntimeMs ?? STANDBY_MAX_RUNTIME_MS;
    const standbyMaxDelayMs = options.standbyMaxDelayMs ?? STANDBY_MAX_DELAY_MS;

    let sharedFreeTierUsed = 0;

    /**
     * Authenticates standalone requests BEFORE body parsing.
     * Does NOT increment free-tier quota yet — caller consumes quota only after
     * request JSON and input validation succeed!
     */
    function authorizeRequest(req) {
        if (isStandby) {
            return { authenticated: true, freeTierLimited: false, maxReviewsCap: undefined };
        }

        if (serverApiKey) {
            const presented = extractPresentedKey(req);
            if (!presented || !timingSafeEqualStr(presented, serverApiKey)) {
                drainRequest(req);
                throw new AuthError(
                    'Invalid or missing API key. Pass Authorization: Bearer <SERVER_API_KEY> or X-Api-Key.',
                );
            }
            return { authenticated: true, freeTierLimited: false, maxReviewsCap: undefined };
        }

        if (sharedFreeTierUsed >= freeTierMaxRequests) {
            drainRequest(req);
            throw new RateLimitError(
                `Standalone free-tier request cap reached (${freeTierMaxRequests}). Configure SERVER_API_KEY for unlimited access.`,
            );
        }
        return {
            authenticated: false,
            freeTierLimited: true,
            maxReviewsCap: freeTierMaxReviews,
        };
    }

    function consumeFreeTierQuota(authInfo) {
        if (!authInfo.freeTierLimited) return;
        if (sharedFreeTierUsed >= freeTierMaxRequests) {
            throw new RateLimitError(
                `Standalone free-tier request cap reached (${freeTierMaxRequests}). Configure SERVER_API_KEY for unlimited access.`,
            );
        }
        sharedFreeTierUsed++;
    }

    return http.createServer(async (req, res) => {
        try {
            const url = parseRequestUrl(req);

            if (req.method === 'OPTIONS') {
                if (!res.headersSent && !res.writableEnded) {
                    res.writeHead(204, CORS_HEADERS);
                    res.end();
                }
                return;
            }

            // Readiness probes (`x-apify-container-server-readiness-probe`) honored ONLY on GET / & GET /health
            if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
                const isReadinessProbe = Boolean(req.headers['x-apify-container-server-readiness-probe']);
                sendJson(res, 200, {
                    status: 'ok',
                    service: SERVICE_NAME,
                    version: SERVICE_VERSION,
                    brand: BRAND.name,
                    mode: isStandby ? 'standby' : 'standalone',
                    ...(isReadinessProbe ? { probe: 'ready' } : {}),
                    endpoints: {
                        health: '/health',
                        reviews: 'POST /v1/reviews',
                        app: 'POST /v1/app',
                        mcp: 'POST /mcp',
                    },
                });
                return;
            }

            if (url.pathname === '/v1/reviews') {
                if (req.method !== 'POST') {
                    sendJson(res, 405, {
                        error: {
                            code: 'METHOD_NOT_ALLOWED',
                            status: 405,
                            message: 'Method not allowed. Use POST /v1/reviews.',
                        },
                    });
                    return;
                }

                // Auth & trusted x-actor-request-id check BEFORE body parsing!
                const authInfo = authorizeRequest(req);
                const requestId = resolveRequestId(req, { isStandby, requireActorRequestId });
                const reqBilling = isStandby ? billing.forRequest(requestId) : billing;

                const body = await readJsonBody(req);
                if (!body || typeof body !== 'object') {
                    throw new ValidationError('Request body must be a JSON object with an "apps" array.');
                }

                const effectiveInput = { ...body };
                const effectiveTotalReviewsCap = authInfo.freeTierLimited
                    ? Math.min(standbyMaxTotalReviews, authInfo.maxReviewsCap)
                    : standbyMaxTotalReviews;

                // Validate input BEFORE consuming free-tier quota
                const rawAppsCount = Array.isArray(effectiveInput.apps)
                    ? effectiveInput.apps.length
                    : (typeof effectiveInput.appId === 'string' ? 1 : 0);
                if (rawAppsCount > 0) {
                    const perAppCap = Math.floor(effectiveTotalReviewsCap / rawAppsCount);
                    if (effectiveInput.maxReviewsPerApp === undefined) {
                        if (authInfo.freeTierLimited) {
                            effectiveInput.maxReviewsPerApp = perAppCap;
                        }
                    } else if (
                        typeof effectiveInput.maxReviewsPerApp === 'number' &&
                        Number.isInteger(effectiveInput.maxReviewsPerApp) &&
                        effectiveInput.maxReviewsPerApp >= 0
                    ) {
                        if (authInfo.freeTierLimited) {
                            effectiveInput.maxReviewsPerApp = Math.min(effectiveInput.maxReviewsPerApp, perAppCap);
                        }
                    }
                    // Invalid non-integer / string / null / negative values fall through to normalizePipelineInput -> 400
                }

                normalizePipelineInput(effectiveInput, {
                    maxApps: standbyMaxApps,
                    maxDelayMs: standbyMaxDelayMs,
                    maxTotalReviews: effectiveTotalReviewsCap,
                    disallowStateKey: isStandby,
                });

                consumeFreeTierQuota(authInfo);

                const deadline = createRequestDeadlineController(req, res, standbyMaxRuntimeMs);
                try {
                    const result = await runGooglePlayPipeline(effectiveInput, {
                        httpClient: options.httpClient,
                        billing: reqBilling,
                        baseOrigin: options.baseOrigin,
                        chargeActorStart: true,
                        collectRecords: true,
                        throwOnSingleAppError: true,
                        maxApps: standbyMaxApps,
                        maxDelayMs: standbyMaxDelayMs,
                        maxTotalReviews: effectiveTotalReviewsCap,
                        maxPagesTotal: standbyMaxPagesTotal,
                        maxRuntimeMs: standbyMaxRuntimeMs,
                        disallowStateKey: isStandby,
                        signal: deadline.signal,
                    });

                    if (result.runSummary.chargeError) {
                        throw new BillingError(
                            `Billing failed: ${result.runSummary.chargeError}`,
                            { billing: result.runSummary.billing },
                        );
                    }

                    if (result.runSummary.budgetLimitReached && result.reviews.length === 0) {
                        throw new PaymentRequiredError(
                            'Apify Actor charge limit reached before emitting review records.',
                            { billing: result.runSummary.billing },
                        );
                    }

                    sendJson(res, 200, {
                        reviews: result.reviews,
                        appSummaries: result.appSummaries,
                        runSummary: result.runSummary,
                    });
                } finally {
                    deadline.cleanup();
                }
                return;
            }

            if (url.pathname === '/v1/app') {
                if (req.method !== 'POST') {
                    sendJson(res, 405, {
                        error: {
                            code: 'METHOD_NOT_ALLOWED',
                            status: 405,
                            message: 'Method not allowed. Use POST /v1/app.',
                        },
                    });
                    return;
                }

                // Auth & trusted x-actor-request-id check BEFORE body parsing!
                const authInfo = authorizeRequest(req);
                const requestId = resolveRequestId(req, { isStandby, requireActorRequestId });
                const reqBilling = isStandby ? billing.forRequest(requestId) : billing;

                const body = await readJsonBody(req);
                const appTarget = body && typeof body === 'object'
                    ? (body.app ?? body.appId ?? (Array.isArray(body.apps) ? body.apps[0] : undefined))
                    : undefined;
                if (!appTarget || typeof appTarget !== 'string') {
                    throw new ValidationError('Request body must be a JSON object with an "app" (or "appId") string.');
                }

                const normalizedAppInput = {
                    apps: [appTarget],
                    country: body.country,
                    lang: body.lang,
                    maxReviewsPerApp: 0,
                    includeAppSummary: true,
                };
                normalizePipelineInput(normalizedAppInput, {
                    maxApps: 1,
                    maxDelayMs: standbyMaxDelayMs,
                    maxTotalReviews: 0,
                    disallowStateKey: true,
                });

                consumeFreeTierQuota(authInfo);

                const deadline = createRequestDeadlineController(req, res, standbyMaxRuntimeMs);
                try {
                    const result = await runGooglePlayPipeline(normalizedAppInput, {
                        httpClient: options.httpClient,
                        billing: reqBilling,
                        baseOrigin: options.baseOrigin,
                        chargeActorStart: true,
                        collectRecords: true,
                        throwOnSingleAppError: true,
                        maxApps: 1,
                        maxDelayMs: standbyMaxDelayMs,
                        maxTotalReviews: 0,
                        maxPagesTotal: 1,
                        maxRuntimeMs: standbyMaxRuntimeMs,
                        disallowStateKey: true,
                        signal: deadline.signal,
                    });

                    if (result.runSummary.chargeError) {
                        throw new BillingError(
                            `Billing failed: ${result.runSummary.chargeError}`,
                            { billing: result.runSummary.billing },
                        );
                    }

                    if (result.runSummary.budgetLimitReached && result.appSummaries.length === 0) {
                        throw new PaymentRequiredError(
                            'Apify Actor charge limit reached before fetching app metadata.',
                            { billing: result.runSummary.billing },
                        );
                    }

                    sendJson(res, 200, {
                        summary: result.appSummaries[0] ?? null,
                        runSummary: result.runSummary,
                    });
                } finally {
                    deadline.cleanup();
                }
                return;
            }

            if (url.pathname === '/mcp') {
                if (!res.headersSent) {
                    for (const [k, v] of Object.entries(CORS_HEADERS)) {
                        res.setHeader(k, v);
                    }
                }

                if (req.method !== 'POST') {
                    sendJson(res, 405, {
                        jsonrpc: '2.0',
                        error: {
                            code: -32000,
                            message: 'Method not allowed. Use POST /mcp for stateless Streamable HTTP MCP requests.',
                        },
                        id: null,
                    });
                    return;
                }

                // Auth & trusted x-actor-request-id check BEFORE body parsing!
                const authInfo = authorizeRequest(req);
                const requestId = resolveRequestId(req, { isStandby, requireActorRequestId });
                const reqBilling = isStandby ? billing.forRequest(requestId) : billing;

                const parsedBody = await readJsonBody(req);
                if (Array.isArray(parsedBody)) {
                    throw new ValidationError('JSON-RPC batch arrays are not supported on POST /mcp.');
                }

                const deadline = createRequestDeadlineController(req, res, standbyMaxRuntimeMs);
                const mcpServer = createMcpServer({
                    httpClient: options.httpClient,
                    billing: reqBilling,
                    baseOrigin: options.baseOrigin,
                    maxApps: standbyMaxApps,
                    maxTotalReviews: standbyMaxTotalReviews,
                    maxReviewsCap: authInfo.freeTierLimited ? authInfo.maxReviewsCap : standbyMaxTotalReviews,
                    maxPagesTotal: standbyMaxPagesTotal,
                    maxRuntimeMs: standbyMaxRuntimeMs,
                    maxDelayMs: standbyMaxDelayMs,
                    disallowStateKey: true,
                    signal: deadline.signal,
                    onBeforeRun: () => {
                        if (isStandby && reqBilling.isLimitReached()) {
                            throw new PaymentRequiredError(
                                'Apify Actor charge limit reached. Increase maxTotalChargeUsd to continue.',
                            );
                        }
                        // Consume free-tier quota only AFTER MCP Zod schema validation passes
                        consumeFreeTierQuota(authInfo);
                    },
                });
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: undefined,
                });

                res.on('close', () => {
                    deadline.cleanup();
                    transport.close().catch(() => {});
                    mcpServer.close().catch(() => {});
                });

                await mcpServer.connect(transport);
                await transport.handleRequest(req, res, parsedBody);
                return;
            }

            sendJson(res, 404, {
                error: {
                    code: 'NOT_FOUND',
                    status: 404,
                    message: `Route ${req.method} ${url.pathname} not found.`,
                },
            });
        } catch (err) {
            drainRequest(req);
            if (res.headersSent || res.writableEnded) return;
            if (err instanceof PlayStoreError) {
                sendJson(res, err.statusCode, err.toJSON());
                return;
            }
            sendJson(res, 500, {
                error: {
                    code: 'INTERNAL_ERROR',
                    status: 500,
                    message: err?.message || 'Unexpected server error.',
                },
            });
        }
    });
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
    const port = resolveServerPort(process.env);
    const host = process.env.HOST || '0.0.0.0';
    const server = createHttpServer();
    server.listen(port, host, () => {
        process.stdout.write(
            `[${SERVICE_NAME}] Listening on http://${host}:${port} (GET /health, POST /v1/reviews, POST /v1/app, POST /mcp)\n`,
        );
    });
}
