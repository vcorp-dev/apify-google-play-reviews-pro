import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
    DEFAULT_COUNTRY,
    DEFAULT_LANG,
    DEFAULT_SORT,
    MAX_APPS_PER_RUN,
    MAX_REVIEWS_PER_APP,
    SERVICE_NAME,
    SERVICE_VERSION,
    STANDBY_MAX_APPS,
    STANDBY_MAX_DELAY_MS,
    STANDBY_MAX_PAGES_TOTAL,
    STANDBY_MAX_RUNTIME_MS,
    STANDBY_MAX_TOTAL_REVIEWS,
    VALID_SORTS,
} from './config.js';
import { PlayStoreError } from './errors.js';
import { runGooglePlayPipeline } from './service.js';

/**
 * Creates a stateless Streamable HTTP MCP server exposing Google Play extraction tools.
 *
 * @param {{
 *   httpClient?: any,
 *   billing?: any,
 *   baseOrigin?: string,
 *   maxApps?: number,
 *   maxTotalReviews?: number,
 *   maxReviewsCap?: number,
 *   maxPagesTotal?: number,
 *   maxRuntimeMs?: number,
 *   maxDelayMs?: number,
 *   disallowStateKey?: boolean,
 *   signal?: AbortSignal,
 *   onBeforeRun?: () => void,
 * }} [options]
 */
export function createMcpServer(options = {}) {
    const server = new McpServer({
        name: SERVICE_NAME,
        version: SERVICE_VERSION,
    });

    const maxApps = options.maxApps ?? STANDBY_MAX_APPS;
    const maxTotalReviews = options.maxTotalReviews ?? STANDBY_MAX_TOTAL_REVIEWS;
    const maxPagesTotal = options.maxPagesTotal ?? STANDBY_MAX_PAGES_TOTAL;
    const maxRuntimeMs = options.maxRuntimeMs ?? STANDBY_MAX_RUNTIME_MS;
    const maxDelayMs = options.maxDelayMs ?? STANDBY_MAX_DELAY_MS;
    const effectiveTotalCap = typeof options.maxReviewsCap === 'number'
        ? Math.min(maxTotalReviews, Math.max(0, options.maxReviewsCap))
        : maxTotalReviews;

    server.registerTool(
        'get_google_play_reviews',
        {
            title: 'Get Google Play Reviews',
            description:
                'Extracts normalized Google Play Store reviews and app metadata for one or more Android package IDs (e.g. "com.spotify.music") or play.google.com app URLs. Zero proxy required.',
            inputSchema: {
                apps: z
                    .array(z.string().min(1))
                    .min(1)
                    .max(Math.min(MAX_APPS_PER_RUN, maxApps))
                    .describe(`Android package IDs or full https://play.google.com/store/apps/details?id=... URLs (max ${Math.min(MAX_APPS_PER_RUN, maxApps)}).`),
                maxReviewsPerApp: z
                    .number()
                    .int()
                    .min(0)
                    .max(Math.min(MAX_REVIEWS_PER_APP, effectiveTotalCap))
                    .optional()
                    .describe(`Maximum deduplicated reviews per app (default: 40; total across apps capped at ${effectiveTotalCap}).`),
                country: z
                    .string()
                    .regex(/^[a-zA-Z]{2}$/)
                    .optional()
                    .describe('2-letter ISO country code passed as Google Play gl (default: "us").'),
                lang: z
                    .string()
                    .regex(/^[a-zA-Z]{2}([-_][a-zA-Z]{2,4})?$/)
                    .optional()
                    .describe('Language code passed as Google Play hl (default: "en").'),
                sort: z
                    .enum(/** @type {[string, ...string[]]} */ (VALID_SORTS))
                    .optional()
                    .describe('Review sort order: newest | relevant | rating (default: "newest").'),
                minRating: z.number().int().min(1).max(5).optional().describe('Minimum star score (1-5).'),
                maxRating: z.number().int().min(1).max(5).optional().describe('Maximum star score (1-5).'),
                includeAppSummary: z.boolean().optional().describe('Include parsed app metadata summary (default: true).'),
            },
        },
        async (args) => {
            try {
                options.onBeforeRun?.();
                const appCount = Math.max(1, args.apps.length);
                const perAppLimit = Math.floor(effectiveTotalCap / appCount);
                const requestedMax = args.maxReviewsPerApp ?? Math.min(40, perAppLimit);
                const cappedMax = Math.min(requestedMax, perAppLimit);

                const result = await runGooglePlayPipeline(
                    {
                        apps: args.apps,
                        maxReviewsPerApp: cappedMax,
                        country: args.country ?? DEFAULT_COUNTRY,
                        lang: args.lang ?? DEFAULT_LANG,
                        sort: args.sort ?? DEFAULT_SORT,
                        minRating: args.minRating,
                        maxRating: args.maxRating,
                        includeAppSummary: args.includeAppSummary ?? true,
                    },
                    {
                        httpClient: options.httpClient,
                        billing: options.billing,
                        baseOrigin: options.baseOrigin,
                        chargeActorStart: true,
                        collectRecords: true,
                        throwOnSingleAppError: true,
                        maxApps,
                        maxTotalReviews: effectiveTotalCap,
                        maxPagesTotal,
                        maxRuntimeMs,
                        maxDelayMs,
                        disallowStateKey: options.disallowStateKey ?? true,
                        signal: options.signal,
                    },
                );

                const hasBillingFailure = Boolean(result.runSummary.chargeError || result.runSummary.budgetLimitReached);
                const payload = JSON.stringify({
                    appSummaries: result.appSummaries,
                    reviews: result.reviews,
                    runSummary: result.runSummary,
                });

                if (hasBillingFailure) {
                    const reason = result.runSummary.chargeError
                        ? `[BILLING_ERROR] ${result.runSummary.chargeError}`
                        : '[CHARGE_LIMIT_REACHED] Apify Actor charge limit reached.';
                    return {
                        isError: true,
                        content: [
                            { type: 'text', text: reason },
                            { type: 'text', text: payload },
                        ],
                    };
                }

                return {
                    content: [{ type: 'text', text: payload }],
                };
            } catch (err) {
                const message = err instanceof PlayStoreError
                    ? `[${err.code}] ${err.message}`
                    : (err?.message || 'Unexpected error executing get_google_play_reviews.');
                return {
                    isError: true,
                    content: [{ type: 'text', text: message }],
                };
            }
        },
    );

    server.registerTool(
        'get_google_play_app',
        {
            title: 'Get Google Play App Metadata',
            description:
                'Fetches Google Play Store app metadata (title, developer, rating, installs, ratingsCount, reviewsCount, star histogram, genre, version, updated) for an Android package ID or Play Store URL.',
            inputSchema: {
                app: z
                    .string()
                    .min(1)
                    .describe('Android package ID (e.g. "com.spotify.music") or https://play.google.com/store/apps/details?id=... URL.'),
                country: z
                    .string()
                    .regex(/^[a-zA-Z]{2}$/)
                    .optional()
                    .describe('2-letter ISO country code passed as Google Play gl (default: "us").'),
                lang: z
                    .string()
                    .regex(/^[a-zA-Z]{2}([-_][a-zA-Z]{2,4})?$/)
                    .optional()
                    .describe('Language code passed as Google Play hl (default: "en").'),
            },
        },
        async ({ app, country, lang }) => {
            try {
                options.onBeforeRun?.();
                const result = await runGooglePlayPipeline(
                    {
                        apps: [app],
                        maxReviewsPerApp: 0,
                        country: country ?? DEFAULT_COUNTRY,
                        lang: lang ?? DEFAULT_LANG,
                        includeAppSummary: true,
                    },
                    {
                        httpClient: options.httpClient,
                        billing: options.billing,
                        baseOrigin: options.baseOrigin,
                        chargeActorStart: true,
                        collectRecords: true,
                        throwOnSingleAppError: true,
                        maxApps: 1,
                        maxTotalReviews: 0,
                        maxPagesTotal: 1,
                        maxRuntimeMs,
                        maxDelayMs,
                        disallowStateKey: options.disallowStateKey ?? true,
                        signal: options.signal,
                    },
                );

                const hasBillingFailure = Boolean(result.runSummary.chargeError || result.runSummary.budgetLimitReached);
                const payload = JSON.stringify({
                    summary: result.appSummaries[0] ?? null,
                    runSummary: result.runSummary,
                });

                if (hasBillingFailure) {
                    const reason = result.runSummary.chargeError
                        ? `[BILLING_ERROR] ${result.runSummary.chargeError}`
                        : '[CHARGE_LIMIT_REACHED] Apify Actor charge limit reached.';
                    return {
                        isError: true,
                        content: [
                            { type: 'text', text: reason },
                            { type: 'text', text: payload },
                        ],
                    };
                }

                return {
                    content: [{ type: 'text', text: payload }],
                };
            } catch (err) {
                const message = err instanceof PlayStoreError
                    ? `[${err.code}] ${err.message}`
                    : (err?.message || 'Unexpected error executing get_google_play_app.');
                return {
                    isError: true,
                    content: [{ type: 'text', text: message }],
                };
            }
        },
    );

    return server;
}
