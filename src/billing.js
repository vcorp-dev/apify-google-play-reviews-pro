import crypto from 'node:crypto';
import { Actor, log } from 'apify';
import { PPE_EVENTS } from './config.js';

/**
 * Creates a serialized, idempotent, fail-closed Pay-Per-Event (PPE) billing controller
 * suitable for both batch Actor runs and multi-tenant Apify Standby servers.
 *
 * Guarantees:
 * - Every `Actor.charge` call passes `{ eventName, count, requestId, idempotencyKey }`
 *   with a strictly unique monotonic `${idx}` embedded in `idempotencyKey`.
 * - All charge calls are serialized through a promise queue so concurrent
 *   requests cannot race on idempotency indices or overshoot budgets.
 * - Fails closed when `isAtHome || failClosed`: missing/non-numeric/non-finite
 *   `chargedCount` or thrown billing errors return `chargedCount: 0` and `chargeError`.
 * - Latches `limitReached = true` STRICTLY when `result?.eventChargeLimitReached === true`,
 *   while still returning exact `chargedCount` so paid final items are never dropped.
 * - Scoped Standby request handles (`forRequest(requestId)`) isolate charge-limit
 *   latching per tenant request.
 *
 * @param {object} [options]
 * @param {(opts: { eventName: string, count: number, requestId: string, idempotencyKey: string }) => Promise<{ chargedCount?: number, eventChargeLimitReached?: boolean }>} [options.chargeImpl]
 * @param {() => boolean} [options.isAtHomeImpl]
 * @param {boolean} [options.failClosed] Force fail-closed semantics regardless of `isAtHomeImpl`.
 */
export function createBillingController(options = {}) {
    const chargeImpl = options.chargeImpl ?? ((opts) => Actor.charge(opts));
    const isAtHomeImpl = options.isAtHomeImpl ?? (() => Actor.isAtHome());
    const forcedFailClosed = options.failClosed === true;

    let chargeSeq = 0;
    let queue = Promise.resolve();
    let globalLimitReached = false;
    const totalChargedByEvent = {
        [PPE_EVENTS.ACTOR_START]: 0,
        [PPE_EVENTS.REVIEW_RECORD]: 0,
    };

    /**
     * Enqueues a serialized billing operation.
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    function enqueue(fn) {
        const next = queue.then(fn, fn);
        queue = next.catch(() => {});
        return next;
    }

    /**
     * Creates a scoped billing handle bound to a single requestId (or batch run).
     *
     * @param {object} [scopeOpts]
     * @param {string} [scopeOpts.requestId]
     * @param {boolean} [scopeOpts.isolateLimit=false]
     */
    function createScope(scopeOpts = {}) {
        const requestId = scopeOpts.requestId || crypto.randomUUID();
        const isolateLimit = Boolean(scopeOpts.isolateLimit);
        let scopeLimitReached = false;
        const scopeChargedByEvent = {
            [PPE_EVENTS.ACTOR_START]: 0,
            [PPE_EVENTS.REVIEW_RECORD]: 0,
        };

        const isLimitReached = () => (isolateLimit ? scopeLimitReached : (globalLimitReached || scopeLimitReached));

        /**
         * @param {string} eventName
         * @param {number} [count=1]
         * @returns {Promise<{ chargedCount: number, eventChargeLimitReached: boolean, chargeError?: string, idempotencyKey?: string }>}
         */
        async function charge(eventName, count = 1) {
            const requested = Math.max(0, Math.floor(Number(count) || 0));
            if (requested === 0) {
                return { chargedCount: 0, eventChargeLimitReached: isLimitReached() };
            }

            return enqueue(async () => {
                if (isLimitReached()) {
                    return { chargedCount: 0, eventChargeLimitReached: true };
                }

                const idx = ++chargeSeq;
                const idempotencyKey = `${requestId}:${eventName}:${idx}:${requested}`;
                const isAtHome = Boolean(isAtHomeImpl());
                const strictFailClosed = isAtHome || forcedFailClosed;

                try {
                    const result = await chargeImpl({
                        eventName,
                        count: requested,
                        requestId,
                        idempotencyKey,
                    });

                    const hitLimit = result?.eventChargeLimitReached === true;
                    const hasValidCount =
                        typeof result?.chargedCount === 'number' &&
                        Number.isInteger(result.chargedCount) &&
                        result.chargedCount >= 0;

                    if (!hasValidCount) {
                        if (strictFailClosed) {
                            const msg = `Malformed PPE charge response for "${eventName}" (${idempotencyKey}): chargedCount must be a non-negative integer.`;
                            log.error(msg);
                            if (hitLimit) {
                                scopeLimitReached = true;
                                if (!isolateLimit) globalLimitReached = true;
                            }
                            return {
                                chargedCount: 0,
                                eventChargeLimitReached: hitLimit,
                                chargeError: msg,
                                idempotencyKey,
                            };
                        }
                        const localCount = hitLimit ? 0 : requested;
                        if (hitLimit) {
                            scopeLimitReached = true;
                            if (!isolateLimit) globalLimitReached = true;
                        }
                        scopeChargedByEvent[eventName] = (scopeChargedByEvent[eventName] || 0) + localCount;
                        totalChargedByEvent[eventName] = (totalChargedByEvent[eventName] || 0) + localCount;
                        return { chargedCount: localCount, eventChargeLimitReached: hitLimit, idempotencyKey };
                    }

                    if (strictFailClosed && requested > 0 && !hitLimit && result.chargedCount === 0) {
                        const msg = `PPE charge returned 0 chargedCount without eventChargeLimitReached for "${eventName}" (${idempotencyKey}).`;
                        log.error(msg);
                        return {
                            chargedCount: 0,
                            eventChargeLimitReached: false,
                            chargeError: msg,
                            idempotencyKey,
                        };
                    }

                    let chargedCount;
                    if (!strictFailClosed && !hitLimit && result.chargedCount === 0) {
                        // Local SDK outside PPE context returns { chargedCount: 0, eventChargeLimitReached: false }
                        chargedCount = requested;
                    } else {
                        chargedCount = Math.max(0, Math.min(requested, result.chargedCount));
                    }

                    if (hitLimit) {
                        scopeLimitReached = true;
                        if (!isolateLimit) {
                            globalLimitReached = true;
                        }
                    }

                    scopeChargedByEvent[eventName] = (scopeChargedByEvent[eventName] || 0) + chargedCount;
                    totalChargedByEvent[eventName] = (totalChargedByEvent[eventName] || 0) + chargedCount;

                    return {
                        chargedCount,
                        eventChargeLimitReached: hitLimit,
                        idempotencyKey,
                    };
                } catch (err) {
                    const msg = err?.message || String(err);
                    if (!strictFailClosed) {
                        log.debug(`Local PPE charge skipped for "${eventName}" (${idempotencyKey}): ${msg}`);
                        scopeChargedByEvent[eventName] = (scopeChargedByEvent[eventName] || 0) + requested;
                        totalChargedByEvent[eventName] = (totalChargedByEvent[eventName] || 0) + requested;
                        return {
                            chargedCount: requested,
                            eventChargeLimitReached: false,
                            idempotencyKey,
                        };
                    }

                    log.error(
                        `PPE charge failed on Apify platform for "${eventName}" (count=${requested}, key=${idempotencyKey}): ${msg}`,
                    );
                    return {
                        chargedCount: 0,
                        eventChargeLimitReached: false,
                        chargeError: msg,
                        idempotencyKey,
                    };
                }
            });
        }

        return {
            requestId,
            charge,
            isLimitReached,
            getStats: () => ({
                requestId,
                limitReached: isLimitReached(),
                chargedByEvent: { ...scopeChargedByEvent },
            }),
        };
    }

    const defaultScope = createScope({ isolateLimit: false });

    return {
        charge: defaultScope.charge,
        isLimitReached: defaultScope.isLimitReached,
        getStats: () => ({
            limitReached: globalLimitReached,
            chargedByEvent: { ...totalChargedByEvent },
        }),
        forRequest: (requestId) => createScope({ requestId, isolateLimit: true }),
    };
}
