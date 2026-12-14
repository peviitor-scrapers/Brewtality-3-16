# CLAUDE.md

Brewtality-3-16 — dual-language peviitor.ro scraper template (`scraper-js/`, `scraper-py/`).

## Before any `git commit`

Run the tests for whichever variant(s) you touched, and say so in the response:

```bash
cd scraper-js && npm run test:unit           # + test:integration / test:e2e if network + logic changed
cd scraper-py && pytest -q
```

Show a `git diff --stat`. Flag before committing (and do not commit until confirmed):
- any failing test (name + short error);
- changes to `.github/`, `package.json` / `package-lock.json`, `pyproject.toml`,
  secrets/credentials, mass file deletions.

## Structure rules

- `scraper/self-healing.js` · `scraper/validate.js` · `scraper/http.js` (JS) and
  `scraper/self_healing.py` · `scraper/validate.py` · `scraper/fetch.py` (Py)
  are **generic** — no company/site knowledge. Keep them in step across the two
  variants; document any divergence in `ai/SELF-HEALING.md`. Retry, API-outage
  and exit-code behaviour is described in `ai/RESILIENCE.md` (both variants).
- Only `config/*.json` and the `parse` layer are site-specific.
- Company identity is `{{PLACEHOLDER}}` everywhere. If you add a new one, add it
  to the `map` in **both** `setup.js` and `setup.py` and to the README table.
- The self-healing cascade and the canary must not be weakened. Add a test per
  new cascade level.
- Temp files in `tmp/` only.

## Browser rendering (Playwright)

`scraper/browser.js` and `scraper/browser.py` are **generic** like the self-healing
 modules: keep them in step across variants. Only `rendering` in the scraper config is
 site-specific; the default stays `static` so a derived scraper needs no browser unless it
 opts in. Every new rendering behaviour needs a unit test with a fake Playwright.

## The derivation scripts

`setup.js` / `setup.py` (repo root) are functional mirrors — a change to one
must be made to the other. `ci.yml`'s `derive-smoke` job runs each on a
throwaway checkout and then the derived scraper's own tests, so a broken script
or a broken result fails CI.

Both scripts also run a non-blocking reservation check against the evidence page
(`evaluateReservation` / `evaluate_reservation`; skipped when `CI` is set, no extra
prompt). `tools/test_reservation_parity.py` (CI job `reservation-logic`) keeps the two
implementations identical — change both and that test together.

## Note

`scraper-js/` and `scraper-py/` carry their own `.github/workflows/` — those are
what a *derived* company repo runs at its root. Only the root
`.github/workflows/ci.yml` runs for this template.
