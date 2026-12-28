"""The dashboard page must look the company up under the CIF the scraper stores (8 digits, zero-padded)."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

HTML = (Path(__file__).resolve().parents[1] / "docs" / "index.html").read_text(encoding="utf-8")

HARNESS = """
const { script, cif } = JSON.parse(require("fs").readFileSync(0, "utf-8"));
const urls = [], elements = {};
const element = () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} });
const context = {
  console: { error() {}, log() {} },
  document: {
    documentElement: {}, getElementById: (id) => (elements[id] ??= element()),
    querySelector: () => null, querySelectorAll: () => [], createElement: element,
  },
  localStorage: { getItem: () => null, setItem() {} },
  setInterval() {},
  fetch: async (url) => {
    urls.push(url);
    const found = url.includes("company.json");
    return { ok: found, status: found ? 200 : 404, json: async () => (found ? { id: cif, company: "X" } : {}) };
  },
};
context.window = context;
require("vm").runInNewContext(script, context);
setTimeout(() => console.log(JSON.stringify(urls)), 50);
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="needs node to run the page script")
@pytest.mark.parametrize(
    ("cif", "stored"),
    [("677858", "00677858"), ("1973096", "01973096"), ("01973096", "01973096"), ("15496736", "15496736")],
)
def test_company_lookup_uses_padded_cif(cif, stored):
    script = "\n".join(re.findall(r"<script>(.*?)</script>", HTML, re.S))
    done = subprocess.run(
        ["node", "-e", HARNESS], input=json.dumps({"script": script, "cif": cif}),
        capture_output=True, text=True, encoding="utf-8", check=True, timeout=30,
    )
    lookups = [url for url in json.loads(done.stdout) if "/v1/company/" in url]
    assert lookups == [f"https://api.peviitor.ro/v1/company/?cif={stored}"]
