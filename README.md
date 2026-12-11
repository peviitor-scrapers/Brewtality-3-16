# Brewtality-3-16

Dual-language job-scraper **template** for [peviitor.ro](https://peviitor.ro),
with a real **self-healing selector cascade** and an extended test suite.

Two complete, parallel reference implementations. Clone it and run
**`node setup.js`** (or **`python setup.py`**) — one interactive script picks a
language, asks for the company details, and turns the clone into a
ready-to-commit scraper. Details in
[Deriving a company scraper](#deriving-a-company-scraper).

| | |
|---|---|
| [`scraper-js/`](scraper-js/) | Node.js (ESM) · `node-fetch` + Cheerio · Jest · **200 tests** |
| [`scraper-py/`](scraper-py/) | Python 3.10+ · `requests` + BeautifulSoup · pytest · **172 tests** · optional [Scrapling](https://github.com/D4Vinci/Scrapling) layer |

Both produce the same output contract — jobs upserted to `api.peviitor.ro` — and
both target a Romanian company's own careers site + ANOFM.

## This is a template — fill in the placeholders

Every company-specific value in `config/`, `docs/`, `ai/` and the workflows is a
`{{PLACEHOLDER}}`. The unit tests pass with the placeholders in place (they use
their own generic fixtures); the live (integration / e2e) tests self-skip until
a real company is configured.

| Placeholder | Fill with |
|---|---|
| `{{COMPANY_NAME}}` | legal name, uppercase (e.g. `EXAMPLE COMPANY SRL`) |
| `{{COMPANY_BRAND}}` | commercial brand |
| `{{CIF}}` | fiscal code (CUI), no `RO` prefix |
| `{{WEBSITE_URL}}` | `https://www.example.com` |
| `{{CAREER_URL}}` | the open-positions listing page |
| `{{SITEMAP_URL}}` | the job sitemap URL (or `""` if there is none) |
| `{{JOB_URL_PREFIX}}` | canonical job-permalink prefix, e.g. `https://www.example.com/jobs/` |
| `{{DEFAULT_CITY}}` | HQ city (falls back to `România` in the transform) |
| `{{SELECTOR_JOB_ARTICLE}}` / `{{SELECTOR_JOB_TITLE}}` / `{{SELECTOR_JOB_META}}` | the site's primary CSS selectors (keep the generic fallbacks that follow) |
| `{{GITHUB_OWNER}}` / `{{GITHUB_REPO}}` | the derived repo's owner / name |

## The self-healing cascade

Every field on the listing page is extracted by trying strategies top to bottom
until one returns a non-empty value. Each step has its own `try/catch` — a
failing or rescued step is **logged immediately**, so a drifting site surfaces
in the run output, not two weeks later.

| Level | Strategy |
|---|---|
| 1 | Primary CSS selector (`config/scraper.json`) |
| 2 | Fallback CSS selectors |
| 3 | Structural anchoring — `[itemprop]`, `[aria-label]`, `<meta content>`, **JSON-LD `JobPosting`** |
| 4 | Regex on raw HTML (`<hN>` / `<a>`) — last resort |
| 5 *(Python, optional)* | **Scrapling** adaptive relocation (`adaptive=True, auto_save=True`) |

The article-level locator degrades the same way:
`css:<selector>` → `jsonld` → `regex:<article>` → `none` (canary fires).

If a whole run scrapes nothing (or nothing survives validation), the **canary**
raises *before* any file or API write — a 0-result run is almost always broken
markup, not a company with no jobs.

Generic, copy-verbatim modules:

| Concern | `scraper-js/` | `scraper-py/` |
|---|---|---|
| cascade primitive | `scraper/self-healing.js` — `firstMatch`, `locateArticles`, `jsonLdJobPostings` | `scraper/self_healing.py` — `first_match`, `locate_articles`, `json_ld_job_postings` |
| validation + canary | `scraper/validate.js` | `scraper/validate.py` |
| retry / backoff (429 has its own, longer schedule) | `scraper/http.js` (`fetchWithRetry`) | `scraper/fetch.py` |
| API outage / 0-job diagnostics / exit codes | `scraper/api.js` (`ApiUnavailableError`), `scraper/index.js` | `scraper/api.py`, `scraper/main.py` |

Rate limits, API outages, 0-job runs and the automatic re-runs of a failed
scheduled scrape (15 → 30 → 60 → 120 min, issue only after the 5th failure):
[`scraper-py/ai/RESILIENCE.md`](scraper-py/ai/RESILIENCE.md) (same text in `scraper-js/ai/`).

Full detail: [`scraper-js/ai/AGENTS.md`](scraper-js/ai/AGENTS.md) ·
[`scraper-py/ai/SELF-HEALING.md`](scraper-py/ai/SELF-HEALING.md) (has the
JS↔Python parity table and the Scrapling guide).

## Deriving a company scraper

### The interactive way (recommended)

```bash
git clone https://github.com/{owner}/Brewtality-3-16.git my-company-scraper
cd my-company-scraper
node setup.js       # …or:  python setup.py   — pick whichever you have
```

For a full walkthrough with real terminal output and a complete example
session, see [TUTORIAL.md](TUTORIAL.md). For ready-to-use agent prompts for
each stage (checking a target company, deriving, pushing, diagnosing CI,
verifying self-healing), see [ai/PROMPTS.md](ai/PROMPTS.md).

Either script does the same thing. It asks:

1. **JavaScript or Python?** — type `js` / `py` (or `1` / `2`).
2. Then, one prompt at a time: the company legal name, brand, CIF, website,
   careers-page URL, an optional CSS-selector auto-detect probe (fetches the
   careers page and proposes a candidate job-card selector for you to accept
   or reject), job sitemap URL (optional), job-permalink prefix, HQ city,
   the three primary CSS selectors (optional — Enter to keep only the generic
   fallbacks, or the auto-detected one if you accepted it), and the GitHub
   owner / repo name.
3. It prints a **summary** and asks for confirmation.

On confirm it rewrites the clone **in place**:

- deletes the language folder you didn't pick;
- deletes both `setup.*` scripts and the template's `.git` history, then
  immediately re-initialises a fresh, independent git repo on branch `main`
  (forced explicitly — never depends on your `init.defaultBranch` config).
  If the clone was a linked `git worktree` rather than a plain clone, this is
  what keeps the new repo from silently falling through to the worktree's
  parent repository once the old `.git` is gone;
- promotes the language folder you did pick to the repo root;
- fills every `{{PLACEHOLDER}}` with your answers;
- sets the package/module name to `<company-slug>-scraper`
  (`package.json` / `pyproject.toml`).

At the end it prints exactly what's left to do:

```
OK - scraper generated for ACME WIDGETS SRL in JavaScript.
  package/module name: acme-widgets-scraper
  intended repo:       github.com/acme-dev/acme-widgets-nodejs-scraper

Ready for the first commit:
  git add -A && git commit -m "Initial scraper for ACME WIDGETS SRL"
  gh repo create acme-dev/acme-widgets-nodejs-scraper --public --source=. --push

Next: tune the selectors in scraper/config/scraper.json
      and adapt parseListing in scraper/index.js,
      then run the tests (npm install && npm run test:unit).
```

The unit tests pass immediately after derivation (they use their own generic
fixtures); the live tests self-skip until the company details resolve.

### By hand

1. Copy `scraper-js/` **or** `scraper-py/` into a new repo.
2. Find-and-replace every `{{PLACEHOLDER}}` (table above) across the folder;
   set `name` in `package.json` / `pyproject.toml`.
3. In `config/scraper.json`, set the site's **primary** selectors; keep the
   generic fallbacks that follow them.
4. Adapt `parse.py` / `parseListing` in `index.js` to the site's shape, and add
   a test per new cascade level (see `tests/`).
5. `.github/workflows/` in the variant folder is what the derived repo runs at
   its own root.

## Where this template fits: from company to validated scraper

This repo is **step 3 of 6** in the organization's workflow. The steps, the evidence page, the reservation file and the ranking work as one mechanism:

| # | Step | Where | What you do |
|---|---|---|---|
| 1 | **Pick** a company | [evidence page](https://peviitor-scrapers.github.io/peviitor-evidenta/) → *König* → *de scrapat* → tick **doar libere** | find a company with no scraper and no reservation |
| 2 | **Reserve** it | **Rezerva** button on the evidence page (opens a form; an Action adds the line to `config/alocari.csv`) | org members only; the reservation holds for 14 days |
| 3 | **Build** the scraper | **this template** (`node setup.js` or `python setup.py`) | new repo **in the `peviitor-scrapers` organization**; the `id` in `company.json` must be the reserved CIF |
| 4 | **Publish** | the repo's daily workflow | jobs reach Solr, CI is green |
| 5 | **Get validated** | evidence page → *Top utilizatori* → *Scrapere* | active company in Solr, jobs in Solr, ≥ 90% of jobs follow the standard, green CI, score ≥ 80 |
| 6 | **Hand over** or maintain | evidence page → **Preda / renunta** (same form) | pass the company on, or give it up |

**The CIF is what ties it together.** The reservation is made on the CIF, and the evidence page finds your repo by reading the `id` in its `company.json`
(`scraper/config/company.json` for JS, `config/company.json` for Python). When it finds it, the reservation becomes `in_lucru`; once jobs show up in Solr the scraper is scored in the ranking.
`setup.js` / `setup.py` check the reservation for you (a warning, never a block). A repo outside the organization, or without that `id`, is invisible to the page (or listed as `REPO_FARA_CIF_REZOLVAT`), and an unmatched reservation expires after 14 days.

Full guide: [TUTORIAL.md](https://github.com/peviitor-scrapers/peviitor-evidenta/blob/main/TUTORIAL.md) · code and data: [peviitor-evidenta](https://github.com/peviitor-scrapers/peviitor-evidenta).

## Running the template's own tests

```bash
# JS
cd scraper-js && npm install && npm run test:unit

# Python
cd scraper-py && pip install -e ".[dev]" && pytest -q
```

CI (`.github/workflows/ci.yml`) runs both on every push.

## License

MIT (see `scraper-js/LICENSE` / `scraper-py/LICENSE`).
