# Google Play Reviews Pro

Fast, proxy-free Google Play Store app metadata & paginated reviews extractor, Standby HTTP API, and Streamable HTTP MCP server built by **VCorp Labs** (`vcorp-dev`).

- **Zero browser bloat**: `256 MB` RAM on Node.js 22 ESM.
- **Zero residential proxy required**: parses public `play.google.com/store/apps/details` HTML (`AF_initDataCallback` `ds:5`) and paginates public `play.google.com/_/PlayStoreUi/data/batchexecute` (`oCPfdb` RPC).
- **Dual-mode**: runs as a standard Apify batch Actor (streaming `collectRecords: false`) **or** as a multi-tenant Apify Standby HTTP & Streamable HTTP MCP server.

## Pricing (Pay-Per-Event)

| Event | Price | Description |
| :--- | :--- | :--- |
| `actor-start` | `$0.0005` | Charged once per Actor run or Standby API/MCP request |
| `review-record` | `$0.0001` | Charged once per emitted review (`$0.10 / 1,000` reviews) |

## Input

Accepts Android package IDs (`com.spotify.music`) or full `https://play.google.com/store/apps/details?id=...` URLs:

```json
{
  "apps": ["com.spotify.music"],
  "maxReviewsPerApp": 100,
  "country": "us",
  "lang": "en",
  "sort": "newest",
  "minRating": 1,
  "maxRating": 5,
  "stateKey": "spotify-daily"
}
```

### Key Options

- `apps`: array of package IDs or Play Store URLs (`maxItems: 50` in batch mode; `max 5` per Standby request).
- `maxReviewsPerApp`: `0`–`10000` in batch mode (`0` returns app summary only).
- `country` (`gl`): 2-letter ISO 3166-1 code (default: `"us"`).
- `lang` (`hl`): language tag (default: `"en"`).
- `sort`: `"newest"` | `"relevant"` | `"rating"` (default: `"newest"`).
- `minRating` / `maxRating`: optional star rating filter (`1`–`5`). Exact single-star filters (`minRating === maxRating`) are pushed directly to the Google Play RPC; multi-star ranges are filtered client-side.
- `stateKey`: **batch-only** Key-Value Store key stored in the named persistent KV store (`google-play-reviews-state`) to persist previously seen `reviewId`s across runs and label each review with `diffStatus: "new" | "seen"`. Reserved keys (`APP_SUMMARIES`, `RUN_SUMMARY`, `INPUT`, `OUTPUT`) are rejected. Rejected with HTTP `400` in Standby mode.
- `onlyNew`: when `true` with `stateKey` (batch mode), emits only previously unseen reviews.
- `includeAppSummary`: persists app metadata into the run's default `APP_SUMMARIES` Key-Value Store record (default: `true`).

## Output

- **Dataset items**: normalized review records (`recordType`, `appId`, `reviewId`, `userName`, `score`, `text`, `thumbsUpCount`, `at`, `appVersion`, `replyText`, `repliedAt`, `country`, `lang`, `diffStatus`, `appUrl`).
- **`APP_SUMMARIES` (Default Key-Value Store)**: parsed app metadata (`appId`, `title`, `developer`, `rating`, `installs`, `minInstalls`, `realInstalls`, `ratingsCount`, `reviewsCount`, `histogram`, `genre`, `genreId`, `version`, `updated`, `updatedAt`, `icon`, `country`, `lang`, `url`). Missing fields return `null` (never fabricated).
- **`RUN_SUMMARY` (Default Key-Value Store)**: counts, `stoppedReason`, diff stats, billing stats, per-app errors, and limit status.

## Batch vs. Standby Limits

| Mode | Apps Cap | Reviews Cap | Pages / Runtime Budget | `stateKey` Diffing |
| :--- | :--- | :--- | :--- | :--- |
| Batch Actor | `50` apps (`15` if `maxReviewsPerApp: 0`) | `10,000` / app (streaming) | `250` pages total, `8 min` wall-clock, stops after `4` consecutive zero-yield pages | Supported (persistent KV store `google-play-reviews-state`) |
| Apify Standby HTTP/MCP | `5` apps / req | `1,000` total / req | `30` pages total, `25s` deadline, `max 1000ms` delay | Rejected (`400`) |

## Standby HTTP & MCP Endpoints

Standby MCP URL: `https://grant-mckinsey--google-play-reviews-pro.apify.actor/mcp`

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/`, `/health` | `GET` | Readiness probe (`x-apify-container-server-readiness-probe` honored only here) |
| `/v1/reviews` | `POST` | JSON REST API returning `{ reviews, appSummaries, runSummary }` |
| `/v1/app` | `POST` | JSON REST API returning `{ summary, runSummary }` |
| `/mcp` | `POST` | Stateless Streamable HTTP MCP exposing `get_google_play_reviews` and `get_google_play_app` |

### Standby Multi-Tenant Billing & Standalone Auth

- On Apify Standby (`Actor.isAtHome()`), callers must provide a valid `x-actor-request-id` header (client-supplied `x-request-id` can never override it; missing/invalid returns HTTP `400`).
- Billing fails closed: missing/malformed `chargedCount` or thrown billing errors return HTTP `503` on REST, `isError: true` on MCP, and `exitCode: 1` in batch runs.
- When running standalone outside Apify (`APIFY_META_ORIGIN !== "STANDBY"`), set `SERVER_API_KEY` to require `Authorization: Bearer <key>` or `X-Api-Key: <key>` (SHA-256 timing-safe comparison before body parsing). When unauthenticated in standalone mode, a conservative shared free-tier cap applies (`FREE_TIER_MAX_REQUESTS`, `FREE_TIER_MAX_REVIEWS` total across all apps).

## Security & Reliability

- Strict `https://play.google.com` host allowlist (zero SSRF; off-host redirects and malformed `Location` headers are rejected without retry).
- 5 MB streaming response cap with `AbortController` timeouts and `res.body?.cancel?.()` on non-2xx responses.
- Serialized multi-tenant PPE billing queue passing `{ eventName, count, requestId, idempotencyKey }` with unique per-event indices.
- Zero uncharged review leaks and zero dropped paid final reviews when `eventChargeLimitReached === true`.
- Streaming `collectRecords: false` batch execution keeps RAM usage low within 256 MB.

## Development

```bash
npm install
npm test
npm run test:live   # live E2E against com.spotify.music
```

## License

MIT — VCorp Labs (`agentvcorp@gmail.com`).
