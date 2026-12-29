export const SERVICE_NAME = 'google-play-reviews-pro';
export const SERVICE_VERSION = '1.0.0';

export const BRAND = Object.freeze({
    name: 'VCorp Labs',
    slug: 'vcorp-dev',
    email: 'agentvcorp@gmail.com',
});

export const ALLOWED_HOST = 'play.google.com';
export const BASE_ORIGIN = 'https://play.google.com';
export const APP_DETAILS_PATH = '/store/apps/details';
export const BATCHEXECUTE_PATH = '/_/PlayStoreUi/data/batchexecute';
export const REVIEWS_RPC_ID = 'oCPfdb';

export const SORT_MODES = Object.freeze({
    relevant: 1,
    newest: 2,
    rating: 3,
});
export const VALID_SORTS = Object.freeze(Object.keys(SORT_MODES));

export const PPE_EVENTS = Object.freeze({
    ACTOR_START: 'actor-start',
    REVIEW_RECORD: 'review-record',
});

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB streaming response cap
export const MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MB JSON request body cap
export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_REDIRECTS = 3;
export const MAX_RETRIES = 2;

export const MAX_APPS_PER_RUN = 50;
export const MAX_SUMMARY_ONLY_APPS = 15;
export const MAX_REVIEWS_PER_APP = 10_000;
export const MAX_PAGE_SIZE = 150;
export const DEFAULT_PAGE_SIZE = 40;
export const DEFAULT_DELAY_MS = 150;
export const MAX_DELAY_MS = 5_000;
export const MAX_PAGES_PER_APP = 500;
export const MAX_ZERO_YIELD_PAGES = 4;
export const DEFAULT_MAX_PAGES_TOTAL = 250;
export const DEFAULT_MAX_RUNTIME_MS = 480_000;

export const STANDBY_MAX_APPS = 5;
export const STANDBY_MAX_TOTAL_REVIEWS = 1_000;
export const STANDBY_MAX_PAGES_TOTAL = 30;
export const STANDBY_MAX_RUNTIME_MS = 25_000;
export const STANDBY_MAX_DELAY_MS = 1_000;

export const DEFAULT_STATE_STORE_NAME = 'google-play-reviews-state';
export const RESERVED_STATE_KEYS = Object.freeze(['APP_SUMMARIES', 'RUN_SUMMARY', 'INPUT', 'OUTPUT']);
export const MAX_STATE_IDS_PER_APP = 50_000;
export const MAX_TOTAL_STATE_IDS = 100_000;

export const DEFAULT_COUNTRY = 'us';
export const DEFAULT_LANG = 'en';
export const DEFAULT_SORT = 'newest';

export const DEFAULT_FREE_TIER_MAX_REQUESTS = 30;
export const DEFAULT_FREE_TIER_MAX_REVIEWS = 25;

export const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
