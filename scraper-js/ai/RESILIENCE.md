# Resilience — rate limits, API outages and 0-job runs

What the scraper does when something outside it breaks, and how a failed run
tells you **whose** problem it is. Written after the December 2026 fleet
failures: Workday 429s from the shared GitHub Actions IPs, `api.peviitor.ro`
503/521 outages, and careers sites that changed their markup (0 jobs).

## 1. Retry and backoff (`scraper/http.js`)

Every outbound request (careers listing, sitemap, ANOFM, `api.peviitor.ro`)
goes through one retry helper.

| Response | What happens |
|---|---|
| 2xx, 3xx, 4xx (except 429) | returned at once, no retry |
| 5xx, Cloudflare 520–524, timeout, connection error | full-jitter exponential backoff: random in `[0, min(maxDelay, baseDelay·2ⁿ)]` |
| **429** | **its own, longer schedule**: `rateLimitBaseDelay·2ⁿ` with equal jitter (never below half the step), capped at `rateLimitMaxDelay` — 15 s, 30 s, 60 s, 120 s by default |
| any of the above with `Retry-After` | the header wins (seconds **or** an HTTP date), capped at the max delay |

Why 429 is separate: a rate limiter keeps refusing until the client really
slows down. Full jitter can pick a delay close to 0, so the old code could
burn all its attempts in a few seconds and fail exactly like before.

Config (`scraper/config/scraper.json`, every key optional — older configs keep working):

```json
"retry": {
  "maxAttempts": 5,
  "baseDelayMs": 2000,
  "maxDelayMs": 60000,
  "rateLimitBaseDelayMs": 15000,
  "rateLimitMaxDelayMs": 120000,
  "retryStatus": [429, 500, 502, 503, 504, 520, 521, 522, 523, 524]
}
```

A site that still rate-limits after this: raise `pageDelayMs` (pause between
pages) and `rateLimitBaseDelayMs`.

## 2. API outage ≠ scraper bug

`scraper/api.js` turns a 5xx / 52x / connection failure that outlasts the retries
into **`ApiUnavailableError`** (a 4xx is still a normal error — that is a bug
on our side). The entry point maps it to **exit code 75**, and the
scrape workflow then:

- passes the step with a `::warning` annotation ("api.peviitor.ro unavailable");
- does **not** open an auto-heal issue;
- does **not** close an open auto-heal issue either (the scraper never got to
  prove it works again).

The next scheduled run catches up. If only the final confirmation read fails
(writes already succeeded), the run still ends OK and the summary says
"unknown (API unavailable)".

## 3. 0 jobs — the canary, now with a reason

The canary still aborts **before any write** when nothing was scraped (or
nothing survived validation). That is intentional and stays: a 0-job run is
almost always a broken scraper, and publishing nothing is better than
publishing garbage. What changed is that it now says **why**:

```
canary: 0 jobs scraped from all sources — aborting before any write …
listing URL:        https://careers.example.com/jobs
rendering mode:     static
listing error:      -
listing HTML bytes: 812
job cards parsed:   0
sitemap permalinks: 0
ANOFM jobs:         0
likely cause:       the page is almost empty -- the job list is probably built in JavaScript: set rendering.mode to "auto" or "browser"
```

| Seen | Likely cause printed |
|---|---|
| listing error with 429 | rate-limited even after backoff → raise the delays |
| listing error with 403 | bot protection → try `rendering.mode=browser` |
| listing error with 404/410 | careers URL moved → update `sources.listing` |
| other listing error | site down → check it, rerun |
| page < 2 KB | JS-rendered list → `rendering.mode` `auto`/`browser` |
| page loaded, 0 cards | markup changed → update selectors / parse layer |
| jobs found but all invalid | parser grabs the wrong elements; first validation reasons listed |

In GitHub Actions the same text goes to an `::error` annotation and to the
run's job summary, so it is visible without opening the log.

## 4. Exit codes and workflow outcome

| Exit | Meaning | Workflow |
|---|---|---|
| 0 | OK | green; closes an open auto-heal issue |
| 2 | canary (0 jobs) | red; auto-heal issue says "0 jobs (canary)" |
| 75 | `api.peviitor.ro` outage | green with warning; no issue opened or closed |
| other | crash | red; auto-heal issue says "scraper crashed" |
| (step never ran) | tests / install / company-core check failed | red; issue says "a pre-scrape step failed" |

## 5. Tests

tests/unit/http.test.js, tests/unit/resilience.test.js and tests/unit/api.test.js cover every row above with fakes (no network).
