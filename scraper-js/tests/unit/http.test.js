import { jest } from '@jest/globals';

// Failure handling seen in the fleet (Dec 2026): Workday 429s and Cloudflare
// 52x outages. See ai/RESILIENCE.md. Delays collapse to ms under Jest.
const mockFetch = jest.fn();
jest.unstable_mockModule('node-fetch', () => ({ default: mockFetch }));

const res = (status, headers = {}) => ({
  ok: status < 400,
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  text: async () => `body ${status}`
});

describe('scraper/http.js', () => {
  let http;

  beforeAll(async () => {
    http = await import('../../scraper/http.js');
  });

  beforeEach(() => mockFetch.mockReset());

  it('retries a Cloudflare 521 and then succeeds', async () => {
    mockFetch.mockResolvedValueOnce(res(521)).mockResolvedValueOnce(res(200));
    const r = await http.fetchWithRetry('http://x');
    expect(r.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('covers every Cloudflare 52x by default', () => {
    for (const s of [520, 521, 522, 523, 524]) expect(http.RETRY_STATUS.has(s)).toBe(true);
  });

  it('does not retry a 404', async () => {
    mockFetch.mockResolvedValue(res(404));
    const r = await http.fetchWithRetry('http://x');
    expect(r.status).toBe(404);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('returns the last 5xx after MAX_ATTEMPTS', async () => {
    mockFetch.mockResolvedValue(res(503));
    const r = await http.fetchWithRetry('http://x');
    expect(r.status).toBe(503);
    expect(mockFetch).toHaveBeenCalledTimes(http.MAX_ATTEMPTS);
  });

  it('throws the last network error when every attempt throws', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNRESET'));
    await expect(http.fetchWithRetry('http://x')).rejects.toThrow('ECONNRESET');
    expect(mockFetch).toHaveBeenCalledTimes(http.MAX_ATTEMPTS);
  });

  it('sends the configured User-Agent unless the caller overrides it', async () => {
    mockFetch.mockResolvedValue(res(200));
    await http.fetchWithRetry('http://x');
    expect(mockFetch.mock.calls[0][1].headers['User-Agent']).toBeTruthy();
  });

  it('uses the longer, equal-jitter schedule for a 429 without Retry-After', () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const step = Math.min(http.RATE_LIMIT_MAX_DELAY_MS, http.RATE_LIMIT_BASE_DELAY_MS * 2 ** attempt);
      for (let i = 0; i < 20; i++) {
        const d = http.backoffDelayMs(attempt, null, 429);
        expect(d).toBeGreaterThanOrEqual(step / 2);
        expect(d).toBeLessThanOrEqual(step);
      }
    }
    expect(http.RATE_LIMIT_BASE_DELAY_MS).toBeGreaterThan(http.BASE_DELAY_MS);
    expect(http.RATE_LIMIT_MAX_DELAY_MS).toBeGreaterThan(http.MAX_DELAY_MS);
  });

  it('caps Retry-After at the relevant max delay', () => {
    expect(http.backoffDelayMs(0, '9999', 429)).toBe(http.RATE_LIMIT_MAX_DELAY_MS);
    expect(http.backoffDelayMs(0, '9999', 503)).toBe(http.MAX_DELAY_MS);
    expect(http.backoffDelayMs(0, '0', 503)).toBe(0);
  });

  it('parses Retry-After as seconds or as an HTTP date', () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    expect(http.parseRetryAfter('30', now)).toBe(30000);
    expect(http.parseRetryAfter(new Date(now + 30000).toUTCString(), now)).toBe(30000);
    expect(http.parseRetryAfter(new Date(now - 3600000).toUTCString(), now)).toBe(0);
    expect(http.parseRetryAfter('soon', now)).toBeNull();
    expect(http.parseRetryAfter('-5', now)).toBeNull();
    expect(http.parseRetryAfter(null, now)).toBeNull();
  });

  it('retries a 429 honouring its Retry-After header', async () => {
    mockFetch.mockResolvedValueOnce(res(429, { 'retry-after': '0' })).mockResolvedValueOnce(res(200));
    const r = await http.fetchWithRetry('http://x');
    expect(r.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
