import {
    DEFAULT_COUNTRY,
    DEFAULT_DELAY_MS,
    DEFAULT_LANG,
    DEFAULT_MAX_PAGES_TOTAL,
    DEFAULT_MAX_RUNTIME_MS,
    DEFAULT_PAGE_SIZE,
    DEFAULT_SORT,
    MAX_APPS_PER_RUN,
    MAX_DELAY_MS,
    MAX_PAGES_PER_APP,
    MAX_PAGE_SIZE,
    MAX_REVIEWS_PER_APP,
    MAX_STATE_IDS_PER_APP,
    MAX_SUMMARY_ONLY_APPS,
    MAX_TOTAL_STATE_IDS,
    MAX_ZERO_YIELD_PAGES,
    PPE_EVENTS,
    RESERVED_STATE_KEYS,
    VALID_SORTS,
} from './config.js';
import { createBillingController } from './billing.js';
import { PlayStoreError, ValidationError } from './errors.js';
import { createPlayStoreHttpClient } from './http-client.js';
import {
    buildAppUrl,
    buildReviewsBatchExecuteRequest,
    extractWizTokens,
    normalizeAppId,
    normalizeCountry,
    normalizeLang,
    parseAppSummary,
    parseReviewsBatchExecuteResponse,
} from './parser.js';

const STATE_KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function sleep(ms, signal) {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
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

function enforceTotalStateCap(stateObj) {
    const entries = Object.entries(stateObj);
    let total = 0;
    for (const [, ids] of entries) {
        if (Array.isArray(ids)) total += ids.length;
    }
    if (total <= MAX_TOTAL_STATE_IDS) return stateObj;

    // Trim proportionally from the oldest entries in largest arrays first
    const copy = {};
    for (const [k, ids] of entries) {
        copy[k] = Array.isArray(ids) ? [...ids] : [];
    }
    const perAppFairCap = Math.max(100, Math.floor(MAX_TOTAL_STATE_IDS / Math.max(1, entries.length)));
    let remainingTotal = 0;
    for (const k of Object.keys(copy)) {
        if (copy[k].length > perAppFairCap) {
            copy[k] = copy[k].slice(copy[k].length - perAppFairCap);
        }
        remainingTotal += copy[k].length;
    }
    if (remainingTotal > MAX_TOTAL_STATE_IDS) {
        let excess = remainingTotal - MAX_TOTAL_STATE_IDS;
        for (const k of Object.keys(copy)) {
            if (excess <= 0) break;
            const cut = Math.min(copy[k].length, excess);
            copy[k] = copy[k].slice(cut);
            excess -= cut;
        }
    }
    return copy;
}

/**
 * Validates and normalizes pipeline input.
 * @param {any} rawInput
 * @param {{
 *   maxApps?: number,
 *   maxDelayMs?: number,
 *   maxTotalReviews?: number,
 *   disallowStateKey?: boolean,
 * }} [limits]
 */
export function normalizePipelineInput(rawInput, limits = {}) {
    if (!rawInput || typeof rawInput !== 'object') {
        throw new ValidationError('Input must be a JSON object.');
    }

    const maxApps = limits.maxApps ?? MAX_APPS_PER_RUN;
    const maxDelayMs = limits.maxDelayMs ?? MAX_DELAY_MS;

    const rawApps = Array.isArray(rawInput.apps)
        ? rawInput.apps
        : (typeof rawInput.appId === 'string' ? [rawInput.appId] : []);

    if (rawApps.length === 0) {
        throw new ValidationError('Input "apps" must be a non-empty array of package IDs or Play Store URLs.');
    }
    if (rawApps.length > maxApps) {
        throw new ValidationError(`Input "apps" exceeds maximum of ${maxApps} apps per run/request.`);
    }

    const seenAppIds = new Set();
    const apps = [];
    for (const item of rawApps) {
        const appId = normalizeAppId(item);
        if (!seenAppIds.has(appId)) {
            seenAppIds.add(appId);
            apps.push(appId);
        }
    }

    const country = normalizeCountry(rawInput.country ?? DEFAULT_COUNTRY);
    const lang = normalizeLang(rawInput.lang ?? DEFAULT_LANG);

    const sort = String(rawInput.sort ?? DEFAULT_SORT).trim().toLowerCase();
    if (!VALID_SORTS.includes(sort)) {
        throw new ValidationError(`Invalid sort "${rawInput.sort}". Must be one of: ${VALID_SORTS.join(', ')}.`);
    }

    let maxReviewsPerApp;
    if (rawInput.maxReviewsPerApp === undefined) {
        maxReviewsPerApp = 100;
    } else if (
        typeof rawInput.maxReviewsPerApp === 'number' &&
        Number.isInteger(rawInput.maxReviewsPerApp) &&
        rawInput.maxReviewsPerApp >= 0 &&
        rawInput.maxReviewsPerApp <= MAX_REVIEWS_PER_APP
    ) {
        maxReviewsPerApp = rawInput.maxReviewsPerApp;
    } else {
        throw new ValidationError(`maxReviewsPerApp must be an integer between 0 and ${MAX_REVIEWS_PER_APP}.`);
    }

    if (maxReviewsPerApp === 0 && apps.length > MAX_SUMMARY_ONLY_APPS) {
        throw new ValidationError(
            `Summary-only runs (maxReviewsPerApp=0) are capped at ${MAX_SUMMARY_ONLY_APPS} apps per run.`,
        );
    }

    if (
        typeof limits.maxTotalReviews === 'number' &&
        apps.length * maxReviewsPerApp > limits.maxTotalReviews
    ) {
        throw new ValidationError(
            `Requested total reviews (${apps.length} apps x ${maxReviewsPerApp} = ${apps.length * maxReviewsPerApp}) exceeds cap of ${limits.maxTotalReviews}.`,
        );
    }

    const minRating = rawInput.minRating === undefined || rawInput.minRating === null
        ? 1
        : Math.floor(Number(rawInput.minRating));
    const maxRating = rawInput.maxRating === undefined || rawInput.maxRating === null
        ? 5
        : Math.floor(Number(rawInput.maxRating));
    if (!Number.isFinite(minRating) || minRating < 1 || minRating > 5) {
        throw new ValidationError('minRating must be an integer between 1 and 5.');
    }
    if (!Number.isFinite(maxRating) || maxRating < 1 || maxRating > 5) {
        throw new ValidationError('maxRating must be an integer between 1 and 5.');
    }
    if (minRating > maxRating) {
        throw new ValidationError(`minRating (${minRating}) cannot be greater than maxRating (${maxRating}).`);
    }

    const pageSize = rawInput.pageSize === undefined
        ? DEFAULT_PAGE_SIZE
        : Math.floor(Number(rawInput.pageSize));
    if (!Number.isFinite(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
        throw new ValidationError(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
    }

    const delayMs = rawInput.delayMs === undefined
        ? DEFAULT_DELAY_MS
        : Math.floor(Number(rawInput.delayMs));
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > maxDelayMs) {
        throw new ValidationError(`delayMs must be an integer between 0 and ${maxDelayMs}.`);
    }

    let stateKey = null;
    if (rawInput.stateKey !== undefined && rawInput.stateKey !== null && String(rawInput.stateKey).trim() !== '') {
        if (limits.disallowStateKey) {
            throw new ValidationError('stateKey incremental diffing is only supported in batch Actor runs (not Standby HTTP/MCP).');
        }
        const candidate = String(rawInput.stateKey).trim();
        if (!STATE_KEY_RE.test(candidate)) {
            throw new ValidationError('stateKey must match ^[a-zA-Z0-9._-]{1,64}$.');
        }
        if (RESERVED_STATE_KEYS.includes(candidate.toUpperCase())) {
            throw new ValidationError(`stateKey "${candidate}" is reserved. Choose a different key.`);
        }
        stateKey = candidate;
    }

    const includeAppSummary = rawInput.includeAppSummary !== false;
    if (maxReviewsPerApp === 0 && !includeAppSummary) {
        throw new ValidationError('Nothing to extract: maxReviewsPerApp is 0 and includeAppSummary is false.');
    }

    return {
        apps,
        country,
        lang,
        sort,
        maxReviewsPerApp,
        minRating,
        maxRating,
        pageSize,
        delayMs,
        stateKey,
        onlyNew: Boolean(rawInput.onlyNew),
        includeAppSummary,
    };
}

/**
 * Core Google Play reviews & app metadata extraction pipeline.
 *
 * Guarantees:
 * - Zero uncharged leaks AND zero dropped paid final reviews on `eventChargeLimitReached === true`.
 * - Stops after `MAX_ZERO_YIELD_PAGES` (4) consecutive zero-yield pages per app.
 * - Enforces global `maxPagesTotal`, `maxRuntimeMs`, and optional `AbortSignal`.
 * - Commits delivered `nextState[appId]` in `finally` so mid-app `onReview` failures
 *   do not re-bill already-delivered reviews on retry.
 *
 * @param {any} rawInput
 * @param {object} [options]
 * @param {ReturnType<typeof createPlayStoreHttpClient>} [options.httpClient]
 * @param {ReturnType<typeof createBillingController> | ReturnType<ReturnType<typeof createBillingController>['forRequest']>} [options.billing]
 * @param {string} [options.baseOrigin]
 * @param {boolean} [options.chargeActorStart=true]
 * @param {boolean} [options.collectRecords=true]
 * @param {boolean} [options.throwOnSingleAppError=false]
 * @param {number} [options.maxApps]
 * @param {number} [options.maxDelayMs]
 * @param {number} [options.maxTotalReviews]
 * @param {number} [options.maxPagesTotal]
 * @param {number} [options.maxRuntimeMs]
 * @param {number} [options.maxZeroYieldPages]
 * @param {boolean} [options.disallowStateKey]
 * @param {AbortSignal} [options.signal]
 * @param {Record<string, string[]>} [options.previousState]
 * @param {(review: any) => Promise<void> | void} [options.onReview]
 * @param {(summary: any) => Promise<void> | void} [options.onAppSummary]
 * @param {(nextState: Record<string, string[]>) => void} [options.onStateUpdated]
 */
export async function runGooglePlayPipeline(rawInput, options = {}) {
    const input = normalizePipelineInput(rawInput, {
        maxApps: options.maxApps,
        maxDelayMs: options.maxDelayMs,
        maxTotalReviews: options.maxTotalReviews,
        disallowStateKey: options.disallowStateKey,
    });
    const httpClient = options.httpClient ?? createPlayStoreHttpClient({ allowedOrigin: options.baseOrigin });
    const billing = options.billing ?? createBillingController();
    const baseOrigin = options.baseOrigin;
    const collectRecords = options.collectRecords !== false;
    const chargeActorStart = options.chargeActorStart !== false;
    const throwOnSingleAppError = Boolean(options.throwOnSingleAppError);
    const maxPagesTotal = options.maxPagesTotal ?? DEFAULT_MAX_PAGES_TOTAL;
    const maxRuntimeMs = options.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS;
    const maxZeroYieldPages = options.maxZeroYieldPages ?? MAX_ZERO_YIELD_PAGES;
    const signal = options.signal;

    const previousState = options.previousState && typeof options.previousState === 'object'
        ? options.previousState
        : {};

    const startMs = Date.now();
    const startedAt = new Date(startMs).toISOString();
    const reviews = collectRecords ? [] : undefined;
    const appSummaries = [];
    const errors = [];
    const nextState = {};

    let emittedCount = 0;
    let newCount = 0;
    let seenCount = 0;
    let skippedSeenCount = 0;
    let budgetLimitReached = false;
    let chargeError = null;
    let stoppedReason = null;
    let pagesFetched = 0;
    let stateChanged = false;

    function buildMergedState() {
        if (!input.stateKey) return previousState;
        return enforceTotalStateCap({ ...previousState, ...nextState });
    }

    function checkGlobalBudget() {
        if (signal?.aborted) {
            stoppedReason = stoppedReason ?? 'aborted';
            return false;
        }
        if (pagesFetched >= maxPagesTotal) {
            stoppedReason = stoppedReason ?? 'max_pages_total';
            return false;
        }
        if (Date.now() - startMs >= maxRuntimeMs) {
            stoppedReason = stoppedReason ?? 'max_runtime';
            return false;
        }
        return true;
    }

    if (chargeActorStart) {
        const startCharge = await billing.charge(PPE_EVENTS.ACTOR_START, 1);
        if (startCharge.eventChargeLimitReached || startCharge.chargeError || startCharge.chargedCount < 1) {
            budgetLimitReached = Boolean(startCharge.eventChargeLimitReached);
            chargeError = startCharge.chargeError ?? null;
            stoppedReason = chargeError ? 'charge_error' : 'budget_limit';
            return {
                reviews: collectRecords ? [] : undefined,
                appSummaries: [],
                nextState: previousState,
                runSummary: {
                    startedAt,
                    finishedAt: new Date().toISOString(),
                    appsRequested: input.apps.length,
                    appsSucceeded: 0,
                    emittedReviews: 0,
                    pagesFetched: 0,
                    stoppedReason,
                    diff: input.stateKey
                        ? { stateKey: input.stateKey, newCount: 0, seenCount: 0, skippedSeenCount: 0 }
                        : null,
                    budgetLimitReached,
                    chargeError,
                    billing: billing.getStats(),
                    errors,
                },
            };
        }
    }

    const starFilter = input.minRating === input.maxRating ? input.minRating : null;
    const isClientRangeFilter = starFilter === null && (input.minRating > 1 || input.maxRating < 5);

    for (const appId of input.apps) {
        if (budgetLimitReached || chargeError || !checkGlobalBudget()) break;

        const prevIds = Array.isArray(previousState[appId]) ? previousState[appId] : [];
        const prevSet = new Set(prevIds);
        const updatedIds = input.stateKey ? [...prevIds] : null;
        const updatedSet = input.stateKey ? new Set(prevIds) : null;
        let appStateChanged = false;

        try {
            const detailUrl = buildAppUrl(appId, {
                country: input.country,
                lang: input.lang,
                baseOrigin,
            });
            const pageRes = await httpClient.get(
                detailUrl,
                { 'accept-language': `${input.lang},${input.lang.split('-')[0]};q=0.9,en;q=0.8` },
                { signal },
            );

            const wizTokens = extractWizTokens(pageRes.text);
            const summary = parseAppSummary(pageRes.text, {
                appId,
                country: input.country,
                lang: input.lang,
                baseOrigin,
            });

            if (input.includeAppSummary) {
                appSummaries.push(summary);
                await options.onAppSummary?.(summary);
            }

            if (input.maxReviewsPerApp > 0) {
                const seenInRun = new Set();
                let appEmitted = 0;
                let consecutiveZeroYield = 0;
                let token = null;

                for (let page = 0; page < MAX_PAGES_PER_APP; page++) {
                    if (appEmitted >= input.maxReviewsPerApp || budgetLimitReached || chargeError || !checkGlobalBudget()) {
                        break;
                    }

                    if (page > 0 && input.delayMs > 0) {
                        await sleep(input.delayMs, signal);
                        if (!checkGlobalBudget()) break;
                    }

                    const remaining = input.maxReviewsPerApp - appEmitted;
                    // Clamp RPC pageSize to remaining when no client-side rating range filtering is needed
                    const rpcPageSize = isClientRangeFilter
                        ? input.pageSize
                        : Math.max(1, Math.min(input.pageSize, remaining));

                    const rpcReq = buildReviewsBatchExecuteRequest({
                        appId,
                        sort: input.sort,
                        pageSize: rpcPageSize,
                        token,
                        starFilter,
                        fsid: wizTokens.fsid,
                        bl: wizTokens.bl,
                        lang: input.lang,
                        country: input.country,
                        baseOrigin,
                    });

                    const rpcRes = await httpClient.post(rpcReq.url, rpcReq.body, rpcReq.headers, { signal });
                    pagesFetched++;

                    const parsed = parseReviewsBatchExecuteResponse(rpcRes.text, {
                        appId,
                        country: input.country,
                        lang: input.lang,
                        baseOrigin,
                    });

                    if (parsed.reviews.length === 0) {
                        consecutiveZeroYield++;
                        if (consecutiveZeroYield >= maxZeroYieldPages || !parsed.nextToken) {
                            if (consecutiveZeroYield >= maxZeroYieldPages) {
                                stoppedReason = stoppedReason ?? 'zero_yield';
                            }
                            break;
                        }
                        if (parsed.nextToken === token) break;
                        token = parsed.nextToken;
                        continue;
                    }

                    const candidates = [];
                    for (const review of parsed.reviews) {
                        if (seenInRun.has(review.reviewId)) continue;
                        seenInRun.add(review.reviewId);

                        if (review.score !== null) {
                            if (review.score < input.minRating || review.score > input.maxRating) {
                                continue;
                            }
                        } else if (starFilter !== null || isClientRangeFilter) {
                            continue;
                        }

                        if (input.stateKey) {
                            const isSeen = prevSet.has(review.reviewId);
                            review.diffStatus = isSeen ? 'seen' : 'new';
                            if (isSeen && input.onlyNew) {
                                skippedSeenCount++;
                                continue;
                            }
                        }

                        candidates.push(review);
                        if (candidates.length >= remaining) break;
                    }

                    if (candidates.length === 0) {
                        consecutiveZeroYield++;
                        if (consecutiveZeroYield >= maxZeroYieldPages) {
                            stoppedReason = stoppedReason ?? 'zero_yield';
                            break;
                        }
                    } else {
                        consecutiveZeroYield = 0;

                        const chargeRes = await billing.charge(PPE_EVENTS.REVIEW_RECORD, candidates.length);
                        const allowedCount = Math.max(0, Math.min(candidates.length, chargeRes.chargedCount));

                        for (let i = 0; i < allowedCount; i++) {
                            const item = candidates[i];
                            if (collectRecords) {
                                reviews.push(item);
                            }
                            await options.onReview?.(item);
                            if (input.stateKey) {
                                if (item.diffStatus === 'new') {
                                    newCount++;
                                    if (!updatedSet.has(item.reviewId)) {
                                        updatedSet.add(item.reviewId);
                                        updatedIds.push(item.reviewId);
                                        appStateChanged = true;
                                        stateChanged = true;
                                    }
                                } else if (item.diffStatus === 'seen') {
                                    seenCount++;
                                }
                            }
                            appEmitted++;
                            emittedCount++;
                        }

                        if (chargeRes.chargeError) {
                            chargeError = chargeRes.chargeError;
                            stoppedReason = 'charge_error';
                            break;
                        }
                        if (chargeRes.eventChargeLimitReached || allowedCount < candidates.length) {
                            budgetLimitReached = true;
                            stoppedReason = 'budget_limit';
                            break;
                        }
                    }

                    if (!parsed.nextToken || parsed.nextToken === token) break;
                    token = parsed.nextToken;
                }
            }
        } catch (err) {
            if (throwOnSingleAppError && input.apps.length === 1) {
                throw err;
            }
            const info = {
                appId,
                code: err instanceof PlayStoreError ? err.code : 'APP_FETCH_ERROR',
                message: err?.message || String(err),
            };
            errors.push(info);
        } finally {
            if (input.stateKey && updatedIds && appStateChanged) {
                nextState[appId] = updatedIds.length > MAX_STATE_IDS_PER_APP
                    ? updatedIds.slice(updatedIds.length - MAX_STATE_IDS_PER_APP)
                    : updatedIds;
                options.onStateUpdated?.(buildMergedState());
            }
        }
    }

    const finalState = buildMergedState();

    return {
        reviews,
        appSummaries,
        nextState: finalState,
        runSummary: {
            startedAt,
            finishedAt: new Date().toISOString(),
            appsRequested: input.apps.length,
            appsSucceeded: input.apps.length - errors.length,
            emittedReviews: emittedCount,
            pagesFetched,
            stoppedReason,
            diff: input.stateKey
                ? {
                    stateKey: input.stateKey,
                    newCount,
                    seenCount,
                    skippedSeenCount,
                    stateChanged,
                }
                : null,
            budgetLimitReached,
            chargeError,
            billing: billing.getStats(),
            errors,
        },
    };
}
