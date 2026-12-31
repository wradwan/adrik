#!/usr/bin/env python3
"""Adrik usage meter, part 2: what the Browser Scout read each day, from its GitHub Actions run logs.

Runs where `gh` is signed in (a cloud session). Writes a CSV with one row per day (Toronto date of the run):
runs, reads that worked, reads refused by the Claude account (key or credit), other failures, bot checks, reads
skipped by rule read-economy or focus-text, and the tokens, models and estimated cost the Scout reports per read (Scout v26+).
  python3 scout_reads.py --days 31 --out scout_reads_daily.csv
"""
import argparse, csv, io, json, re, subprocess, sys, zipfile
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

REPO, WORKFLOW, TZ = "wradwan/adrik", "browser-scout.yml", ZoneInfo("America/Toronto")
ACCOUNT = re.compile(r"authentication_error|invalid x-api-key|credit balance|insufficient[_ ](quota|credits)|billing|permission_error|No auth credentials|Payment Required", re.I)
USAGE = re.compile(r"\[([^\]]*?), (\d+)\+(\d+) tokens, ≈\$([\d.]+)(?:;[^\]]*)?\]")   # Scout v28+ adds "; sent on: …" or "; first read …"
STAMP = re.compile(r"^\d{4}-\d\d-\d\dT[\d:.]+Z ?")


def gh(path, binary=False):
    r = subprocess.run(["gh", "api", path], capture_output=True, timeout=120)
    if r.returncode != 0:
        raise RuntimeError(f"gh api {path}: {r.stderr.decode()[:200]}")
    return r.stdout if binary else json.loads(r.stdout)


def runs_since(since):
    out, page = [], 1
    while True:
        d = gh(f"repos/{REPO}/actions/workflows/{WORKFLOW}/runs?per_page=100&page={page}")
        rs = d.get("workflow_runs", [])
        out += [r for r in rs if r["created_at"] >= since]
        if not rs or rs[-1]["created_at"] < since:
            return out
        page += 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=31)
    ap.add_argument("--out", default="scout_reads_daily.csv")
    a = ap.parse_args()
    since = (datetime.now(timezone.utc) - timedelta(days=a.days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    day = defaultdict(lambda: defaultdict(int))
    models = defaultdict(set)
    for r in runs_since(since):
        if r["status"] != "completed":
            continue
        d = datetime.fromisoformat(r["created_at"].replace("Z", "+00:00")).astimezone(TZ).date().isoformat()
        try:
            z = zipfile.ZipFile(io.BytesIO(gh(f"repos/{REPO}/actions/runs/{r['id']}/logs", binary=True)))
        except Exception as e:  # logs expire after 90 days, or the run had none
            print(f"run {r['id']}: no logs ({str(e)[:80]})", file=sys.stderr)
            continue
        text = "\n".join(z.read(n).decode("utf-8", "ignore") for n in z.namelist() if "/" not in n)
        day[d]["runs"] += 1
        for raw in text.splitlines():
            line = STAMP.sub("", raw)
            if not line.startswith("• "):
                continue
            if "ERROR" in line:
                day[d]["failed_account" if ACCOUNT.search(line) else "failed_other"] += 1
            elif "bot check" in line.lower():
                day[d]["bot_checks"] += 1
            elif "rule read-economy" in line or "rule focus-text" in line:
                day[d]["skipped_economy"] += 1
            elif re.search(r": \d+ rows, \d+ rules", line):
                day[d]["reads_ok"] += 1
                m = USAGE.search(line)
                if m:
                    models[d].update(x.strip() for x in m.group(1).split("→"))
                    day[d]["input_tokens"] += int(m.group(2)); day[d]["output_tokens"] += int(m.group(3))
                    day[d]["est_usd_micros"] += round(float(m.group(4)) * 1e6)
                    day[d]["reads_with_usage"] += 1
        # an account error stops a run early: count it once from the run's own error line
        if "Claude account problem" in text and not any(ACCOUNT.search(STAMP.sub("", x)) for x in text.splitlines() if STAMP.sub("", x).startswith("• ")):
            day[d]["failed_account"] += 1
    cols = ["date", "runs", "reads_ok", "failed_account", "failed_other", "bot_checks", "skipped_economy",
            "reads_with_usage", "input_tokens", "output_tokens", "est_usd", "models"]
    with open(a.out, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for d in sorted(day):
            v = day[d]
            w.writerow([d, v["runs"], v["reads_ok"], v["failed_account"], v["failed_other"], v["bot_checks"], v["skipped_economy"],
                        v["reads_with_usage"], v["input_tokens"], v["output_tokens"],
                        f"{v['est_usd_micros'] / 1e6:.4f}" if v["reads_with_usage"] else "", " ".join(sorted(models[d]))])
    print(f"{a.out}: {len(day)} day(s), {sum(v['runs'] for v in day.values())} run(s), "
          f"{sum(v['reads_ok'] for v in day.values())} reads ok, {sum(v['failed_account'] for v in day.values())} refused by the account")


main()
