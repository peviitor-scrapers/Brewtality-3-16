import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

// main() exit codes and 0-job diagnostics (Dec 2026 fleet failures).
// Every network-facing module is mocked; main() runs in a throwaway cwd.

class ApiUnavailableError extends Error {
  constructor(what, detail) {
    super(`api.peviitor.ro unavailable during ${what}: ${detail}`);
    this.name = 'ApiUnavailableError';
  }
}

const api = {
  querySOLR: jest.fn(),
  upsertJobs: jest.fn(),
  upsertCompany: jest.fn(),
  deleteJobByUrl: jest.fn(),
  ApiUnavailableError
};
const getHtml = jest.fn();
const fetchWithRetry = jest.fn();

// the template's config is still {{PLACEHOLDERS}}: give main() real URLs and no page delay
const realConfig = JSON.parse(fs.readFileSync(new URL('../../scraper/config/scraper.json', import.meta.url), 'utf-8'));
const testConfig = {
  ...realConfig,
  pageDelayMs: 0,
  ownJobUrlPrefix: 'https://jobs.example.com/careers/',
  defaultLocation: ['București'],
  sources: { sitemap: '', listing: 'https://jobs.example.com/careers/', jobArchive: 'https://jobs.example.com/careers/' }
};
jest.unstable_mockModule('../../scraper/config/scraper.js', () => ({ default: testConfig, userAgent: 'test-agent' }));
jest.unstable_mockModule('../../scraper/api.js', () => api);
jest.unstable_mockModule('../../scraper/company.js', () => ({
  validateAndGetCompany: async () => ({ company: 'EXAMPLE CO', cif: '12345678', address: '', status: 'active' })
}));
jest.unstable_mockModule('../../scraper/job-validator.js', () => ({
  validateByContent: async (url) => ({ url, status: 'active', httpStatus: 200 })
}));
jest.unstable_mockModule('../../scraper/browser.js', () => ({ getHtml, MODE: 'static' }));
jest.unstable_mockModule('../../scraper/http.js', () => ({ fetchWithRetry }));

const LISTING = `<html><body>${'<p>filler</p>'.repeat(300)}
  <article class="job-card"><h3><a href="https://jobs.example.com/careers/widget-engineer/">Widget Engineer</a></h3></article>
</body></html>`;
const NO_JOBS = `<html><body>${'<p>filler</p>'.repeat(300)}</body></html>`;

describe('main() failure categories', () => {
  let index;
  let cwd;
  let tmp;

  beforeAll(async () => {
    index = await import('../../scraper/index.js');
  });

  beforeEach(() => {
    cwd = process.cwd();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brewtality-'));
    process.chdir(tmp);
    for (const fn of [api.querySOLR, api.upsertJobs, api.upsertCompany, api.deleteJobByUrl, getHtml, fetchWithRetry]) fn.mockReset();
    api.querySOLR.mockResolvedValue({ numFound: 0, docs: [] });
    // sitemap + ANOFM: nothing
    fetchWithRetry.mockResolvedValue({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
    delete process.env.GITHUB_ACTIONS;
    delete process.env.GITHUB_STEP_SUMMARY;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('returns EXIT_OK on a normal run', async () => {
    getHtml.mockResolvedValue(LISTING);
    expect(await index.main(false)).toBe(index.EXIT_OK);
    expect(api.upsertJobs).toHaveBeenCalledTimes(1);
  });

  it('returns EXIT_CANARY on 0 jobs and never upserts', async () => {
    getHtml.mockResolvedValue(NO_JOBS);
    expect(await index.main(false)).toBe(index.EXIT_CANARY);
    expect(api.upsertJobs).not.toHaveBeenCalled();
    const msg = console.error.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(msg).toMatch(/job cards parsed: {3}0/);
    expect(msg).toMatch(/markup changed/);
  });

  it('returns EXIT_API_DOWN when the first SOLR query hits an outage', async () => {
    api.querySOLR.mockRejectedValue(new ApiUnavailableError('jobs query', 'HTTP 503'));
    expect(await index.main(false)).toBe(index.EXIT_API_DOWN);
  });

  it('returns EXIT_API_DOWN when the upload hits an outage', async () => {
    getHtml.mockResolvedValue(LISTING);
    api.upsertJobs.mockRejectedValue(new ApiUnavailableError('jobs upload', 'HTTP 521'));
    expect(await index.main(false)).toBe(index.EXIT_API_DOWN);
  });

  it('still succeeds when only the confirmation read fails', async () => {
    getHtml.mockResolvedValue(LISTING);
    api.querySOLR
      .mockResolvedValueOnce({ numFound: 0, docs: [] })
      .mockRejectedValueOnce(new ApiUnavailableError('jobs query', 'HTTP 503'));
    expect(await index.main(false)).toBe(index.EXIT_OK);
  });

  it('returns EXIT_CRASH for any other error', async () => {
    api.querySOLR.mockRejectedValue(new TypeError('bug'));
    expect(await index.main(false)).toBe(index.EXIT_CRASH);
  });

  it('records a listing error in the diagnostics', async () => {
    getHtml.mockRejectedValue(new Error('https://x returned 403'));
    expect(await index.main(false)).toBe(index.EXIT_CANARY);
    expect(index.SCRAPE_DIAG.listingError).toMatch(/403/);
  });

  it('writes a GitHub annotation and step summary in Actions', async () => {
    const summary = path.join(tmp, 'summary.md');
    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_STEP_SUMMARY = summary;
    getHtml.mockResolvedValue(NO_JOBS);
    expect(await index.main(false)).toBe(index.EXIT_CANARY);
    const out = console.log.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(out).toMatch(/::error title=Canary: 0 jobs scraped::/);
    expect(out).toMatch(/%0A/);
    expect(fs.readFileSync(summary, 'utf-8')).toMatch(/Canary: 0 jobs scraped/);
  });

  describe('diagnoseZeroJobs', () => {
    it.each([
      [{ listingError: 'Error: returned 429' }, 'rate-limited'],
      [{ listingError: 'Error: returned 403' }, 'bot protection'],
      [{ listingError: 'Error: returned 404' }, 'no longer exists'],
      [{ listingError: 'FetchError: ECONNREFUSED' }, 'did not answer'],
      [{ htmlBytes: 300, renderingMode: 'static' }, 'built in JavaScript'],
      [{ htmlBytes: 90000, renderingMode: 'static' }, 'rendering.mode="auto"'],
      [{ htmlBytes: 90000, renderingMode: 'browser' }, 'markup changed']
    ])('%j -> %s', (diag, expected) => {
      expect(index.diagnoseZeroJobs(diag)).toContain(expected);
    });
  });
});
