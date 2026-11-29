"""setup.js and setup.py must judge a reservation identically.

Runs the same fixed alocari.csv through evaluate_reservation() (setup.py) and
evaluateReservation() (setup.js) and compares both with the expected answers.
CI job: reservation-logic.  Run locally from the repo root:
    python tools/test_reservation_parity.py
"""
import datetime
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import setup as S  # noqa: E402

TODAY = datetime.date(2026, 11, 29)
CSV = (
    "﻿cif,responsabil,status,data,nota\r\n"
    '00012345,ale,rezervat,2026-11-25,"nota, cu virgula"\r\n'
    "222,mihai,rezervat,2026-11-01,\r\n"
    "333,x,predat,2026-11-20,\r\n"
    "444,sebi,,2026-11-28,status gol = rezervat\r\n"
    "555,,rezervat,2026-11-28,fara responsabil\r\n"
    "666,w,rezervat,gunoi,data invalida\r\n"
    "888,z,in_lucru,2026-11-15,\r\n"
)
EXPECTED = {
    "12345": ("reserved", "ale", "2026-12-09"),
    "00012345": ("reserved", "ale", "2026-12-09"),
    "222": ("expired", "mihai", "2026-11-15"),
    "333": ("free", "", ""),
    "444": ("reserved", "sebi", "2026-12-12"),
    "555": ("free", "", ""),
    "666": ("reserved", "w", ""),
    "777": ("free", "", ""),
    "888": ("reserved", "z", "2026-11-29"),  # last day is inclusive
}

JS = (
    "const s=require('./setup.js');const t=new Date(process.env.TODAY+'T00:00:00Z');"
    "const out={};for(const c of JSON.parse(process.env.CIFS))"
    "out[c]=s.evaluateReservation(process.env.CSV,c,t,14);"
    "process.stdout.write(JSON.stringify(out));"
)


def main():
    py = {c: S.evaluate_reservation(CSV, c, today=TODAY, days=14) for c in EXPECTED}
    env = dict(os.environ, CSV=CSV, CIFS=json.dumps(list(EXPECTED)), TODAY=TODAY.isoformat())
    res = subprocess.run(["node", "-e", JS], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                         capture_output=True, text=True, encoding="utf-8")
    if res.returncode:
        sys.exit("node failed:\n" + res.stderr)
    js = json.loads(res.stdout)
    bad = []
    for cif, (state, by, until) in EXPECTED.items():
        want = {"state": state, "by": by, "until": until}
        for lang, got in (("py", py[cif]), ("js", js[cif])):
            if got != want:
                bad.append(f"{lang} {cif}: {got} != {want}")
    if bad:
        sys.exit("reservation logic mismatch:\n  " + "\n  ".join(bad))
    print(f"OK: setup.js and setup.py agree on {len(EXPECTED)} cases")


if __name__ == "__main__":
    main()
