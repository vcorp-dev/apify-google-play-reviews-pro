import {
    ALLOWED_HOST,
    APP_DETAILS_PATH,
    BASE_ORIGIN,
    BATCHEXECUTE_PATH,
    DEFAULT_COUNTRY,
    DEFAULT_LANG,
    DEFAULT_PAGE_SIZE,
    REVIEWS_RPC_ID,
    SORT_MODES,
} from './config.js';
import { SecurityError, UpstreamError, ValidationError } from './errors.js';

const PACKAGE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
const COUNTRY_RE = /^[a-zA-Z]{2}$/;
const LANG_RE = /^[a-zA-Z]{2}([-_][a-zA-Z]{2,4})?$/;

const NAMED_HTML_ENTITIES = Object.freeze({
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
});

function decodeHtmlEntities(str) {
    if (typeof str !== 'string' || !str.includes('&')) return str;
    return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity) => {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
                ? String.fromCodePoint(code)
                : full;
        }
        if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
                ? String.fromCodePoint(code)
                : full;
        }
        return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
    });
}

function extractMetaContent(html, propertyName) {
    if (typeof html !== 'string' || !html) return null;
    const metaTagRe = /<meta\b[^>]*>/gi;
    const target = propertyName.toLowerCase();
    let tagMatch;
    while ((tagMatch = metaTagRe.exec(html)) !== null) {
        const tag = tagMatch[0];
        const propMatch = tag.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
        const propVal = (propMatch?.[1] ?? propMatch?.[2] ?? propMatch?.[3] ?? '').toLowerCase();
        if (propVal !== target) continue;
        const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
        const rawContent = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3];
        if (rawContent !== undefined) {
            return decodeHtmlEntities(rawContent).trim();
        }
    }
    return null;
}

/**
 * Validates and normalizes an Android package ID or full Google Play Store URL.
 * Rejects non-Play-Store URLs, credentials, custom ports, extra path segments, and malformed IDs.
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeAppId(raw) {
    if (typeof raw !== 'string') {
        throw new ValidationError('App identifier must be a non-empty string.');
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new ValidationError('App identifier cannot be empty.');
    }

    if (trimmed.includes('://')) {
        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            throw new ValidationError(`Invalid Play Store URL: "${trimmed}"`);
        }
        if (parsed.protocol !== 'https:') {
            throw new SecurityError(`Only https://play.google.com URLs are allowed (got "${parsed.protocol}").`);
        }
        if (parsed.username || parsed.password || parsed.port !== '') {
            throw new SecurityError('Play Store URLs must not contain credentials or custom ports.');
        }
        if (parsed.hostname.toLowerCase() !== ALLOWED_HOST) {
            throw new SecurityError(`Disallowed host "${parsed.hostname}". Expected "${ALLOWED_HOST}".`);
        }
        if (parsed.pathname !== APP_DETAILS_PATH && parsed.pathname !== `${APP_DETAILS_PATH}/`) {
            throw new ValidationError(`URL path must be "${APP_DETAILS_PATH}" (got "${parsed.pathname}").`);
        }
        const id = parsed.searchParams.get('id')?.trim();
        if (!id || !PACKAGE_ID_RE.test(id)) {
            throw new ValidationError(`Missing or invalid "id" query parameter in Play Store URL: "${trimmed}"`);
        }
        return id;
    }

    if (!PACKAGE_ID_RE.test(trimmed)) {
        throw new ValidationError(`Invalid Android package ID: "${trimmed}"`);
    }
    return trimmed;
}

/**
 * Validates ISO 3166-1 country code (`gl`).
 * @param {string} [country]
 * @returns {string}
 */
export function normalizeCountry(country = DEFAULT_COUNTRY) {
    const val = String(country ?? DEFAULT_COUNTRY).trim().toLowerCase();
    if (!COUNTRY_RE.test(val)) {
        throw new ValidationError(`Invalid country code "${country}". Expected 2-letter ISO code (e.g. "us").`);
    }
    return val;
}

/**
 * Validates language tag (`hl`).
 * @param {string} [lang]
 * @returns {string}
 */
export function normalizeLang(lang = DEFAULT_LANG) {
    const val = String(lang ?? DEFAULT_LANG).trim().replace('_', '-');
    if (!LANG_RE.test(val)) {
        throw new ValidationError(`Invalid language code "${lang}". Expected tag like "en" or "pt-BR".`);
    }
    return val;
}

/**
 * Builds canonical Google Play app detail URL.
 * @param {string} appId
 * @param {{ lang?: string, country?: string, baseOrigin?: string }} [opts]
 * @returns {string}
 */
export function buildAppUrl(appId, opts = {}) {
    const baseOrigin = opts.baseOrigin ?? BASE_ORIGIN;
    const url = new URL(APP_DETAILS_PATH, baseOrigin);
    url.searchParams.set('id', appId);
    url.searchParams.set('hl', opts.lang ?? DEFAULT_LANG);
    url.searchParams.set('gl', opts.country ?? DEFAULT_COUNTRY);
    return url.href;
}

/**
 * Extracts `f.sid` (`FdrFJe`) and `bl` (`cfb2h`) session tokens from Play Store HTML.
 *
 * @param {string} html
 * @returns {{ fsid: string | null, bl: string | null }}
 */
export function extractWizTokens(html) {
    if (typeof html !== 'string' || !html) {
        return { fsid: null, bl: null };
    }
    const fsid = html.match(/"FdrFJe"\s*:\s*"([^"]+)"/)?.[1] ?? null;
    const bl = html.match(/"cfb2h"\s*:\s*"([^"]+)"/)?.[1] ?? null;
    return { fsid, bl };
}

/**
 * Finds the end index of the enclosing `AF_initDataCallback(...)` / `</script>` region
 * starting at `fromIdx` so a missing `data:` field NEVER bleeds into adjacent blocks.
 */
function findCallbackBoundary(html, fromIdx) {
    const scriptClose = html.indexOf('</script>', fromIdx);
    const nextCallback = html.indexOf('AF_initDataCallback(', fromIdx + 1);
    let boundary = html.length;
    if (scriptClose !== -1 && scriptClose < boundary) boundary = scriptClose;
    if (nextCallback !== -1 && nextCallback < boundary) boundary = nextCallback;
    return boundary;
}

/**
 * Extracts and parses a JSON payload from Google's `AF_initDataCallback({ key: '<key>', ..., data:<json>, sideChannel: ... });`
 * script blocks. Bounded strictly to the matching callback block so missing `data:`
 * in one block (e.g. `ds:5`) never bleeds into a sibling block (e.g. `ds:6`).
 *
 * @param {string} html
 * @param {string} [key='ds:5']
 * @returns {any | null}
 */
export function extractInitDataBlock(html, key = 'ds:5') {
    if (typeof html !== 'string' || !html) return null;
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const markerRe = new RegExp(`AF_initDataCallback\\(\\s*\\{\\s*key\\s*:\\s*['"]${escapedKey}['"]`);
    const match = markerRe.exec(html);
    if (!match) return null;

    const boundary = findCallbackBoundary(html, match.index);
    const slice = html.slice(match.index, boundary);

    const dataMatch = /\bdata\s*:\s*/.exec(slice);
    if (!dataMatch) return null;

    const start = match.index + dataMatch.index + dataMatch[0].length;
    if (start >= boundary) return null;
    const opener = html[start];
    if (opener !== '[' && opener !== '{') return null;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < boundary; i++) {
        const ch = html[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '[' || ch === '{') {
            depth++;
        } else if (ch === ']' || ch === '}') {
            depth--;
            if (depth === 0) {
                const jsonStr = html.slice(start, i + 1);
                try {
                    return JSON.parse(jsonStr);
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}

/**
 * Converts Google Play timestamp tuple `[seconds, nanos?]` to ISO-8601 string.
 * @param {unknown} tuple
 * @returns {string | null}
 */
export function playTimestampToIso(tuple) {
    if (!Array.isArray(tuple) || typeof tuple[0] !== 'number' || !Number.isFinite(tuple[0])) {
        return null;
    }
    const seconds = tuple[0];
    const nanos = typeof tuple[1] === 'number' && Number.isFinite(tuple[1]) ? tuple[1] : 0;
    const ms = Math.round(seconds * 1000 + nanos / 1_000_000);
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function asFiniteNumber(val) {
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function asNonEmptyString(val) {
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

/**
 * Parses app metadata summary from Google Play app detail HTML (`AF_initDataCallback` `ds:5`),
 * with OpenGraph meta fallback for title. Missing fields are returned as `null` (never fabricated).
 *
 * Indices verified live against Google Play Store (2026):
 * - title:        app[0][0]
 * - installs:     app[13] = [displayStr, minInstalls, realInstalls, shortStr]
 * - ratings:      app[51] = [[scoreStr, score], [null, s1, s2, s3, s4, s5], [cntStr, cnt], [revStr, rev]]
 * - developer:    app[68][0]
 * - genre:        app[79][0][0] = [genreName, linkMeta, genreId]
 * - icon:         app[95][0][3][2]
 * - version:      app[140][0][0][0]
 * - updated:      app[145][0] = [dateStr, [seconds, nanos]]
 *
 * @param {string} html
 * @param {{ appId: string, country?: string, lang?: string, baseOrigin?: string }} meta
 */
export function parseAppSummary(html, meta) {
    const country = meta.country ?? DEFAULT_COUNTRY;
    const lang = meta.lang ?? DEFAULT_LANG;
    const url = buildAppUrl(meta.appId, { country, lang, baseOrigin: meta.baseOrigin });

    const ds5 = extractInitDataBlock(html, 'ds:5');
    const app = Array.isArray(ds5?.[1]?.[2]) ? ds5[1][2] : null;

    const ogTitleRaw = extractMetaContent(html, 'og:title');
    const ogTitle = ogTitleRaw
        ? ogTitleRaw.replace(/\s*-\s*Apps on Google Play\s*$/i, '').trim()
        : null;

    const rawRating = app ? asFiniteNumber(app[51]?.[0]?.[1]) : null;
    const rating = rawRating !== null ? Math.round(rawRating * 100) / 100 : null;

    const histArr = app && Array.isArray(app[51]?.[1]) ? app[51][1] : null;
    const histogram = histArr
        ? {
            1: asFiniteNumber(histArr[1]?.[1]) ?? 0,
            2: asFiniteNumber(histArr[2]?.[1]) ?? 0,
            3: asFiniteNumber(histArr[3]?.[1]) ?? 0,
            4: asFiniteNumber(histArr[4]?.[1]) ?? 0,
            5: asFiniteNumber(histArr[5]?.[1]) ?? 0,
        }
        : null;

    return {
        appId: meta.appId,
        title: (app ? asNonEmptyString(app[0]?.[0]) : null) ?? ogTitle,
        developer: app ? asNonEmptyString(app[68]?.[0]) : null,
        rating,
        installs: app ? asNonEmptyString(app[13]?.[0]) : null,
        minInstalls: app ? asFiniteNumber(app[13]?.[1]) : null,
        realInstalls: app ? asFiniteNumber(app[13]?.[2]) : null,
        ratingsCount: app ? asFiniteNumber(app[51]?.[2]?.[1]) : null,
        reviewsCount: app ? asFiniteNumber(app[51]?.[3]?.[1]) : null,
        histogram,
        genre: app ? asNonEmptyString(app[79]?.[0]?.[0]?.[0]) : null,
        genreId: app ? asNonEmptyString(app[79]?.[0]?.[0]?.[2]) : null,
        version: app ? asNonEmptyString(app[140]?.[0]?.[0]?.[0]) : null,
        updated: app ? asNonEmptyString(app[145]?.[0]?.[0]) : null,
        updatedAt: app ? playTimestampToIso(app[145]?.[0]?.[1]) : null,
        icon: app ? asNonEmptyString(app[95]?.[0]?.[3]?.[2]) : null,
        country,
        lang,
        url,
    };
}

/**
 * Builds the `POST /_/PlayStoreUi/data/batchexecute` request for `oCPfdb` reviews pagination.
 *
 * @param {object} opts
 * @param {string} opts.appId
 * @param {'newest' | 'relevant' | 'rating'} [opts.sort='newest']
 * @param {number} [opts.pageSize=40]
 * @param {string | null} [opts.token=null]
 * @param {number | null} [opts.starFilter=null] Exact star rating (1-5) pushed to RPC
 * @param {string | null} [opts.fsid=null]
 * @param {string | null} [opts.bl=null]
 * @param {string} [opts.lang='en']
 * @param {string} [opts.country='us']
 * @param {string} [opts.baseOrigin=BASE_ORIGIN]
 */
export function buildReviewsBatchExecuteRequest(opts) {
    const baseOrigin = opts.baseOrigin ?? BASE_ORIGIN;
    const sort = opts.sort ?? 'newest';
    const sortCode = SORT_MODES[sort];
    if (!sortCode) {
        throw new ValidationError(`Invalid sort mode "${sort}". Expected one of: ${Object.keys(SORT_MODES).join(', ')}.`);
    }

    const pageSize = Math.max(1, Math.min(150, Math.floor(opts.pageSize ?? DEFAULT_PAGE_SIZE)));
    const lang = opts.lang ?? DEFAULT_LANG;
    const country = opts.country ?? DEFAULT_COUNTRY;
    const starFilter = opts.starFilter >= 1 && opts.starFilter <= 5
        ? [null, Math.floor(opts.starFilter)]
        : [];

    const innerPayload = [
        null,
        [2, sortCode, [pageSize, null, opts.token ?? null], null, starFilter],
        [opts.appId, 7],
    ];
    const fReq = JSON.stringify([[[REVIEWS_RPC_ID, JSON.stringify(innerPayload), null, 'generic']]]);

    const url = new URL(BATCHEXECUTE_PATH, baseOrigin);
    url.searchParams.set('rpcids', REVIEWS_RPC_ID);
    url.searchParams.set('source-path', APP_DETAILS_PATH);
    url.searchParams.set('hl', lang);
    url.searchParams.set('gl', country);
    url.searchParams.set('rt', 'c');
    if (opts.fsid) url.searchParams.set('f.sid', opts.fsid);
    if (opts.bl) url.searchParams.set('bl', opts.bl);

    const refererUrl = buildAppUrl(opts.appId, { lang, country, baseOrigin });
    const body = new URLSearchParams({ 'f.req': fReq }).toString();

    return {
        url: url.href,
        body,
        headers: {
            'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
            origin: baseOrigin,
            referer: refererUrl,
        },
    };
}

/**
 * Normalizes a single raw `oCPfdb` review array into a stable schema.
 *
 * @param {any} raw
 * @param {{ appId: string, country: string, lang: string, baseOrigin?: string }} meta
 */
export function normalizeReview(raw, meta) {
    if (!Array.isArray(raw) || typeof raw[0] !== 'string' || !raw[0].trim()) {
        return null;
    }

    const scoreRaw = asFiniteNumber(raw[2]);
    const score = scoreRaw !== null && scoreRaw >= 1 && scoreRaw <= 5
        ? Math.round(scoreRaw)
        : null;

    const replyArr = Array.isArray(raw[7]) ? raw[7] : null;
    const replyText = replyArr ? asNonEmptyString(replyArr[1]) : null;
    const repliedAt = replyArr ? playTimestampToIso(replyArr[2]) : null;

    const thumbsRaw = asFiniteNumber(raw[6]);

    return {
        recordType: 'review',
        appId: meta.appId,
        reviewId: raw[0].trim(),
        userName: asNonEmptyString(raw[1]?.[0]),
        score,
        text: typeof raw[4] === 'string' ? raw[4] : '',
        thumbsUpCount: thumbsRaw !== null ? Math.max(0, Math.floor(thumbsRaw)) : 0,
        at: playTimestampToIso(raw[5]),
        appVersion: asNonEmptyString(raw[10]),
        replyText,
        repliedAt,
        country: meta.country,
        lang: meta.lang,
        diffStatus: null,
        appUrl: buildAppUrl(meta.appId, {
            country: meta.country,
            lang: meta.lang,
            baseOrigin: meta.baseOrigin,
        }),
    };
}

/**
 * Parses Google Play's `batchexecute` framed response (`)]}'` prefix + length-prefixed JSON lines)
 * and extracts normalized reviews and pagination token for `oCPfdb`.
 *
 * @param {string} rawText
 * @param {{ appId: string, country: string, lang: string, baseOrigin?: string }} meta
 * @returns {{ reviews: Array<ReturnType<typeof normalizeReview>>, nextToken: string | null }}
 */
export function parseReviewsBatchExecuteResponse(rawText, meta) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new UpstreamError('Empty batchexecute response from Google Play.');
    }

    const cleaned = rawText.replace(/^\)\]\}'\s*/, '');
    const lines = cleaned.split('\n');

    let payload = null;
    let foundEnvelope = false;

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('[')) continue;

        let outer;
        try {
            outer = JSON.parse(trimmed);
        } catch {
            continue;
        }
        if (!Array.isArray(outer)) continue;

        for (const frame of outer) {
            if (!Array.isArray(frame) || frame[0] !== 'wrb.fr' || frame[1] !== REVIEWS_RPC_ID) {
                continue;
            }
            foundEnvelope = true;
            const innerStr = frame[2];
            if (typeof innerStr !== 'string') {
                if (frame[5]) {
                    throw new UpstreamError(
                        `Google Play RPC "${REVIEWS_RPC_ID}" returned error code: ${JSON.stringify(frame[5])}`,
                    );
                }
                return { reviews: [], nextToken: null };
            }
            try {
                payload = JSON.parse(innerStr);
            } catch (err) {
                throw new UpstreamError('Failed to parse inner batchexecute JSON payload.', undefined, { cause: err });
            }
            break;
        }
        if (payload !== null) break;
    }

    if (!foundEnvelope) {
        throw new UpstreamError(
            `Google Play batchexecute response missing "${REVIEWS_RPC_ID}" wrb.fr envelope (layout or RPC ID may have changed).`,
        );
    }

    const rawReviews = Array.isArray(payload?.[0]) ? payload[0] : [];
    const reviews = [];
    for (const item of rawReviews) {
        const normalized = normalizeReview(item, meta);
        if (normalized) reviews.push(normalized);
    }

    const rawNextToken = payload?.[1]?.[1];
    const nextToken = typeof rawNextToken === 'string' && rawNextToken.trim().length > 0
        ? rawNextToken.trim()
        : null;

    return { reviews, nextToken };
}
