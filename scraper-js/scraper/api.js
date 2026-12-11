/**
 * Peviitor API Module
 *
 * PURPOSE: Provides interface to Solr database via the peviitor API for
 * storing and retrieving job listings and company data.
 *
 * This module handles:
 * - Querying jobs by company CIF (via peviitor API)
 * - Querying/upserting company data (via peviitor API)
 * - Adding/updating (upserting) jobs (via peviitor API)
 * - Deleting jobs by CIF or URL (via peviitor API)
 *
 * All Solr operations go through the peviitor API — no direct Solr access.
 *
 * Solr Cores:
 * - job: Stores individual job listings (via API)
 * - company: Stores company metadata (via API gateway)
 */

import fetch from "node-fetch";
import { userAgent } from "./config/scraper.js";
import { fetchWithRetry } from "./http.js";

// ============================================================================
// CONFIGURATION
// ============================================================================

const API_BASE_URL = "https://api.peviitor.ro/v1";
const TIMEOUT = 10000;

// Retry/backoff lives in ./http.js (shared with the careers-site fetches).

/**
 * api.peviitor.ro is down (5xx / Cloudflare 52x / no connection) even after
 * every retry. Not a scraper bug: main() turns it into exit code 75 so the
 * workflow can tell an outage from a scraper bug (the run stays red and is
 * re-run automatically; see ai/RESILIENCE.md).
 */
export class ApiUnavailableError extends Error {
  constructor(what, detail) {
    super(`api.peviitor.ro unavailable during ${what}: ${detail}`);
    this.name = "ApiUnavailableError";
    this.what = what;
    this.detail = detail;
  }
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Zero-pads a CIF to exactly 8 digits (Peviitor API requirement)
 */
function padCif(cif) {
  return String(cif).padStart(8, "0");
}

/**
 * fetchWithRetry() that turns an outage into ApiUnavailableError. 4xx and
 * success come back unchanged for the caller's own error handling.
 */
async function apiCall(url, options, label) {
  let res;
  try {
    res = await fetchWithRetry(url, options, label);
  } catch (err) {
    throw new ApiUnavailableError(label, `${err.name}: ${err.message}`);
  }
  if (res.status >= 500) {
    throw new ApiUnavailableError(label, `HTTP ${res.status}`);
  }
  return res;
}

// ============================================================================
// COMPANY OPERATIONS
// ============================================================================

/**
 * Searches for a company by CIF using the peviitor API
 */
export async function getCompanyByCif(cif) {
  const url = `${API_BASE_URL}/firme/company/?cif=${encodeURIComponent(padCif(cif))}`;
  const res = await apiCall(url, {
    headers: { "User-Agent": userAgent }
  }, "company search");

  if (!res.ok) {
    throw new Error(`API company search error: ${res.status}`);
  }

  const data = await res.json();
  if (!data.success) {
    throw new Error(`API company search failed: ${JSON.stringify(data)}`);
  }

  return data.data?.[0] || null;
}

/**
 * Searches for companies by name using the peviitor API
 */
export async function searchCompanyByName(name) {
  const url = `${API_BASE_URL}/firme/company/?name=${encodeURIComponent(name)}`;
  const res = await apiCall(url, {
    headers: { "User-Agent": userAgent }
  }, "company search");

  if (!res.ok) {
    throw new Error(`API company search error: ${res.status}`);
  }

  const data = await res.json();
  if (!data.success) {
    throw new Error(`API company search failed: ${JSON.stringify(data)}`);
  }

  return data.data || [];
}

/**
 * Upserts a company document via the peviitor API
 */
export async function upsertCompany(companyDoc) {
  const url = `${API_BASE_URL}/firme/company/add/`;
  const res = await apiCall(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": userAgent
    },
    body: JSON.stringify({ ...companyDoc, id: padCif(companyDoc.id) })
  }, "company upsert");

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`API company upsert error: ${res.status} - ${text}`);
  }

  const data = await res.json();
  if (!data.success) {
    throw new Error(`API company upsert failed: ${JSON.stringify(data)}`);
  }

  console.log(`✅ Company "${companyDoc.company}" upserted via API.`);
}

// ============================================================================
// JOB OPERATIONS
// ============================================================================

/**
 * Queries jobs from Solr by company CIF via the peviitor API
 */
export async function querySOLR(cif) {
  const url = `${API_BASE_URL}/scraper/jobs/?cif=${encodeURIComponent(padCif(cif))}&rows=500`;
  const res = await apiCall(url, {
    headers: { "User-Agent": userAgent }
  }, "jobs query");

  if (!res.ok) {
    const text = await res.text();
    // the API answers 404 {"error": "No jobs for CIF ..."} for a company that has no jobs yet
    if (res.status === 404 && /no jobs/i.test(text)) {
      return { numFound: 0, docs: [] };
    }
    throw new Error(`API jobs query error: ${res.status} - ${text}`);
  }

  const data = await res.json();

  return {
    numFound: data.total ?? 0,
    docs: data.data ?? []
  };
}

// ============================================================================
// DELETE OPERATIONS
// ============================================================================

/**
 * Deletes all jobs for a company by CIF via the peviitor API
 */
export async function deleteJobsByCIF(cif) {
  const url = `${API_BASE_URL}/scraper/jobs/delete/`;
  const res = await apiCall(url, {
    method: "DELETE",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": userAgent
    },
    body: JSON.stringify({ cif: padCif(cif) })
  }, "jobs delete by cif");

  if (res.status === 404) {
    console.log(`⚠️ No jobs found for CIF ${cif} — nothing to delete.`);
    return;
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`API jobs delete error: ${res.status} - ${text}`);
  }

  const data = await res.json();
  console.log(`✅ Deleted ${data.count ?? 0} jobs for CIF ${cif} via API.`);
}

/**
 * Deletes a single job by its URL via the peviitor API
 */
export async function deleteJobByUrl(url) {
  const apiUrl = `${API_BASE_URL}/scraper/jobs/delete/`;
  const res = await apiCall(apiUrl, {
    method: "DELETE",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": userAgent
    },
    body: JSON.stringify({ url })
  }, "job delete");

  if (res.status === 404) {
    return;
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`API jobs delete error: ${res.status} - ${text}`);
  }
}

// ============================================================================
// UPSERT OPERATIONS
// ============================================================================

/**
 * Upserts (adds or updates) jobs via the peviitor API
 */
export async function upsertJobs(jobs) {
  const url = `${API_BASE_URL}/scraper/jobs/upload/`;

  const paddedJobs = jobs.map(job => ({
    ...job,
    cif: padCif(job.cif)
  }));

  const res = await apiCall(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": userAgent
    },
    body: JSON.stringify(paddedJobs)
  }, "jobs upload");

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`API jobs upload error: ${res.status} - ${text}`);
  }

  const data = await res.json();
  console.log(`✅ Upserted ${data.count ?? jobs.length} jobs via API.`);
}

// ============================================================================
// URL VALIDATION
// ============================================================================

async function checkUrl(url) {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(TIMEOUT),
      headers: { "User-Agent": userAgent }
    });
    return { url, status: res.status, valid: res.ok };
  } catch (err) {
    return { url, status: 0, valid: false, error: err.message };
  }
}

// ============================================================================
// VERIFICATION WORKFLOW
// ============================================================================

export async function runVerification(cif) {
  console.log("=== Verify SOLR Jobs ===\n");

  const result = await querySOLR(cif);
  console.log(`Total jobs in SOLR for CIF ${cif}: ${result.numFound}`);

  console.log("\nFirst 5 jobs:");
  result.docs.slice(0, 5).forEach((job, i) => {
    console.log(`${i+1}. ${job.title} (${job.location?.join(', ')}) - ${job.workmode}`);
  });

  const invalidUrls = [];
  for (let i = 0; i < result.docs.length; i++) {
    const job = result.docs[i];
    const res = await checkUrl(job.url);
    console.log(`[${i+1}/${result.docs.length}] ${res.status > 0 ? res.status : 'ERR'} - ${job.url}`);
    if (!res.valid) invalidUrls.push(job.url);
  }

  if (invalidUrls.length > 0) {
    console.log(`\n⚠️ ${invalidUrls.length} invalid URLs found - deleting via API...`);
    for (const url of invalidUrls) {
      await deleteJobByUrl(url);
    }
    console.log(`✅ Deleted ${invalidUrls.length} invalid jobs via API`);
  } else {
    console.log("\n✅ All URLs valid");
  }
}

// ============================================================================
// STANDALONE MODE
// ============================================================================

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("api.js")) {
  const args = process.argv.slice(2);

  if (args[0]) {
    await runVerification(args[0]);
  } else {
    console.error("Usage: node scraper/api.js <CIF>");
  }
}
