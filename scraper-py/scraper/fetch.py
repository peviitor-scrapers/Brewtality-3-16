"""HTTP with retry + full-jitter exponential backoff.

Transient failures (connection errors, timeouts, 429, 5xx, Cloudflare 52x) are
retried up to ``retry.maxAttempts`` times. ``Retry-After`` is honoured when
present, in both its forms (seconds or an HTTP date). 4xx and success are
returned to the caller unchanged. Backoff collapses to milliseconds under
pytest so the retry tests stay fast.

A 429 is not just another transient error: rate limiters (Workday in
particular, on the shared GitHub Actions IPs) keep refusing until the client
genuinely slows down, and full jitter can pick a delay close to 0. So a 429
without ``Retry-After`` gets its own, longer schedule
(``rateLimitBaseDelaySec`` * 2^n, "equal jitter": never below half the step,
capped at ``rateLimitMaxDelaySec``). See ai/RESILIENCE.md.

(A production scraper may prefer ``tenacity`` — this hand-rolled version keeps
the dependency surface small and the backoff logic trivially testable.)
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import random
import sys
import time

import requests

from .config import USER_AGENT, scraper

log = logging.getLogger("scraper.fetch")

_R = scraper["retry"]
# pytest is imported before any test module, so this is reliable at import time
# (PYTEST_CURRENT_TEST is only set during the call phase).
_IS_TEST = "pytest" in sys.modules or bool(os.environ.get("PYTEST_CURRENT_TEST"))

# Defaults keep an older derived scraper.json (without the newer keys) working.
_DEFAULT_RETRY_STATUS = [429, 500, 502, 503, 504, 520, 521, 522, 523, 524]

MAX_ATTEMPTS: int = 3 if _IS_TEST else int(_R.get("maxAttempts", 5))
BASE_DELAY: float = 0.001 if _IS_TEST else float(_R.get("baseDelaySec", 2.0))
MAX_DELAY: float = 0.01 if _IS_TEST else float(_R.get("maxDelaySec", 60.0))
RATE_LIMIT_BASE_DELAY: float = 0.002 if _IS_TEST else float(_R.get("rateLimitBaseDelaySec", 15.0))
RATE_LIMIT_MAX_DELAY: float = 0.02 if _IS_TEST else float(_R.get("rateLimitMaxDelaySec", 120.0))
RETRY_STATUS: set[int] = set(_R.get("retryStatus") or _DEFAULT_RETRY_STATUS)
TIMEOUT: float = float(scraper["requestTimeoutSec"])


def parse_retry_after(value: str | None, *, now: datetime | None = None) -> float | None:
    """Seconds to wait from a ``Retry-After`` header (delta-seconds or HTTP
    date), or ``None`` when absent / unparseable."""
    if not value:
        return None
    value = value.strip()
    try:
        secs = float(value)
        return secs if secs >= 0 else None
    except ValueError:
        pass
    try:
        when = parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError):
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(0.0, (when - (now or datetime.now(timezone.utc))).total_seconds())


def backoff_delay(attempt: int, retry_after: str | None = None, status: int | None = None) -> float:
    """Delay before retry number ``attempt + 1`` (``attempt`` is 0-based).

    * ``Retry-After`` wins when present (capped at the relevant max delay);
    * a 429 uses the longer rate-limit schedule with equal jitter;
    * anything else uses full-jitter exponential backoff.
    """
    rate_limited = status == 429
    cap = RATE_LIMIT_MAX_DELAY if rate_limited else MAX_DELAY
    secs = parse_retry_after(retry_after)
    if secs is not None:
        return min(secs, cap)
    if rate_limited:
        step = min(cap, RATE_LIMIT_BASE_DELAY * (2 ** attempt))
        return step / 2 + random.uniform(0, step / 2)
    ceiling = min(MAX_DELAY, BASE_DELAY * (2 ** attempt))
    return random.uniform(0, ceiling)


def request(method: str, url: str, *, label: str = "request", session: requests.Session | None = None,
            **kwargs) -> requests.Response:
    """``requests.request`` with retry/backoff. Raises the last error if every
    attempt fails; returns the response otherwise (including a final 5xx, so the
    caller's normal error handling still runs)."""
    sess = session or requests
    headers = {"User-Agent": USER_AGENT, **kwargs.pop("headers", {})}
    kwargs.setdefault("timeout", TIMEOUT)

    last_exc: Exception | None = None
    retry_after: str | None = None
    last_status: int | None = None

    for attempt in range(MAX_ATTEMPTS):
        if attempt > 0:
            delay = backoff_delay(attempt - 1, retry_after, last_status)
            log.info("%s: retry %d/%d after %.3fs (%s)", label, attempt, MAX_ATTEMPTS - 1, delay, last_exc)
            time.sleep(delay)

        try:
            resp = sess.request(method, url, headers=headers, **kwargs)
        except requests.RequestException as exc:
            last_exc = exc
            retry_after = None
            last_status = None
            continue

        if resp.status_code in RETRY_STATUS and attempt < MAX_ATTEMPTS - 1:
            retry_after = resp.headers.get("Retry-After")
            last_status = resp.status_code
            last_exc = requests.HTTPError(f"{label}: HTTP {resp.status_code}")
            continue

        return resp

    raise last_exc if last_exc else RuntimeError(f"{label}: exhausted retries")


def get(url: str, **kwargs) -> requests.Response:
    return request("GET", url, **kwargs)


def post(url: str, **kwargs) -> requests.Response:
    return request("POST", url, **kwargs)
