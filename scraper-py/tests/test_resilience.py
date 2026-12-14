"""Failure handling seen in the fleet (Dec 2026): Workday 429s, Cloudflare 52x /
503 outages of api.peviitor.ro, and 0-job runs. See ai/RESILIENCE.md."""

from datetime import datetime, timedelta, timezone
from email.utils import format_datetime

import pytest
import requests

from scraper import api, browser, company as company_validation, fetch, job_validator, main
from scraper.validate import CanaryError

from .test_fetch_retry import FakeSession


# --------------------------------------------------------------------------- fetch


def test_cloudflare_521_is_retried():
    sess = FakeSession([521, 200])
    assert fetch.request("GET", "http://x", session=sess).status_code == 200
    assert sess.calls == 2


def test_default_retry_status_covers_cloudflare_52x():
    assert {520, 521, 522, 523, 524} <= fetch.RETRY_STATUS


def test_429_without_retry_after_uses_the_longer_rate_limit_schedule():
    for attempt in range(4):
        step = min(fetch.RATE_LIMIT_MAX_DELAY, fetch.RATE_LIMIT_BASE_DELAY * 2 ** attempt)
        for _ in range(20):
            d = fetch.backoff_delay(attempt, None, 429)
            # equal jitter: never below half the step (full jitter could pick ~0)
            assert step / 2 <= d <= step


def test_429_delay_is_never_shorter_than_a_plain_5xx_step():
    assert fetch.RATE_LIMIT_BASE_DELAY > fetch.BASE_DELAY
    assert fetch.RATE_LIMIT_MAX_DELAY > fetch.MAX_DELAY


def test_retry_after_seconds_on_429_is_capped_at_the_rate_limit_max():
    assert fetch.backoff_delay(0, "9999", 429) == fetch.RATE_LIMIT_MAX_DELAY


def test_parse_retry_after_accepts_an_http_date():
    now = datetime(2026, 12, 11, 12, 0, 0, tzinfo=timezone.utc)
    header = format_datetime(now + timedelta(seconds=30), usegmt=True)
    assert fetch.parse_retry_after(header, now=now) == pytest.approx(30)


def test_parse_retry_after_past_date_is_zero_and_garbage_is_none():
    now = datetime(2026, 12, 11, 12, 0, 0, tzinfo=timezone.utc)
    assert fetch.parse_retry_after(format_datetime(now - timedelta(hours=1), usegmt=True), now=now) == 0
    assert fetch.parse_retry_after("soon") is None
    assert fetch.parse_retry_after(None) is None
    assert fetch.parse_retry_after("-5") is None


def test_the_429_schedule_is_used_between_attempts(monkeypatch):
    seen = []
    real = fetch.backoff_delay
    monkeypatch.setattr(fetch, "backoff_delay", lambda a, ra=None, st=None: seen.append(st) or real(a, ra, st))
    sess = FakeSession([429, 503, 200])
    fetch.request("GET", "http://x", session=sess)
    assert seen == [429, 503]


# --------------------------------------------------------------------------- api


def test_api_503_after_retries_is_api_unavailable(requests_mock):
    requests_mock.get(f"{api.API_BASE}/scraper/jobs/?cif=12345678&rows=500", status_code=503)
    with pytest.raises(api.ApiUnavailableError) as exc:
        api.query_solr("12345678")
    assert "HTTP 503" in str(exc.value)


def test_api_521_on_upload_is_api_unavailable(requests_mock):
    requests_mock.post(f"{api.API_BASE}/scraper/jobs/upload/", status_code=521)
    with pytest.raises(api.ApiUnavailableError):
        api.upsert_jobs([{"url": "https://x/1", "title": "T", "cif": "1"}])


def test_api_connection_error_is_api_unavailable(requests_mock):
    requests_mock.get(f"{api.API_BASE}/scraper/jobs/?cif=12345678&rows=500", exc=requests.ConnectionError)
    with pytest.raises(api.ApiUnavailableError):
        api.query_solr("12345678")


def test_api_4xx_is_still_a_normal_error_not_an_outage(requests_mock):
    requests_mock.post(f"{api.API_BASE}/scraper/jobs/upload/", status_code=400, text="bad payload")
    with pytest.raises(RuntimeError) as exc:
        api.upsert_jobs([{"url": "https://x/1", "title": "T", "cif": "1"}])
    assert not isinstance(exc.value, api.ApiUnavailableError)


def test_api_unavailable_is_still_a_runtime_error():
    # existing `except RuntimeError` callers keep working
    assert issubclass(api.ApiUnavailableError, RuntimeError)


# --------------------------------------------------------------------------- main / exit codes


@pytest.fixture
def offline(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    monkeypatch.setattr(api, "query_solr", lambda cif: {"numFound": 0, "docs": []})
    monkeypatch.setattr(api, "upsert_company", lambda doc: None)
    monkeypatch.setattr(main, "search_anofm", lambda cif: [])
    monkeypatch.setattr(
        job_validator, "validate_by_content",
        lambda url, **kw: {"url": url, "status": "active", "httpStatus": 200, "title": None, "error": None},
    )
    monkeypatch.setattr(
        company_validation, "validate_and_get_company",
        lambda **kw: {"status": "active", "company": "EXAMPLE CO", "cif": "12345678", "address": ""},
    )


def _jobs():
    return [{"url": "https://jobs.example.com/careers/x/", "title": "X"}]


def test_cli_returns_canary_exit_code_on_zero_jobs(monkeypatch, offline):
    monkeypatch.setattr(main, "scrape_careers", lambda: [])
    assert main.cli([]) == main.EXIT_CANARY


def test_cli_returns_api_down_exit_code_when_upload_hits_an_outage(monkeypatch, offline):
    monkeypatch.setattr(main, "scrape_careers", _jobs)

    def down(jobs):
        raise api.ApiUnavailableError("jobs upload", "HTTP 521")

    monkeypatch.setattr(api, "upsert_jobs", down)
    assert main.cli([]) == main.EXIT_API_DOWN


def test_cli_returns_api_down_exit_code_when_the_first_query_fails(monkeypatch, offline):
    def down(cif):
        raise api.ApiUnavailableError("jobs query", "HTTP 503")

    monkeypatch.setattr(api, "query_solr", down)
    assert main.cli([]) == main.EXIT_API_DOWN


def test_cli_ok_and_summary_survives_a_failed_confirmation_read(monkeypatch, offline):
    monkeypatch.setattr(main, "scrape_careers", _jobs)
    monkeypatch.setattr(api, "upsert_jobs", lambda jobs: None)
    calls = {"n": 0}

    def query(cif):
        calls["n"] += 1
        if calls["n"] > 1:
            raise api.ApiUnavailableError("jobs query", "HTTP 503")
        return {"numFound": 0, "docs": []}

    monkeypatch.setattr(api, "query_solr", query)
    assert main.cli([]) == main.EXIT_OK


def test_other_errors_still_crash(monkeypatch, offline):
    def boom():
        raise ValueError("bug")

    monkeypatch.setattr(main, "scrape_careers", boom)
    with pytest.raises(ValueError):
        main.cli([])


def test_gha_annotation_and_step_summary(monkeypatch, offline, tmp_path, capsys):
    summary = tmp_path / "summary.md"
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    monkeypatch.setattr(main, "scrape_careers", lambda: [])
    assert main.cli([]) == main.EXIT_CANARY
    out = capsys.readouterr().out
    assert "::error title=Canary: 0 jobs scraped::" in out
    assert "%0A" in out  # multi-line message escaped for the annotation
    assert "Canary: 0 jobs scraped" in summary.read_text()


# --------------------------------------------------------------------------- 0-job diagnostics


def test_canary_message_carries_the_scrape_diagnostics(monkeypatch, offline):
    def empty():
        main.SCRAPE_DIAG.update({"listing_url": "https://jobs.example.com/", "rendering_mode": "static",
                                 "html_bytes": 50000, "items_parsed": 0, "listing_error": None})
        return []

    monkeypatch.setattr(main, "scrape_careers", empty)
    with pytest.raises(CanaryError) as exc:
        main.run()
    msg = str(exc.value)
    assert "job cards parsed:   0" in msg
    assert "markup changed" in msg


def test_all_invalid_canary_lists_the_reasons(monkeypatch, offline):
    monkeypatch.setattr(main, "scrape_careers", lambda: [{"url": "not-a-url", "title": ""}])
    with pytest.raises(CanaryError) as exc:
        main.run()
    assert "failed validation" in str(exc.value)
    assert "title is empty" in str(exc.value)


@pytest.mark.parametrize("diag, expected", [
    ({"listing_error": "HTTPError: 429 Client Error"}, "rate-limited"),
    ({"listing_error": "HTTPError: 403 Forbidden"}, "bot protection"),
    ({"listing_error": "HTTPError: 404 Not Found"}, "no longer exists"),
    ({"listing_error": "ConnectionError: refused"}, "did not answer"),
    ({"html_bytes": 300, "rendering_mode": "static"}, "built in JavaScript"),
    ({"html_bytes": 90000, "rendering_mode": "static"}, "rendering.mode=\"auto\""),
    ({"html_bytes": 90000, "rendering_mode": "browser"}, "markup changed"),
])
def test_diagnose_zero_jobs_hints(diag, expected):
    assert expected in main.diagnose_zero_jobs(diag)


def test_scrape_careers_records_a_listing_error(monkeypatch):
    monkeypatch.setattr(main, "fetch_sitemap_job_urls", lambda: [])

    def fail(*a, **kw):
        raise requests.HTTPError("503 Server Error")

    monkeypatch.setattr(browser, "get_html", fail)
    assert main.scrape_careers() == []
    assert "503" in main.SCRAPE_DIAG["listing_error"]
    assert main.SCRAPE_DIAG["items_parsed"] == 0


def test_scrape_careers_records_html_size(monkeypatch):
    monkeypatch.setattr(main, "fetch_sitemap_job_urls", lambda: [])
    monkeypatch.setattr(browser, "get_html", lambda *a, **kw: "<html><body>nothing here</body></html>")
    main.scrape_careers()
    assert main.SCRAPE_DIAG["html_bytes"] > 0
    assert main.SCRAPE_DIAG["listing_error"] is None
