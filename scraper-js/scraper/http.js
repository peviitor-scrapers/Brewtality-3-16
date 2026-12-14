/**
 * HTTP with retry + backoff — the JS twin of scraper-py's `scraper/fetch.py`.
 * Generic: no company / site knowledge. Keep it in step with fetch.py.
 *
 * Transient failures (network errors, timeouts, 429, 5xx, Cloudflare 52x) are
 * retried. `Retry-After` is honoured in both forms (seconds or an HTTP date).
 * 4xx and success are handed back to the caller unchanged, so the existing
 * `if (!res.ok) throw` error messages stay intact.
 *
 * A 429 is not just another transient error: rate limiters (Workday in
 * particular, on the shared GitHub Actions IPs) keep refusing until the client
 * genuinely slows down, and full jitter can pick a delay close to 0. So a 429
 * without `Retry-After` gets its own, longer schedule
 * (`rateLimitBaseDelayMs` * 2^n, "equal jitter": never below half the step,
 * capped at `rateLimitMaxDelayMs`). See ai/RESILIENCE.md.
 *
 * Delays collapse to milliseconds under Jest so the retry tests stay fast.
 */

import fetch from "node-fetch";
import scraperConfig, { userAgent } from "./config/scraper.js";

const R = scraperConfig.retry || {};
const IS_TEST = Boolean(process.env.JEST_WORKER_ID);

// Defaults keep an older derived scraper.json (without a `retry` block) working.
const DEFAULT_RETRY_STATUS = [429, 500, 502, 503, 504, 520, 521, 522, 523, 524];

export const MAX_ATTEMPTS = IS_TEST ? 3 : Number(R.maxAttempts ?? 5);
export const BASE_DELAY_MS = IS_TEST ? 1 : Number(R.baseDelayMs ?? 2000);
export const MAX_DELAY_MS = IS_TEST ? 10 : Number(R.maxDelayMs ?? 60000);
export const RATE_LIMIT_BASE_DELAY_MS = IS_TEST ? 2 : Number(R.rateLimitBaseDelayMs ?? 15000);
export const RATE_LIMIT_MAX_DELAY_MS = IS_TEST ? 20 : Number(R.rateLimitMaxDelayMs ?? 120000);
export const RETRY_STATUS = new Set(R.retryStatus?.length ? R.retryStatus : DEFAULT_RETRY_STATUS);
const TIMEOUT_MS = Number(scraperConfig.requestTimeoutMs ?? 10000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Milliseconds to wait from a Retry-After header (delta-seconds or HTTP date),
 * or null when absent / unparseable.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined) return null;
  const v = String(value).trim();
  if (!v) return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) {
    const secs = Number(v);
    return secs >= 0 ? secs * 1000 : null;
  }
  const when = Date.parse(v);
  if (Number.isNaN(when)) return null;
  return Math.max(0, when - now);
}

/**
 * Delay before retry number `attempt + 1` (`attempt` is 0-based).
 * Retry-After wins (capped); a 429 uses the longer rate-limit schedule with
 * equal jitter; anything else uses full-jitter exponential backoff.
 */
export function backoffDelayMs(attempt, retryAfter = null, status = null) {
  const rateLimited = status === 429;
  const cap = rateLimited ? RATE_LIMIT_MAX_DELAY_MS : MAX_DELAY_MS;
  const fromHeader = parseRetryAfter(retryAfter);
  if (fromHeader !== null) return Math.min(fromHeader, cap);
  if (rateLimited) {
    const step = Math.min(cap, RATE_LIMIT_BASE_DELAY_MS * 2 ** attempt);
    return step / 2 + Math.random() * (step / 2);
  }
  return Math.random() * Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);
}

/**
 * fetch() with retry + backoff. Throws the last error if every attempt threw;
 * otherwise returns the response (including a final 5xx, so the caller's
 * normal error handling still runs). Each attempt gets a fresh timeout signal
 * unless the caller supplied its own.
 */
export async function fetchWithRetry(url, options = {}, label = "request") {
  let lastErr;
  let retryAfter = null;
  let lastStatus = null;
  const headers = { "User-Agent": userAgent, ...(options.headers || {}) };

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const delay = backoffDelayMs(attempt - 1, retryAfter, lastStatus);
      console.log(`  ${label}: retry ${attempt}/${MAX_ATTEMPTS - 1} after ${Math.round(delay)}ms (${lastErr?.message})`);
      await sleep(delay);
    }

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), ...options, headers });

      if (RETRY_STATUS.has(res.status) && attempt < MAX_ATTEMPTS - 1) {
        retryAfter = typeof res.headers?.get === "function" ? res.headers.get("retry-after") : null;
        lastStatus = res.status;
        lastErr = new Error(`${label}: HTTP ${res.status}`);
        continue;
      }

      return res;
    } catch (err) {
      retryAfter = null;
      lastStatus = null;
      lastErr = err;
    }
  }

  throw lastErr ?? new Error(`${label}: exhausted retries`);
}
