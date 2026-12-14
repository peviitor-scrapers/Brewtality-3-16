"""peviitor API client — all Solr access goes through api.peviitor.ro.

Mirrors the JS template's ``scraper/api.js``. Every call uses ``fetch.request``
so transient API failures retry with backoff; an outage that outlasts the
retries surfaces as ``ApiUnavailableError``.
"""

from __future__ import annotations

import json
import logging

import requests

from . import fetch

log = logging.getLogger("scraper.api")

API_BASE = "https://api.peviitor.ro/v1"


class ApiUnavailableError(RuntimeError):
    """api.peviitor.ro is down (5xx / Cloudflare 52x / no connection) even
    after every retry. Not a scraper bug: ``main`` turns it into exit code 75
    so the workflow can tell an outage from a scraper bug (the run stays red and
    is re-run automatically; see ai/RESILIENCE.md)."""

    def __init__(self, what: str, detail: str):
        super().__init__(f"api.peviitor.ro unavailable during {what}: {detail}")
        self.what = what
        self.detail = detail


def _call(method: str, url: str, *, label: str, **kwargs) -> requests.Response:
    """``fetch.request`` that converts an outage into ``ApiUnavailableError``.
    4xx and success come back unchanged for the caller's own error handling."""
    try:
        resp = fetch.request(method, url, label=label, **kwargs)
    except requests.RequestException as exc:
        raise ApiUnavailableError(label, f"{type(exc).__name__}: {exc}") from exc
    if resp.status_code >= 500:
        raise ApiUnavailableError(label, f"HTTP {resp.status_code}")
    return resp


def pad_cif(cif: str | int) -> str:
    """Zero-pad a CIF to exactly 8 digits (peviitor API requirement)."""
    return str(cif).zfill(8)


def query_solr(cif: str | int) -> dict:
    """Return ``{"numFound": int, "docs": [...]}`` for a company CIF."""
    url = f"{API_BASE}/scraper/jobs/?cif={pad_cif(cif)}&rows=500"
    resp = _call("GET", url, label="jobs query")
    if resp.status_code == 404 and "no jobs" in resp.text.lower():
        # the API answers 404 {"error": "No jobs for CIF ..."} for a company that has no jobs yet
        return {"numFound": 0, "docs": []}
    if not resp.ok:
        raise RuntimeError(f"API jobs query error: {resp.status_code} - {resp.text}")
    data = resp.json()
    return {"numFound": data.get("total", 0), "docs": data.get("data", [])}


def upsert_jobs(jobs: list[dict]) -> None:
    payload = [{**job, "cif": pad_cif(job["cif"])} for job in jobs]
    resp = _call(
        "POST",
        f"{API_BASE}/scraper/jobs/upload/",
        label="jobs upload",
        headers={"Content-Type": "application/json"},
        data=json.dumps(payload),
    )
    if not resp.ok:
        raise RuntimeError(f"API jobs upload error: {resp.status_code} - {resp.text}")
    count = resp.json().get("count", len(jobs))
    log.info("upserted %d jobs via API", count)


def delete_job_by_url(url: str) -> None:
    resp = _call(
        "DELETE",
        f"{API_BASE}/scraper/jobs/delete/",
        label="job delete",
        headers={"Content-Type": "application/json"},
        data=json.dumps({"url": url}),
    )
    if resp.status_code == 404:
        return
    if not resp.ok:
        raise RuntimeError(f"API jobs delete error: {resp.status_code} - {resp.text}")


def delete_jobs_by_cif(cif: str | int) -> None:
    """Delete every job under a CIF (used only when ANAF reports the company inactive)."""
    resp = _call(
        "DELETE",
        f"{API_BASE}/cleanjobs/",
        label="jobs delete by cif",
        headers={"Content-Type": "application/json"},
        data=json.dumps({"cif": pad_cif(cif)}),
    )
    if resp.status_code == 404:
        return
    if not resp.ok:
        raise RuntimeError(f"API jobs delete-by-cif error: {resp.status_code} - {resp.text}")


def upsert_company(company_doc: dict) -> None:
    """PUT a company record to peviitor's index (``firme/company/add``)."""
    payload = {**company_doc, "id": pad_cif(company_doc["id"])}
    resp = _call(
        "PUT",
        f"{API_BASE}/firme/company/add/",
        label="company upsert",
        headers={"Content-Type": "application/json"},
        data=json.dumps(payload),
    )
    if not resp.ok:
        raise RuntimeError(f"API company upsert error: {resp.status_code} - {resp.text}")
    data = resp.json()
    if not data.get("success"):
        raise RuntimeError(f"API company upsert failed: {data}")
    log.info('company "%s" upserted via API', company_doc.get("company"))
